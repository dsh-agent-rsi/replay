#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachWorkspaceDiffs, buildComparison } from './compare.mjs'
import { DETAIL_LEVELS, MAX_MAX_PAYLOAD_BYTES, MIN_MAX_PAYLOAD_BYTES } from './diagnostics.mjs'
import {
  canonicalPath,
  findProjectSession,
  listProjects,
  projectBranchOut,
  projectStore,
  readProjectRecords,
  resolveProjectDir,
  resolveProjectsDir,
  summarizeProjectRecord,
  validateProjectName,
  validateTaskId,
  writeProjectRecord
} from './projects.mjs'
import { defaultStore, gitRoot, NOT_RESTORED, outside, realpath, samePath } from './snapshots.mjs'
import { nullUsage } from './tree.mjs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const pluginPath = fileURLToPath(new URL('./plugin.mjs', import.meta.url)).replaceAll('\\', '/')

const MAX_REPEATS = 20
const MAX_EXPANDED_ARMS = 50
const variantFields = ['inject', 'prompt', 'system', 'provider', 'model', 'reasoningEffort', 'patch']
const diagnosticFilterFields = [
  'detail', 'step', 'stepFrom', 'stepTo', 'stepRange',
  'tools', 'failedOnly', 'subagent', 'subagentId', 'maxPayloadBytes', 'blobDir'
]
const actions = {
  record: ['prompt', 'store', 'account', 'permissionMode', 'approvalPolicy', 'project', 'task', 'provider', 'model', 'reasoningEffort'],
  recorder: ['store', 'out', 'account'],
  list: ['project', 'task'],
  inspect: ['id', 'at', 'event', 'store', 'text', 'tree', 'project', ...diagnosticFilterFields],
  replay: ['id', 'at', 'event', 'turn', 'count', 'store', 'text', 'project', ...diagnosticFilterFields],
  fork: ['id', 'at', 'event', 'turn', 'store', 'out', 'project'],
  run: ['id', 'at', 'event', 'turn', 'store', 'out', 'maxSteps', 'maxTreeSteps', 'account', 'project', ...variantFields],
  compare: ['id', 'at', 'event', 'turn', 'store', 'out', 'maxSteps', 'maxTreeSteps', 'account', 'variants', 'name', 'repeats', 'project', 'orderPolicy', 'orderSeed', ...variantFields]
}

export const ORDER_POLICIES = Object.freeze(['fixed', 'balanced_block'])

const boolFields = new Set(['account', 'text', 'tree', 'failedOnly'])
const intFields = new Set(['count', 'turn', 'event', 'at', 'maxSteps', 'maxTreeSteps', 'repeats', 'step', 'stepFrom', 'stepTo', 'maxPayloadBytes'])
const freeTextFields = new Set(['prompt', 'inject', 'system'])
const armAllowedFields = new Set(['name', 'maxSteps', 'maxTreeSteps', 'account', 'out', ...variantFields])
const TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/

const help = `dsh-replay (dsh-rsi-replay) ${pkg.version}
  record (<PROMPT> | --prompt TEXT) [--project NAME] [--task ID] [--store DIR] [--account] [--permission-mode MODE] [--approval-policy ask|never] [--provider P] [--model M] [--reasoning-effort E]
  recorder --out PATCH.yml [--store DIR] [--account]
  list [--project NAME [--task ID]]
  inspect --id ID [--project NAME] [--event N] [--store DIR] [--text] [--tree] [--detail summary|diagnostic|detailed]
          [--subagent SUB_ID] [--step N | [--step-from N] [--step-to N]] [--tools T1,T2] [--failed-only] [--max-payload-bytes N] [--blob-dir DIR]
  replay --id ID [--project NAME] (--turn N | --event N) [--count N] [--store DIR] [--text] [--detail summary|diagnostic|detailed]
         [--subagent SUB_ID] [--step N | [--step-from N] [--step-to N]] [--tools T1,T2] [--failed-only] [--max-payload-bytes N] [--blob-dir DIR]
  fork --id ID [--project NAME] (--turn N | --event N) [--store DIR] [--out NEW_DIR]
  run --id ID [--project NAME] (--turn N | --event N) [--store DIR] [--out NEW_DIR] [--max-steps N] [--max-tree-steps N] [--account]
      [--inject TEXT | --prompt TEXT] [--system TEXT] [--provider P] [--model M] [--reasoning-effort E] [--patch FILE]
  compare --id ID [--project NAME] (--turn N | --event N) [--store DIR] [--out NEW_DIR] [--max-steps N] [--max-tree-steps N] [--account] [--repeats N]
      [--order-policy fixed|balanced_block] [--order-seed STR]
      (--variants FILE | [--name LABEL] [--inject TEXT | --prompt TEXT] [--system TEXT] [--provider P] [--model M] [--reasoning-effort E] [--patch FILE])
  --json    Read one request from stdin. See PROTOCOL.md.
  --version Print version.
Store defaults to DSH_REPLAY_STORE or $DSH_HOME/replay-stores/<repo-hash> (or <projectsDir>/<project>/stores/<repo-hash> when --project is set).
Branch --out defaults to a fresh directory under $DSH_HOME/replay-branches/ (or <projectsDir>/<project>/branches/ when --project is set).
Projects root defaults to DSH_REPLAY_PROJECTS_DIR or $DSH_HOME/replay-projects.
Only record, run and compare invoke a model and may execute real tools. Default count and max-steps are 1.`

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

