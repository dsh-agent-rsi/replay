#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultStore, gitRoot, outside } from './snapshots.mjs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const pluginPath = fileURLToPath(new URL('./plugin.mjs', import.meta.url)).replaceAll('\\', '/')

const actions = {
  record: ['prompt', 'store', 'account', 'permissionMode', 'approvalPolicy'],
  recorder: ['store', 'out', 'account'],
  inspect: ['id', 'at', 'event', 'store', 'text'],
  replay: ['id', 'at', 'event', 'turn', 'count', 'store', 'text'],
  fork: ['id', 'at', 'event', 'turn', 'store', 'out'],
  run: ['id', 'at', 'event', 'turn', 'store', 'out', 'maxSteps', 'account']
}

const boolFields = new Set(['account', 'text'])
const intFields = new Set(['count', 'turn', 'event', 'at', 'maxSteps'])

const help = `dsh-replay (dsh-rsi-replay) ${pkg.version}
  record (<PROMPT> | --prompt TEXT) [--store DIR] [--account] [--permission-mode MODE] [--approval-policy ask|never]
  recorder --out PATCH.yml [--store DIR] [--account]
  inspect --id ID [--event N] [--store DIR] [--text]
  replay --id ID (--turn N | --event N) [--count N] [--store DIR] [--text]
  fork --id ID (--turn N | --event N) [--store DIR] [--out NEW_DIR]
  run --id ID (--turn N | --event N) [--store DIR] [--out NEW_DIR] [--max-steps N] [--account]
  --json    Read one request from stdin. See PROTOCOL.md.
  --version Print version.
Store defaults to DSH_REPLAY_STORE or $DSH_HOME/replay-stores/<repo-hash>.
Branch --out defaults to a fresh directory under $DSH_HOME/replay-branches/.
Only record and run invoke a model and may execute real tools. Default count and max-steps are 1.`

export function parseArgs(args) {
  if (args.length === 1 && args[0] === '--json') {
    const raw = readFileSync(0, 'utf8')
    try { return JSON.parse(raw.replace(/^\uFEFF/, '')) }
    catch { throw new Error('Expected one UTF-8 JSON object on stdin') }
  }
  const rest = [...args]
  const action = rest.shift()
  const input = { action }
  const positionals = []
  while (rest.length) {
    const token = rest.shift()
    if (token === '--') {
      positionals.push(...rest)
      break
    }
    if (!token.startsWith('--')) {
      if (action === 'record' && !token.startsWith('-')) {
        positionals.push(token)
        continue
      }
      throw new Error('Invalid option ' + token)
    }
    if (!/^--[a-z]+(-[a-z]+)*$/.test(token)) throw new Error('Invalid option ' + token)
    const key = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (Object.hasOwn(input, key)) throw new Error('Duplicate option ' + token)
    if (boolFields.has(key)) {
      input[key] = true
    } else {
      if (!rest.length) throw new Error('Missing value for ' + token)
      input[key] = rest.shift()
    }
  }
  if (positionals.length) {
    if (action !== 'record') throw new Error('Unexpected positional argument ' + positionals[0])
    if (Object.hasOwn(input, 'prompt')) throw new Error('Specify prompt either positionally or with --prompt, not both')
    if (positionals.length > 1) throw new Error('Pass prompt as a single argument or use --prompt')
    input.prompt = positionals[0]
  }
  return input
}

export function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      typeof input.action !== 'string' || !Object.hasOwn(actions, input.action))
    throw new Error('Expected a replay action. Use --help for usage.')
  const { action, ...options } = input
  const required = action === 'record' ? ['prompt']
    : action === 'recorder' ? ['out']
      : ['id']
  for (const key of required) {
    if (!Object.hasOwn(options, key)) throw new Error('Missing option ' + key)
  }
  const cuts = ['at', 'event', 'turn'].filter(key => Object.hasOwn(options, key))
  if (cuts.length > 1 || (!cuts.length && ['run', 'fork', 'replay'].includes(action)))
    throw new Error('Specify exactly one turn or event')

  const clean = {}
  for (const [field, value] of Object.entries(options)) {
    if (!actions[action].includes(field)) throw new Error('Unsupported option ' + field)
    if (boolFields.has(field)) {
      if (typeof value !== 'boolean') throw new Error('Invalid flag ' + field)
      clean[field] = value
      continue
    }
    if (intFields.has(field)) {
      if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) ||
          Number(value) > 2147483647 || (Number(value) < 1 && !['at', 'event'].includes(field)))
        throw new Error('Invalid number for ' + field)
      clean[field] = Number(value)
      continue
    }
    if (field === 'prompt') {
      if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
        throw new Error('Invalid value for prompt')
      clean.prompt = value
      continue
    }
    if (field === 'approvalPolicy') {
      if (value !== 'ask' && value !== 'never') throw new Error('Invalid value for approvalPolicy')
      clean.approvalPolicy = value
      continue
    }
    if (typeof value !== 'string' || !value.trim() || value.startsWith('-') || /[\r\n\0]/.test(value))
      throw new Error('Invalid value for ' + field)
    clean[field] = value
  }
  return { action, options: clean }
}

