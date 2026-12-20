#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./replay.ps1', import.meta.url))
const actions = {
  recorder: ['store', 'out', 'account'],
  inspect: ['id', 'at', 'event', 'store', 'text'],
  replay: ['id', 'at', 'event', 'turn', 'count', 'store', 'text'],
  fork: ['id', 'at', 'event', 'turn', 'store', 'out'],
  run: ['id', 'at', 'event', 'turn', 'store', 'out', 'maxSteps', 'account']
}
const help = `dsh-rsi-replay 0.1.0
  recorder --store DIR --out PATCH.yml [--account]
  inspect --id ID [--event N] [--store DIR] [--text]
  replay --id ID (--turn N | --event N) [--count N] [--store DIR] [--text]
  fork --id ID (--turn N | --event N) --store DIR --out NEW_DIR
  run --id ID (--turn N | --event N) --store DIR --out NEW_DIR [--max-steps N] [--account]
  --json    Read one request from stdin. See PROTOCOL.md.
Only run invokes a model. It can execute real tools. Default count and max-steps are 1.`

function parse(args) {
  if (args.length === 1 && args[0] === '--json') {
    const raw = readFileSync(0, 'utf8')
    try { return JSON.parse(raw.replace(/^\uFEFF/, '')) }
    catch { throw new Error('Expected one UTF-8 JSON object on stdin') }
  }
  const input = { action: args.shift() }
  while (args.length) {
    const flag = args.shift()
    if (!/^--[a-z]+(-[a-z]+)*$/.test(flag)) throw new Error('Invalid option ' + flag)
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (Object.hasOwn(input, key)) throw new Error('Duplicate option ' + flag)
    input[key] = ['text','account'].includes(key) ? true : args.shift()
  }
  return input
}

function invoke(input) {
  if (!input || typeof input.action !== 'string' || !Object.hasOwn(actions, input.action))
    throw new Error('Expected a replay action. Use --help for usage.')
  const { action, ...options } = input
  const required = action === 'recorder' ? ['store', 'out']
    : ['fork','run'].includes(action) ? ['id','store','out'] : ['id']
  for (const key of required) {
    if (!Object.hasOwn(options, key)) throw new Error('Missing option ' + key)
  }
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, action]
  const cuts = ['at', 'event', 'turn'].filter(key => Object.hasOwn(options, key))
  if (cuts.length > 1 || (!cuts.length && ['run','fork','replay'].includes(action)))
    throw new Error('Specify exactly one turn or event')
  for (const [field, value] of Object.entries(options)) {
    if (!actions[action].includes(field)) throw new Error('Unsupported option ' + field)
    if (['account', 'text'].includes(field)) {
      if (typeof value !== 'boolean') throw new Error('Invalid flag ' + field)
      if (value) args.push('-' + field)
      continue
    }
    if (['count','turn','event','at','maxSteps'].includes(field)) {
      if (!['number','string'].includes(typeof value) || !/^\d+$/.test(String(value)) ||
          Number(value) > 2147483647 || (Number(value) < 1 && !['at','event'].includes(field)))
        throw new Error('Invalid number for ' + field)
    } else if (typeof value !== 'string' || !value.trim() || value.startsWith('-') || /[\r\n\0]/.test(value)) {
      throw new Error('Invalid value for ' + field)
    }
    args.push('-' + field, String(value))
  }
  const child = spawnSync('pwsh', args, {
    encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore','pipe','pipe']
  })
  if (child.error) throw child.error
  if (child.stderr) process.stderr.write(child.stderr)
  if (child.status !== 0) {
    for (const line of child.stderr.split(/\r?\n/)) {
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      if (typeof parsed?.error === 'string') throw new Error(parsed.error)
    }
    throw new Error('PowerShell or DSH failed. See stderr.')
  }
  let result
  try { result = JSON.parse(child.stdout) } catch { throw new Error('Expected a single JSON result from DSH') }
  if (result?.schemaVersion !== 1 || result.action !== action) throw new Error('Unexpected replay response')
  console.log(JSON.stringify(result))
}

try {
  const args = process.argv.slice(2)
  if (!args.length || args[0] === '--help') console.log(help)
  else invoke(parse(args))
} catch (error) {
  console.log(JSON.stringify({ schemaVersion: 1, error: { message: error.message } }))
  process.exitCode = 1
}