function parseToolsList(value) {
  const rawList = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(',') : null)
  if (!rawList || rawList.length === 0) throw new Error('Invalid value for tools')
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    if (typeof item !== 'string') throw new Error('Invalid value for tools')
    const trimmed = item.trim()
    if (!trimmed || !TOOL_NAME_RE.test(trimmed)) throw new Error('Invalid value for tools')
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function validateStepRangeArray(value) {
  if (!Array.isArray(value) || value.length !== 2) throw new Error('Invalid value for stepRange')
  const [from, to] = value
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
      from < 1 || to < 1 || from > 2147483647 || to > 2147483647 || from > to) {
    throw new Error('Invalid value for stepRange')
  }
  return [from, to]
}

function validateField(field, value) {
  if (boolFields.has(field)) {
    if (typeof value !== 'boolean') throw new Error('Invalid flag ' + field)
    return value
  }
  if (intFields.has(field)) {
    if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) ||
        Number(value) > 2147483647 || (Number(value) < 1 && !['at', 'event'].includes(field)))
      throw new Error('Invalid number for ' + field)
    const num = Number(value)
    if (field === 'maxPayloadBytes' && (num < MIN_MAX_PAYLOAD_BYTES || num > MAX_MAX_PAYLOAD_BYTES)) {
      throw new Error(`maxPayloadBytes must be between ${MIN_MAX_PAYLOAD_BYTES} and ${MAX_MAX_PAYLOAD_BYTES}`)
    }
    return num
  }
  if (freeTextFields.has(field)) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
      throw new Error('Invalid value for ' + field)
    return value
  }
  if (field === 'detail') {
    if (typeof value !== 'string' || !DETAIL_LEVELS.includes(value)) {
      throw new Error(`Invalid detail "${String(value)}": expected one of ${DETAIL_LEVELS.join(', ')}`)
    }
    return value
  }
  if (field === 'tools') return parseToolsList(value)
  if (field === 'stepRange') return validateStepRangeArray(value)
  if (field === 'project') return validateProjectName(value)
  if (field === 'task') return validateTaskId(value)
  if (field === 'approvalPolicy') {
    if (value !== 'ask' && value !== 'never') throw new Error('Invalid value for approvalPolicy')
    return value
  }
  if (field === 'orderPolicy') {
    if (typeof value !== 'string' || !ORDER_POLICIES.includes(value)) {
      throw new Error(`Invalid orderPolicy "${String(value)}": expected one of ${ORDER_POLICIES.join(', ')}`)
    }
    return value
  }
  if (field === 'orderSeed') {
    if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
      throw new Error('Invalid value for orderSeed')
    }
    return value
  }
  if (typeof value !== 'string' || !value.trim() || value.startsWith('-') || /[\r\n\0]/.test(value))
    throw new Error('Invalid value for ' + field)
  return value
}

function extractVariant(obj) {
  const variant = {}
  for (const field of variantFields) {
    if (obj[field] !== undefined) variant[field] = obj[field]
  }
  if (variant.prompt && variant.inject)
    throw new Error('Specify either prompt or inject, not both')
  return Object.keys(variant).length ? variant : null
}

function normalizeArmList(rawList, { minArms = 2 } = {}) {
  if (!Array.isArray(rawList) || rawList.length < minArms || rawList.length > 10)
    throw new Error(`variants must be an array of ${minArms} to 10 arm definitions`)
  const seen = new Set()
  return rawList.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error(`Invalid variant definition at index ${idx}`)
    const clean = {}
    for (const [field, value] of Object.entries(entry)) {
      if (!armAllowedFields.has(field)) throw new Error('Unsupported variant option ' + field)
      clean[field] = validateField(field, value)
    }
    const name = clean.name || (idx === 0 ? 'baseline' : `variant-${idx}`)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
      throw new Error('Variant name must start with a letter or digit and only contain letters, digits, ., _, and -')
    if (seen.has(name)) throw new Error('Duplicate variant name ' + name)
    seen.add(name)
    return {
      name,
      variant: extractVariant(clean),
      ...(clean.maxSteps !== undefined && { maxSteps: clean.maxSteps }),
      ...(clean.maxTreeSteps !== undefined && { maxTreeSteps: clean.maxTreeSteps }),
      ...(clean.account !== undefined && { account: clean.account }),
      ...(clean.out !== undefined && { out: clean.out })
    }
  })
}

function expandRepeatedArms(armsSpec, repeats = 1) {
  if (repeats === 1) return armsSpec
  if (armsSpec.length * repeats < 2 || armsSpec.length * repeats > MAX_EXPANDED_ARMS)
    throw new Error(`Total comparison arms (variants * repeats) must be between 2 and ${MAX_EXPANDED_ARMS}`)
  const expanded = []
  for (const arm of armsSpec) {
    if (arm.out) throw new Error('Cannot combine per-arm out with repeats > 1')
    for (let r = 1; r <= repeats; r++) {
      expanded.push({ ...arm, name: `${arm.name}-${r}`, group: arm.name, repeat: r })
    }
  }
  return expanded
}