function buildPatch(action, entryConfig, account = false) {
  const patch = []
  if (account) {
    for (const id of ['credentials', 'authorization', 'deepseek-account'])
      patch.push({ id, disabled: false })
    patch.push({ id: 'agent-default-model', config: { provider: 'deepseek-account', model: 'deepseek-flash' } })
  }
  if (action !== 'recorder' && action !== 'record')
    patch.push({ id: 'headless-runner', disabled: true })
  patch.push({ insert: [{ id: 'dsh-rsi-replay-command', name: pluginPath, config: entryConfig }] })
  return patch
}

function resolveWin32Cmd(bin) {
  const found = isAbsolute(bin) && existsSync(bin) ? bin
    : spawnSync('where.exe', [bin], { encoding: 'utf8', windowsHide: true }).stdout
      ?.split(/\r?\n/).map(s => s.trim()).find(Boolean)
  if (!found) return null
  if (/\.exe$/i.test(found)) return { command: found, prefix: [] }
  if (/\.(?:cmd|bat)$/i.test(found)) {
    const content = readFileSync(found, 'utf8')
    const match = content.match(/"(?:%dp0%|%~dp0|%basedir%)\\([^"]+\.(?:[cm]?js))"/i)
    if (match) {
      const target = resolve(dirname(found), match[1])
      if (existsSync(target)) return { command: process.execPath, prefix: [target] }
    }
    return { command: process.env.ComSpec || 'cmd.exe', prefix: ['/d', '/s', '/c', found] }
  }
  return { command: found, prefix: [] }
}

function spawnDsh(args, { cwd = process.cwd(), input } = {}) {
  const bin = process.env.DSH_BIN || 'dsh'
  const env = { ...process.env, DSH_REPLAY_COMMAND: '1' }
  const opts = {
    cwd, env, encoding: 'utf8', windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(input !== undefined && { input })
  }
  let child = spawnSync(bin, args, opts)
  if (process.platform === 'win32' && child.error && ['ENOENT', 'EINVAL'].includes(child.error.code)) {
    const resolved = resolveWin32Cmd(bin)
    if (resolved) child = spawnSync(resolved.command, [...resolved.prefix, ...args], opts)
  }
  if (child.error) {
    if (child.error.code === 'ENOENT')
      throw new Error(`Could not find "${bin}" on PATH. Install @deepseek-ai/dsh or set DSH_BIN.`)
    throw child.error
  }
  return child
}

function extractStderrError(stderr) {
  for (const line of stderr.split(/\r?\n/)) {
    let parsed
    try { parsed = JSON.parse(line) } catch { continue }
    if (typeof parsed?.error === 'string') return parsed.error
  }
  return null
}

function resolveEnvStore() {
  const envStore = process.env.DSH_REPLAY_STORE
  if (!envStore) return null
  if (!isAbsolute(envStore)) throw new Error('Use an absolute DSH_REPLAY_STORE path')
  return envStore
}

function resolveRepoRoot(cwd = process.cwd()) {
  const physical = realpathSync(cwd)
  let root
  try { root = gitRoot(physical) } catch { throw new Error('Run DSH at the Git root') }
  if (relative(root, physical)) throw new Error('Run DSH at the Git root')
  return root
}