function deterministicPermute(items, seed) {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const h = createHash('sha256').update(`${seed}:${i}`).digest()
    const j = h.readUInt32BE(0) % (i + 1)
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

export function buildExecutionOrder(armsSpec, { orderPolicy = 'fixed', orderSeed = '' } = {}) {
  const entries = armsSpec.map((arm, idx) => ({ idx, repeat: arm.repeat ?? 1 }))
  if (orderPolicy !== 'balanced_block') {
    return entries
      .sort((a, b) => a.repeat - b.repeat || a.idx - b.idx)
      .map(entry => entry.idx)
  }
  const byRepeat = new Map()
  for (const e of entries) {
    if (!byRepeat.has(e.repeat)) byRepeat.set(e.repeat, [])
    byRepeat.get(e.repeat).push(e.idx)
  }
  const repeatKeys = [...byRepeat.keys()].sort((a, b) => a - b)
  const basePermCache = new Map()
  const order = []
  for (let b = 0; b < repeatKeys.length; b++) {
    const block = byRepeat.get(repeatKeys[b]).sort((a, c) => a - c)
    const k = block.length
    if (!basePermCache.has(k)) {
      const slots = Array.from({ length: k }, (_, i) => i)
      basePermCache.set(k, deterministicPermute(slots, `${orderSeed}:k=${k}`))
    }
    const basePerm = basePermCache.get(k)
    const shift = k > 0 ? b % k : 0
    for (let s = 0; s < k; s++) {
      order.push(block[basePerm[(s + shift) % k]])
    }
  }
  return order
}

function buildSchedulingMetadata({
  orderPolicy,
  orderSeed,
  baselineGroup,
  armsSpec,
  plannedIndices,
  actualIndices,
  blockIndexByArmIdx,
  coldStart = null,
  cacheVisibility = 'unknown'
}) {
  const positionCounts = {}
  const slotsByBlock = new Map()
  for (const idx of actualIndices) {
    const arm = armsSpec[idx]
    const blockIdx = blockIndexByArmIdx.get(idx) ?? 0
    if (!slotsByBlock.has(blockIdx)) slotsByBlock.set(blockIdx, [])
    slotsByBlock.get(blockIdx).push(arm.group ?? arm.name)
  }
  const blockSizes = new Set()
  for (const blockArms of slotsByBlock.values()) {
    blockSizes.add(blockArms.length)
    for (let pos = 0; pos < blockArms.length; pos++) {
      const label = blockArms[pos]
      if (!positionCounts[label]) positionCounts[label] = {}
      positionCounts[label][pos] = (positionCounts[label][pos] ?? 0) + 1
    }
  }
  let blockBalanceComplete = false
  if (blockSizes.size === 1) {
    const k = [...blockSizes][0]
    const allLabels = Object.keys(positionCounts)
    if (k >= 2 && slotsByBlock.size > 0 && slotsByBlock.size % k === 0 && allLabels.length === k) {
      const expected = slotsByBlock.size / k
      blockBalanceComplete = allLabels.every(label => {
        for (let pos = 0; pos < k; pos++) {
          if ((positionCounts[label][pos] ?? 0) !== expected) return false
        }
        return true
      })
    }
  }
  return {
    orderPolicy,
    ...(orderSeed && { orderSeed }),
    baselineGroup,
    plannedOrder: plannedIndices.map(i => armsSpec[i].name),
    actualOrder: actualIndices.map(i => armsSpec[i].name),
    positionCounts,
    blockBalanceComplete,
    coldStart,
    cacheVisibility
  }
}

export function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      typeof input.action !== 'string' || !Object.hasOwn(actions, input.action))
    throw new Error('Expected a replay action. Use --help for usage.')
  const { action, ...options } = input
  const required = action === 'record' ? ['prompt']
    : action === 'recorder' ? ['out']
      : action === 'list' ? []
        : ['id']
  for (const key of required) {
    if (!Object.hasOwn(options, key)) throw new Error('Missing option ' + key)
  }
  const cuts = ['at', 'event', 'turn'].filter(key => Object.hasOwn(options, key))
  if (cuts.length > 1 || (!cuts.length && ['run', 'fork', 'replay', 'compare'].includes(action)))
    throw new Error('Specify exactly one turn or event')

  const clean = {}
  let rawVariants = null
  for (const [field, value] of Object.entries(options)) {
    if (!actions[action].includes(field)) throw new Error('Unsupported option ' + field)
    if (field === 'variants') {
      if (Array.isArray(value)) {
        rawVariants = value
      } else if (typeof value === 'string' && value.trim() && !value.startsWith('-') && !/[\r\n\0]/.test(value)) {
        clean.variantsFile = value
      } else {
        throw new Error('Invalid value for variants')
      }
      continue
    }
    clean[field] = validateField(field, value)
  }

  if (clean.subagent !== undefined && clean.subagentId !== undefined) {
    throw new Error('Specify either subagent or subagentId, not both')
  }
  if (clean.subagent !== undefined) {
    clean.subagentId = clean.subagent
    delete clean.subagent
  }

  const hasSingleStep = clean.step !== undefined
  const hasFromOrTo = clean.stepFrom !== undefined || clean.stepTo !== undefined
  const hasRangeTuple = clean.stepRange !== undefined
  if ((hasSingleStep ? 1 : 0) + (hasFromOrTo ? 1 : 0) + (hasRangeTuple ? 1 : 0) > 1) {
    throw new Error('Cannot combine step, stepRange, and stepFrom/stepTo')
  }
  if (hasSingleStep) {
    clean.stepRange = [clean.step, clean.step]
    delete clean.step
  } else if (hasFromOrTo) {
    const from = clean.stepFrom ?? 1
    const to = clean.stepTo ?? 2147483647
    if (from > to) throw new Error('stepFrom cannot exceed stepTo')
    clean.stepRange = [from, to]
    delete clean.stepFrom
    delete clean.stepTo
  }

  if ((action === 'list' || action === 'record') && clean.task !== undefined && !clean.project) {
    throw new Error('Option "task" requires "project"')
  }

  if (action === 'run') {
    const variant = extractVariant(clean)
    if (variant) clean.variant = variant
  }

  if (action === 'compare') {
    const repeats = clean.repeats ?? 1
    if (repeats > MAX_REPEATS) throw new Error(`repeats must be between 1 and ${MAX_REPEATS}`)
    if (rawVariants) clean.variants = normalizeArmList(rawVariants, { minArms: repeats >= 2 ? 1 : 2 })

    const hasInlineVariant = variantFields.some(f => clean[f] !== undefined)
    if (clean.variants || clean.variantsFile) {
      if (hasInlineVariant || clean.name !== undefined)
        throw new Error('Cannot combine variants list with inline variant flags')
    } else {
      const variant = extractVariant(clean)
      if (!variant) {
        if (repeats < 2)
          throw new Error('Specify at least one variant option, pass --variants, or set --repeats >= 2')
        const label = clean.name || 'baseline'
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label))
          throw new Error('Variant name must start with a letter or digit and only contain letters, digits, ., _, and -')
        clean.variants = [{ name: label, variant: null }]
      } else {
        const label = clean.name || 'variant'
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label))
          throw new Error('Variant name must start with a letter or digit and only contain letters, digits, ., _, and -')
        if (label === 'baseline') throw new Error('Treatment variant name cannot be baseline')
        clean.variants = [
          { name: 'baseline', variant: null },
          { name: label, variant }
        ]
      }
    }
    if (clean.variants) clean.variants = expandRepeatedArms(clean.variants, repeats)
  }

  return { action, options: clean }
}

export function buildPatch(action, entryConfig, account = false, modelOverride = null) {
  const patch = []
  if (account) {
    for (const id of ['credentials', 'authorization', 'deepseek-account'])
      patch.push({ id, disabled: false })
  }
  const hasModelOverride = Boolean(
    modelOverride && (modelOverride.provider || modelOverride.model || modelOverride.reasoningEffort)
  )
  const effectiveProvider = modelOverride?.provider || (account ? 'deepseek-account' : null)
  const effectiveModel = modelOverride?.model || (account ? 'deepseek-flash' : null)
  const patchDefaultModel = Boolean(effectiveProvider && effectiveModel)
  if (patchDefaultModel) {
    const cfg = {
      provider: effectiveProvider,
      model: effectiveModel,
      ...(modelOverride?.reasoningEffort && { reasoningEffort: modelOverride.reasoningEffort })
    }
    patch.push({ id: 'agent-default-model', config: cfg })
  }
  const pluginEntryConfig = (!patchDefaultModel && hasModelOverride)
    ? { ...entryConfig, modelOverride }
    : entryConfig
  if (action !== 'recorder' && action !== 'record')
    patch.push({ id: 'headless-runner', disabled: true })
  patch.push({ insert: [{ id: 'dsh-rsi-replay-command', name: pluginPath, config: pluginEntryConfig }] })
  return patch
}

export function parseWin32Shim(cmdPath, content) {
  const match = content.match(
    /^(?!\s*(?:@?rem\b|::)).*?(?:"(?:%_prog%|(?:(?:%dp0%|%~dp0|%basedir%)[\\/])?node(?:\.exe)?)"|\bnode(?:\.exe)?)\s+"(?:%dp0%|%~dp0|%basedir%)[\\/]([^"]+\.(?:[cm]?js))"(?:[ \t]+%\*)?[ \t]*\r?$/im
  )
  if (!match) return null
  const rel = match[1].replaceAll('\\', '/')
  return resolve(dirname(cmdPath), rel)
}