function withTempPatch(patch, fn) {
  const tmp = join(tmpdir(), `replay-kit-${randomUUID()}.yml`)
  try {
    writeFileSync(tmp, JSON.stringify(patch), 'utf8')
    return fn(tmp)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function runDshAction(action, patch, { cwd } = {}) {
  return withTempPatch(patch, tmp => {
    const child = spawnDsh(['headless', '--patch', tmp, 'replay-kit'], { cwd })
    if (child.stderr) process.stderr.write(child.stderr)
    if (child.status !== 0)
      throw new Error(extractStderrError(child.stderr) || `DSH exited with ${child.status}`)
    let result
    try { result = JSON.parse(child.stdout.trim()) }
    catch { throw new Error('Expected a single JSON result from DSH') }
    if (result?.schemaVersion !== 1 || result.action !== action)
      throw new Error('Unexpected replay response')
    return result
  })
}

function runRecord(options) {
  const root = resolveRepoRoot()
  const store = options.store ? resolve(options.store) : (resolveEnvStore() || defaultStore(root))
  outside(root, store)
  const patch = buildPatch('record', { action: 'recorder', root, store }, Boolean(options.account))
  return withTempPatch(patch, tmp => {
    const args = ['headless', '--patch', tmp, '--json']
    if (options.permissionMode) args.push('--permission-mode', options.permissionMode)
    if (options.approvalPolicy) args.push('--approval-policy', options.approvalPolicy)
    args.push('-')
    const child = spawnDsh(args, { cwd: root, input: options.prompt })
    if (child.stderr) process.stderr.write(child.stderr)

    const checkpoints = []
    const missingCheckpoints = []
    for (const line of (child.stderr || '').split(/\r?\n/)) {
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      if (parsed?.replay === 'captured') {
        const { replay: _, id: _id, ...point } = parsed
        checkpoints.push(point)
      } else if (parsed?.replay === 'missing') {
        missingCheckpoints.push({ seq: parsed.seq, error: parsed.error })
      }
    }

    let sessionId = null
    let finalText = ''
    let reason = 'unknown'
    let streamError = null
    for (const line of (child.stdout || '').split(/\r?\n/)) {
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.type === 'session' && typeof ev.sessionId === 'string') sessionId = ev.sessionId
      if (ev.type === 'final') {
        if (typeof ev.sessionId === 'string') sessionId = ev.sessionId
        if (typeof ev.text === 'string') finalText = ev.text
        if (typeof ev.reason?.kind === 'string') reason = ev.reason.kind
        if (typeof ev.reason?.error?.message === 'string') streamError = ev.reason.error.message
      }
      if (ev.type === 'error' && typeof ev.message === 'string') streamError = ev.message
    }

    if (child.status !== 0) {
      const detail = streamError || extractStderrError(child.stderr) || `DSH exited with ${child.status}`
      throw new Error(sessionId ? `${detail} (session: ${sessionId})` : detail)
    }
    if (!sessionId) throw new Error('DSH did not report a session ID')

    return {
      schemaVersion: 1,
      action: 'record',
      id: sessionId,
      store,
      root,
      status: reason === 'completed' ? 'completed' : 'incomplete',
      reason,
      finalText,
      checkpoints,
      missingCheckpoints
    }
  })
}

export function invoke(rawInput) {
  const { action, options } = validateInput(rawInput)

  if (action === 'record') return runRecord(options)

  if (action === 'recorder') {
    const root = options.store ? process.cwd() : resolveRepoRoot()
    const store = options.store ? resolve(options.store) : (resolveEnvStore() || defaultStore(root))
    const target = resolve(options.out)
    const patch = buildPatch('recorder', { action: 'recorder', store, root }, Boolean(options.account))
    writeFileSync(target, JSON.stringify(patch, null, 2), { flag: 'wx', encoding: 'utf8' })
    return { schemaVersion: 1, action: 'recorder', patch: target, store, root }
  }

  const config = { action, text: Boolean(options.text) }
  if (action === 'replay') config.count = options.count ?? 1
  if (options.id != null) config.id = options.id
  const at = options.at ?? options.event
  if (at != null) config.at = at
  if (options.turn != null) config.turn = options.turn
  const store = options.store ? resolve(options.store) : resolveEnvStore()
  if (store) config.store = store
  const explicitOut = options.out ? resolve(options.out) : null
  if (explicitOut) config.out = explicitOut

  const patch = buildPatch(action, config, Boolean(options.account))
  if (action !== 'run') return runDshAction(action, patch)

  const branch = runDshAction('run', patch)
  if (branch.status !== 'forked' || (explicitOut && branch.cwd !== explicitOut))
    throw new Error('Unexpected fork result')

  const drivePatch = buildPatch('drive', { action: 'drive', branch, maxSteps: options.maxSteps ?? 1 }, Boolean(options.account))
  return runDshAction('run', drivePatch, { cwd: branch.cwd })
}

const isMain = Boolean(process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))
if (isMain) {
  try {
    const args = process.argv.slice(2)
    if (!args.length || args[0] === '--help' || args[0] === '-h') {
      console.log(help)
    } else if (args[0] === '--version' || args[0] === '-v') {
      console.log(pkg.version)
    } else {
      const result = invoke(parseArgs(args))
      console.log(JSON.stringify(result))
    }
  } catch (error) {
    console.log(JSON.stringify({ schemaVersion: 1, error: { message: error.message } }))
    process.exitCode = 1
  }
}