export function buildWin32CmdInvocation(cmdPath, args) {
  const quote = value => {
    const s = String(value)
    if (/["\r\n\0]/.test(s)) throw new Error('Invalid Windows command argument')
    return '"' + s.replace(/\\+(?=$|%)/g, '$&$&').replaceAll('%', '"^%"') + '"'
  }
  const cmdLine = [cmdPath, ...args].map(quote).join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    windowsVerbatimArguments: true
  }
}

function resolveWin32Candidates(bin) {
  if (isAbsolute(bin) || /[\\/]/.test(bin)) {
    const full = resolve(bin)
    if (/\.(?:exe|cmd|bat)$/i.test(full)) return existsSync(full) ? [full] : []
    const withExts = ['.exe', '.cmd', '.bat'].map(ext => full + ext).filter(existsSync)
    if (withExts.length) return withExts
    return existsSync(full) ? [full] : []
  }
  const res = spawnSync('where.exe', [bin], { encoding: 'utf8', windowsHide: true })
  if (res.status !== 0 || !res.stdout) return []
  return res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function resolveWin32Cmd(bin, args) {
  const candidates = resolveWin32Candidates(bin)
  const found = candidates.find(p => /\.exe$/i.test(p))
    || candidates.find(p => /\.(?:cmd|bat)$/i.test(p))
    || candidates[0]
  if (!found) return null
  if (/\.exe$/i.test(found)) return { command: found, args, windowsVerbatimArguments: false }
  if (/\.(?:cmd|bat)$/i.test(found)) {
    const target = parseWin32Shim(found, readFileSync(found, 'utf8'))
    if (target && existsSync(target)) {
      return { command: process.execPath, args: [target, ...args], windowsVerbatimArguments: false }
    }
    return buildWin32CmdInvocation(found, args)
  }
  return { command: found, args, windowsVerbatimArguments: false }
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
  let child
  if (process.platform === 'win32') {
    const resolved = resolveWin32Cmd(bin, args)
    child = resolved
      ? spawnSync(resolved.command, resolved.args, {
          ...opts,
          ...(resolved.windowsVerbatimArguments && { windowsVerbatimArguments: true })
        })
      : spawnSync(bin, args, opts)
  } else {
    child = spawnSync(bin, args, opts)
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
  const physical = realpath(cwd)
  let root
  try { root = gitRoot(physical) } catch { throw new Error('Run DSH at the Git root') }
  if (!samePath(root, physical)) throw new Error('Run DSH at the Git root')
  return root
}

const RELATIVE_PLUGIN_NAME_RE = /(?:^|[\s,{])['"]?name['"]?\s*:\s*['"]?\.\.?[\\/]/m

export function prepareFrozenPatches(variants) {
  const map = new Map()
  const created = []
  const cleanup = () => {
    for (const file of created) rmSync(file, { force: true })
  }
  try {
    for (const variant of variants) {
      if (!variant?.patch) continue
      const resolved = resolve(variant.patch)
      if (map.has(resolved)) continue
      if (!existsSync(resolved)) throw new Error('Variant patch file not found: ' + resolved)
      const bytes = readFileSync(resolved)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const ext = extname(resolved) || '.yml'
      const hasRelative = RELATIVE_PLUGIN_NAME_RE.test(bytes.toString('utf8'))
      const frozenPath = hasRelative
        ? join(dirname(resolved), `.dsh-replay-patch-${randomUUID()}${ext}`)
        : join(tmpdir(), `replay-variant-patch-${randomUUID()}${ext}`)
      writeFileSync(frozenPath, bytes, { flag: 'wx' })
      created.push(frozenPath)
      map.set(resolved, { originalPath: resolved, frozenPath, sha256 })
    }
    return { map, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

function validateFrozenPatch(frozen) {
  const child = spawnDsh(['--profile', 'headless', '--dump-config', '--patch', frozen.frozenPath])
  if (child.status !== 0) {
    const detail = extractStderrError(child.stderr) || child.stderr?.trim() || `DSH exited with ${child.status}`
    throw new Error(`Invalid variant patch ${frozen.originalPath}: ${detail}`)
  }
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

function runDshAction(action, patch, { cwd, extraPatches = [] } = {}) {
  return withTempPatch(patch, tmp => {
    const args = ['headless']
    for (const extra of extraPatches) args.push('--patch', extra)
    args.push('--patch', tmp, 'replay-kit')
    const child = spawnDsh(args, { cwd })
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

function attachMissingSnapshotHint(err, { hasStore, hasProject }) {
  if (!hasStore && !hasProject && err?.message === 'No Git snapshot for this event') {
    const wrapped = new Error('No Git snapshot for this event. If this session was recorded under a project, pass --project <name> or --store <dir>.')
    if (err.payload !== undefined) wrapped.payload = err.payload
    return wrapped
  }
  return err
}

function resolveConsumingProjectContext(options) {
  if (!options.project) {
    return {
      project: null,
      projectsDir: null,
      store: options.store ? resolve(options.store) : resolveEnvStore()
    }
  }
  const projectsDir = resolveProjectsDir()
  const match = findProjectSession(options.project, options.id, projectsDir)
  if (!match) {
    throw new Error(`Session ${options.id} is not recorded in project ${options.project}`)
  }
  const store = options.store ? resolve(options.store) : match.record.store
  return { project: options.project, projectsDir, store }
}

function runList(options) {
  const projectsDir = resolveProjectsDir()
  if (!options.project) {
    const { projects } = listProjects(projectsDir)
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      engineVersion: pkg.version,
      action: 'list',
      projectsDir,
      projects
    }
  }
  const { projectDir, records, corruptFiles } = readProjectRecords(options.project, projectsDir)
  const filtered = options.task
    ? records.filter(entry => entry.record.task === options.task)
    : records
  const recordings = filtered.map(entry => summarizeProjectRecord(entry.record, entry.recordFile))
  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/replay',
    engineVersion: pkg.version,
    action: 'list',
    projectsDir,
    project: options.project,
    projectDir,
    count: recordings.length,
    corruptFiles,
    recordings
  }
}

export function parseRecordStderr(stderr, sessionId = null) {
  const checkpoints = []
  const subagentCheckpoints = []
  const missingCheckpoints = []
  let summary = null
  for (const line of (stderr || '').split(/\r?\n/)) {
    let parsed
    try { parsed = JSON.parse(line) } catch { continue }
    if (parsed?.replay === 'captured') {
      const { replay: _, id: _id, ...point } = parsed
      checkpoints.push(point)
    } else if (parsed?.replay === 'subagent_captured') {
      const { replay: _, ...point } = parsed
      subagentCheckpoints.push(point)
    } else if (parsed?.replay === 'missing') {
      missingCheckpoints.push({ seq: parsed.seq, error: parsed.error })
    } else if (parsed?.replay === 'subagent_missing') {
      missingCheckpoints.push({ id: parsed.id, seq: parsed.seq, error: parsed.error })
    } else if (parsed?.replay === 'record_summary') {
      if (sessionId === null || parsed.id === sessionId) {
        summary = {
          steps: Number.isFinite(parsed.steps) ? parsed.steps : null,
          modelCalls: Number.isFinite(parsed.modelCalls) ? parsed.modelCalls : null,
          attemptsWithoutMessage: Number.isFinite(parsed.attemptsWithoutMessage) ? parsed.attemptsWithoutMessage : null,
          toolCalls: Number.isFinite(parsed.toolCalls) ? parsed.toolCalls : null,
          toolErrors: Number.isFinite(parsed.toolErrors) ? parsed.toolErrors : null,
          usage: parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : nullUsage(),
          model: parsed.model && typeof parsed.model === 'object' ? parsed.model : null
        }
      }
    }
  }
  return { checkpoints, subagentCheckpoints, missingCheckpoints, summary }
}

function runRecord(options) {
  const started = Date.now()
  const root = resolveRepoRoot()
  const project = options.project ?? null
  const projectsDir = project ? resolveProjectsDir() : null
  let store
  if (project) {
    const projectDir = resolveProjectDir(project, projectsDir)
    outside(root, canonicalPath(projectDir))
    store = options.store ? resolve(options.store) : projectStore(root, project, projectsDir)
  } else {
    store = options.store ? resolve(options.store) : (resolveEnvStore() || defaultStore(root))
  }
  outside(root, canonicalPath(store))
  const modelOverride = (options.provider || options.model || options.reasoningEffort)
    ? {
        ...(options.provider && { provider: options.provider }),
        ...(options.model && { model: options.model }),
        ...(options.reasoningEffort && { reasoningEffort: options.reasoningEffort })
      }
    : null
  const patch = buildPatch('record', { action: 'recorder', root, store }, Boolean(options.account), modelOverride)
  return withTempPatch(patch, tmp => {
    const args = ['headless', '--patch', tmp, '--json']
    if (options.permissionMode) args.push('--permission-mode', options.permissionMode)
    if (options.approvalPolicy) args.push('--approval-policy', options.approvalPolicy)
    args.push('-')
    const child = spawnDsh(args, { cwd: root, input: options.prompt })
    if (child.stderr) process.stderr.write(child.stderr)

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
      const meta = [
        sessionId && `session: ${sessionId}`,
        project && `project: ${project}`,
        project && `store: ${store}`
      ].filter(Boolean).join(', ')
      throw new Error(meta ? `${detail} (${meta})` : detail)
    }
    if (!sessionId) throw new Error('DSH did not report a session ID')

    const { checkpoints, subagentCheckpoints, missingCheckpoints, summary } = parseRecordStderr(child.stderr, sessionId)
    const finished = Date.now()
    const payload = {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      engineVersion: pkg.version,
      action: 'record',
      ...(project && { project }),
      ...(options.task && { task: options.task }),
      id: sessionId,
      store,
      root,
      status: reason === 'completed' ? 'completed' : 'incomplete',
      reason,
      finalText,
      steps: summary ? summary.steps : null,
      modelCalls: summary ? summary.modelCalls : null,
      attemptsWithoutMessage: summary ? summary.attemptsWithoutMessage : null,
      toolCalls: summary ? summary.toolCalls : null,
      toolErrors: summary ? summary.toolErrors : null,
      usage: summary?.usage ?? nullUsage(),
      ...(summary?.model && { model: summary.model }),
      checkpoints,
      ...(subagentCheckpoints.length && { subagentCheckpoints }),
      missingCheckpoints,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      timing: { totalMs: finished - started }
    }
    if (project) {
      try {
        const recordFile = writeProjectRecord(project, payload, projectsDir)
        return { ...payload, recordFile }
      } catch (err) {
        throw new Error(`Failed to save project record for session ${sessionId} in project ${project}: ${err.message}`)
      }
    }
    return payload
  })
}

function executeBranchRun({ id, at, turn, store, explicitOut, maxSteps, maxTreeSteps = null, account, variant, frozenPatch = null, project = null }) {
  const started = Date.now()
  const ownFreeze = !frozenPatch && variant?.patch ? prepareFrozenPatches([variant]) : null
  try {
    const activePatch = frozenPatch || (ownFreeze ? ownFreeze.map.get(resolve(variant.patch)) : null)
    if (ownFreeze && activePatch) validateFrozenPatch(activePatch)
    const resolvedVariant = variant
      ? { ...variant, ...(activePatch && { patch: activePatch.originalPath, patchSha256: activePatch.sha256 }) }
      : null

    const forkConfig = {
      action: 'run',
      text: false,
      id,
      ...(at != null && { at }),
      ...(turn != null && { turn }),
      ...(store && { store }),
      ...(explicitOut && { out: explicitOut }),
      ...(resolvedVariant?.prompt && { prompt: resolvedVariant.prompt })
    }
    const forkPatch = buildPatch('run', forkConfig, Boolean(account))
    const forkStart = Date.now()
    let branch
    try {
      branch = runDshAction('run', forkPatch)
    } catch (err) {
      throw attachMissingSnapshotHint(err, { hasStore: Boolean(store), hasProject: Boolean(project) })
    }
    const forkMs = Date.now() - forkStart
    if (branch.status !== 'forked' || (explicitOut && !samePath(branch.cwd, explicitOut)))
      throw new Error('Unexpected fork result')

    const drivePatch = buildPatch('drive', {
      action: 'drive',
      branch,
      maxSteps: maxSteps ?? 1,
      ...(maxTreeSteps != null && { maxTreeSteps }),
      ...(resolvedVariant && { variant: resolvedVariant })
    }, Boolean(account))
    const runStart = Date.now()
    const result = runDshAction('run', drivePatch, {
      cwd: branch.cwd,
      extraPatches: activePatch ? [activePatch.frozenPath] : []
    })
    const finished = Date.now()
    const runMs = finished - runStart
    return {
      ...result,
      ...(project && { project }),
      engineVersion: pkg.version,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      timing: { forkMs, runMs, totalMs: finished - started }
    }
  } finally {
    ownFreeze?.cleanup()
  }
}

function formatArmOutput(a, project = null) {
  return {
    name: a.name,
    ...(a.group && { group: a.group, repeat: a.repeat }),
    ...(a.role && { role: a.role }),
    ...(Number.isSafeInteger(a.executionIndex) && { executionIndex: a.executionIndex }),
    ...(Number.isSafeInteger(a.blockIndex) && { blockIndex: a.blockIndex }),
    ...(a.pairKey && { pairKey: a.pairKey }),
    ...(project && !a.result?.project && { project }),
    variant: a.variant,
    ...a.result,
    ...(a.workspaceDiff !== undefined && { workspaceDiff: a.workspaceDiff })
  }
}

function runCompare(options, {
  executeBranch = executeBranchRun,
  attachDiffs = attachWorkspaceDiffs,
  buildCmp = buildComparison,
  validatePatch = executeBranch === executeBranchRun ? validateFrozenPatch : null
} = {}) {
  const started = Date.now()
  const repeats = options.repeats ?? 1
  const orderPolicy = options.orderPolicy ?? 'fixed'
  const orderSeed = options.orderSeed ?? ''
  const { project, projectsDir, store } = resolveConsumingProjectContext(options)
  let armsSpec = options.variants
  if (options.variantsFile) {
    const filePath = resolve(options.variantsFile)
    let raw
    try { raw = JSON.parse(readFileSync(filePath, 'utf8')) }
    catch { throw new Error('Failed to parse variants JSON file: ' + filePath) }
    const baseArms = normalizeArmList(Array.isArray(raw) ? raw : raw?.variants, { minArms: repeats >= 2 ? 1 : 2 })
    armsSpec = expandRepeatedArms(baseArms, repeats)
  }

  const baselineGroup = armsSpec[0]?.group ?? armsSpec[0]?.name ?? null
  const repeatKeysSorted = [...new Set(armsSpec.map(a => a.repeat ?? 1))].sort((a, b) => a - b)
  const blockIndexByRepeat = new Map(repeatKeysSorted.map((rep, i) => [rep, i]))
  const blockIndexByArmIdx = new Map(armsSpec.map((arm, idx) => [idx, blockIndexByRepeat.get(arm.repeat ?? 1) ?? 0]))

  // Freeze and pre-validate all unique variant patch files once before spending any model credits.
  const frozen = prepareFrozenPatches(armsSpec.map(a => a.variant))
  try {
    if (validatePatch) {
      for (const entry of frozen.map.values()) validatePatch(entry)
    }

    const at = options.at ?? options.event
    const outRoot = options.out ? resolve(options.out) : (project ? projectBranchOut(options.id, project, projectsDir) : null)
    if (outRoot) mkdirSync(outRoot)
    const progressFile = outRoot ? join(outRoot, '.replay-progress.json') : null

    const order = buildExecutionOrder(armsSpec, { orderPolicy, orderSeed })
    const actualIndices = []
    const executed = new Array(armsSpec.length)

    for (let stepIdx = 0; stepIdx < order.length; stepIdx++) {
      const idx = order[stepIdx]
      const arm = armsSpec[idx]
      const role = (arm.group ?? arm.name) === baselineGroup ? 'baseline' : 'treatment'
      const blockIndex = blockIndexByArmIdx.get(idx) ?? 0
      const pairKey = `${options.id}:${arm.repeat ?? 1}`
      const armOut = arm.out ? resolve(arm.out) : (outRoot ? join(outRoot, arm.name) : null)
      const frozenPatch = arm.variant?.patch ? frozen.map.get(resolve(arm.variant.patch)) : null
      const armVariant = arm.variant
        ? { ...arm.variant, ...(frozenPatch && { patch: frozenPatch.originalPath, patchSha256: frozenPatch.sha256 }) }
        : null
      try {
        const result = executeBranch({
          id: options.id,
          at,
          turn: options.turn,
          store,
          explicitOut: armOut,
          maxSteps: arm.maxSteps ?? options.maxSteps ?? 1,
          maxTreeSteps: arm.maxTreeSteps ?? options.maxTreeSteps ?? null,
          account: arm.account ?? options.account ?? false,
          variant: armVariant,
          frozenPatch,
          ...(project && { project })
        })
        actualIndices.push(idx)
        executed[idx] = {
          name: arm.name,
          ...(arm.group && { group: arm.group, repeat: arm.repeat }),
          role,
          executionIndex: stepIdx,
          blockIndex,
          pairKey,
          variant: armVariant,
          result
        }
        if (progressFile) {
          const done = executed.filter(Boolean)
          writeFileSync(progressFile, JSON.stringify({
            schemaVersion: 1,
            producer: 'dsh-agent-rsi/replay',
            engineVersion: pkg.version,
            action: 'compare',
            ...(project && { project }),
            partial: true,
            parent: options.id,
            startedAt: new Date(started).toISOString(),
            updatedAt: new Date().toISOString(),
            completedCount: done.length,
            totalArms: armsSpec.length,
            scheduling: buildSchedulingMetadata({
              orderPolicy,
              orderSeed,
              baselineGroup,
              armsSpec,
              plannedIndices: order,
              actualIndices,
              blockIndexByArmIdx
            }),
            completedArms: done.map(a => formatArmOutput(a, project)),
            pendingArms: order.slice(stepIdx + 1).map(i => armsSpec[i].name)
          }, null, 2), 'utf8')
        }
      } catch (err) {
        const wrappedErr = attachMissingSnapshotHint(err, { hasStore: Boolean(store), hasProject: Boolean(project) })
        const completedRaw = executed.filter(Boolean)
        const diffStart = Date.now()
        let completedWithDiffs = completedRaw
        let partialComparison = null
        try {
          if (completedRaw.length) completedWithDiffs = attachDiffs(completedRaw)
          if (completedWithDiffs.length >= 2) {
            partialComparison = buildCmp(completedWithDiffs, { baselineGroup })
          }
        } catch {
          // Preserve completed arm results even if diff calculation fails during error recovery.
        }
        const finished = Date.now()
        const diffMs = finished - diffStart
        const forkMs = completedRaw.reduce((sum, a) => sum + (a.result.timing?.forkMs ?? 0), 0)
        const runMs = completedRaw.reduce((sum, a) => sum + (a.result.timing?.runMs ?? 0), 0)
        const first = completedWithDiffs[0]?.result
        const partialPayload = {
          schemaVersion: 1,
          producer: 'dsh-agent-rsi/replay',
          engineVersion: pkg.version,
          action: 'compare',
          ...(project && { project }),
          partial: true,
          parent: options.id,
          ...(first && {
            at: first.at,
            boundary: first.boundary,
            turn: first.turn,
            step: first.step,
            store: first.store
          }),
          ...(outRoot && { out: outRoot }),
          ...(repeats > 1 && { repeats }),
          notRestored: NOT_RESTORED,
          startedAt: new Date(started).toISOString(),
          finishedAt: new Date(finished).toISOString(),
          timing: { forkMs, runMs, diffMs, totalMs: finished - started },
          scheduling: buildSchedulingMetadata({
            orderPolicy,
            orderSeed,
            baselineGroup,
            armsSpec,
            plannedIndices: order,
            actualIndices,
            blockIndexByArmIdx
          }),
          completedArms: completedWithDiffs.map(a => formatArmOutput(a, project)),
          failedArm: {
            name: arm.name,
            ...(arm.group && { group: arm.group, repeat: arm.repeat }),
            role,
            executionIndex: stepIdx,
            blockIndex,
            pairKey,
            variant: armVariant,
            error: wrappedErr.message
          },
          pendingArms: order.slice(stepIdx + 1).map(i => armsSpec[i].name),
          ...(partialComparison && { comparison: partialComparison })
        }
        if (progressFile) {
          writeFileSync(progressFile, JSON.stringify({ ...partialPayload, error: { message: wrappedErr.message } }, null, 2), 'utf8')
        }
        const failure = new Error(wrappedErr.message)
        failure.payload = partialPayload
        throw failure
      }
    }

    const diffStart = Date.now()
    const arms = attachDiffs(executed)
    const comparison = buildCmp(arms, { baselineGroup })
    const finished = Date.now()
    const diffMs = finished - diffStart
    const forkMs = arms.reduce((sum, a) => sum + (a.result.timing?.forkMs ?? 0), 0)
    const runMs = arms.reduce((sum, a) => sum + (a.result.timing?.runMs ?? 0), 0)
    if (progressFile) rmSync(progressFile, { force: true })
    const first = arms[0].result
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      engineVersion: pkg.version,
      action: 'compare',
      ...(project && { project }),
      parent: options.id,
      at: first.at,
      boundary: first.boundary,
      turn: first.turn,
      step: first.step,
      store: first.store,
      ...(outRoot && { out: outRoot }),
      ...(repeats > 1 && { repeats }),
      notRestored: NOT_RESTORED,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      timing: { forkMs, runMs, diffMs, totalMs: finished - started },
      scheduling: buildSchedulingMetadata({
        orderPolicy,
        orderSeed,
        baselineGroup,
        armsSpec,
        plannedIndices: order,
        actualIndices,
        blockIndexByArmIdx
      }),
      arms: arms.map(a => formatArmOutput(a, project)),
      comparison
    }
  } finally {
    frozen.cleanup()
  }
}

export function invoke(rawInput, deps = {}) {
  const { action, options } = validateInput(rawInput)

  if (action === 'record') return runRecord(options)

  if (action === 'list') return runList(options)

  if (action === 'recorder') {
    const root = options.store ? process.cwd() : resolveRepoRoot()
    const store = options.store ? resolve(options.store) : (resolveEnvStore() || defaultStore(root))
    const target = resolve(options.out)
    const patch = buildPatch('recorder', { action: 'recorder', store, root }, Boolean(options.account))
    writeFileSync(target, JSON.stringify(patch, null, 2), { flag: 'wx', encoding: 'utf8' })
    return { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: 'recorder', patch: target, store, root }
  }

  if (action === 'compare') return runCompare(options, deps)

  const { project, projectsDir, store } = resolveConsumingProjectContext(options)
  const at = options.at ?? options.event
  const explicitOut = options.out
    ? resolve(options.out)
    : ((action === 'fork' || action === 'run') && project ? projectBranchOut(options.id, project, projectsDir) : null)

  if (action === 'run') {
    return executeBranchRun({
      id: options.id,
      at,
      turn: options.turn,
      store,
      explicitOut,
      maxSteps: options.maxSteps ?? 1,
      maxTreeSteps: options.maxTreeSteps ?? null,
      account: Boolean(options.account),
      variant: options.variant ?? null,
      project
    })
  }

  const config = { action, text: Boolean(options.text) }
  if (action === 'inspect' && options.tree) config.tree = true
  if (action === 'replay') config.count = options.count ?? 1
  if (options.id != null) config.id = options.id
  if (at != null) config.at = at
  if (options.turn != null) config.turn = options.turn
  if (store) config.store = store
  if (explicitOut) config.out = explicitOut
  if (options.detail !== undefined) config.detail = options.detail
  if (options.stepRange !== undefined) config.stepRange = options.stepRange
  if (options.tools !== undefined) config.tools = options.tools
  if (options.failedOnly) config.failedOnly = true
  if (options.subagentId !== undefined) config.subagentId = options.subagentId
  if (options.maxPayloadBytes !== undefined) config.maxPayloadBytes = options.maxPayloadBytes
  if (options.blobDir !== undefined) config.blobDir = resolve(options.blobDir)

  const patch = buildPatch(action, config, Boolean(options.account))
  let res
  try {
    res = runDshAction(action, patch)
  } catch (err) {
    throw action === 'fork'
      ? attachMissingSnapshotHint(err, { hasStore: Boolean(store), hasProject: Boolean(project) })
      : err
  }
  return project ? { ...res, project } : res
}

const isMain = Boolean(process.argv[1] && existsSync(process.argv[1]) &&
  samePath(process.argv[1], fileURLToPath(import.meta.url)))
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
    const out = error?.payload
      ? { ...error.payload, error: { message: error.message } }
      : { schemaVersion: 1, producer: 'dsh-agent-rsi/replay', error: { message: error.message } }
    console.log(JSON.stringify(out))
    process.exitCode = 1
  }
}
