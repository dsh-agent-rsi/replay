import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { USAGE_FIELDS } from './tree.mjs'

export const DETAIL_LEVELS = Object.freeze(['summary', 'diagnostic', 'detailed'])
export const DEFAULT_MAX_PAYLOAD_BYTES = 4096
export const MIN_MAX_PAYLOAD_BYTES = 64
export const MAX_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024

const SECRET_ENV_KEY_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|AUTH|CREDENTIAL|PRIVATE[_-]?KEY|COOKIE|SESSION[_-]?KEY)/i
const SECRET_FIELD_KEY_RE = /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passwd|authorization|cookie|set[-_]?cookie|private[-_]?key|session[-_]?key)$/i
const BENIGN_ENV_VALUES = new Set([
  'true', 'false', '1', '0', 'yes', 'no',
  'read-only', 'ask', 'never', 'none', 'null', 'undefined',
  'localhost', '127.0.0.1', '0.0.0.0'
])

const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const AUTH_HEADER_RE = /(\bAuthorization\s*[:=]\s*)(?:Bearer|Basic|Token|Digest)\s+[^\s"'`,;\r\n]+/gi
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9._~+/=-])/g
const KNOWN_TOKEN_PREFIX_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g
const INLINE_KV_SECRET_RE = /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret)["']?\s*[=:]\s*)(['"]?)[^\s"'`&;,\r\n]{6,}\2/gi

export function collectEnvSecrets(env = process.env) {
  if (!env || typeof env !== 'object') return []
  const candidates = new Set()
  for (const [key, rawVal] of Object.entries(env)) {
    if (!SECRET_ENV_KEY_RE.test(key)) continue
    if (typeof rawVal !== 'string') continue
    const val = rawVal.trim()
    if (val.length < 8 || BENIGN_ENV_VALUES.has(val.toLowerCase())) continue
    candidates.add(val)
    try {
      const encoded = encodeURIComponent(val)
      if (encoded.length >= 8 && encoded !== val) candidates.add(encoded)
    } catch {
      // Ignore malformed surrogate sequences in env values.
    }
  }
  return [...candidates].sort((a, b) => b.length - a.length)
}

export function redactText(input, envSecrets = null) {
  if (typeof input !== 'string' || input.length === 0) return input
  const secrets = envSecrets ?? collectEnvSecrets()
  let out = input.replace(PEM_KEY_RE, '[REDACTED:PRIVATE_KEY]')
  for (const secret of secrets) {
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED:ENV]')
  }
  out = out
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]')
    .replace(KNOWN_TOKEN_PREFIX_RE, '[REDACTED:TOKEN]')
    .replace(INLINE_KV_SECRET_RE, '$1$2[REDACTED]$2')
  return out
}

export function redactValue(value, envSecrets = null, depth = 0) {
  if (value === null || value === undefined) return value
  const secrets = envSecrets ?? collectEnvSecrets()
  if (typeof value === 'string') return redactText(value, secrets)
  if (typeof value !== 'object') return value
  if (depth > 16) return '[MAX_DEPTH]'
  if (Array.isArray(value)) {
    return value.map(item => redactValue(item, secrets, depth + 1))
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_FIELD_KEY_RE.test(k) && v !== null && v !== undefined && v !== '') {
      out[k] = '[REDACTED]'
    } else {
      out[k] = redactValue(v, secrets, depth + 1)
    }
  }
  return out
}

export function truncateUtf8Head(text, maxBytes = DEFAULT_MAX_PAYLOAD_BYTES) {
  const str = String(text ?? '')
  const buf = Buffer.from(str, 'utf8')
  if (buf.length <= maxBytes) {
    return { text: str, truncated: false, originalBytes: buf.length }
  }
  let end = maxBytes
  // If buf[end] is a UTF-8 continuation byte (10xxxxxx), walk back to the start
  // of the split multi-byte sequence so no partial codepoint or U+FFFD is emitted.
  if (end < buf.length && (buf[end] & 0xc0) === 0x80) {
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
    originalBytes: buf.length
  }
}

export function persistRedactedBlob(blobDir, redactedText) {
  if (typeof blobDir !== 'string' || !blobDir.trim()) return null
  const dir = resolve(blobDir)
  mkdirSync(dir, { recursive: true })
  const sha = createHash('sha256').update(redactedText, 'utf8').digest('hex')
  const fileName = `${sha}.txt`
  const target = join(dir, fileName)
  if (!existsSync(target)) {
    const tmp = join(dir, `.${fileName}.${randomUUID()}.tmp`)
    writeFileSync(tmp, redactedText, 'utf8')
    renameSync(tmp, target)
  }
  return fileName
}

function boundRedactedString(rawText, { envSecrets, maxPayloadBytes, blobDir }) {
  const redacted = redactText(String(rawText ?? ''), envSecrets)
  const sliced = truncateUtf8Head(redacted, maxPayloadBytes)
  if (!sliced.truncated) {
    return { value: sliced.text, truncated: false, originalBytes: sliced.originalBytes, blobRef: null }
  }
  const blobRef = blobDir ? persistRedactedBlob(blobDir, redacted) : null
  return {
    value: sliced.text,
    truncated: true,
    originalBytes: sliced.originalBytes,
    blobRef
  }
}

function boundRedactedStructured(rawValue, { envSecrets, maxPayloadBytes, blobDir }) {
  const redacted = redactValue(rawValue, envSecrets)
  const serialized = typeof redacted === 'string' ? redacted : JSON.stringify(redacted)
  const byteLen = Buffer.byteLength(serialized, 'utf8')
  if (byteLen <= maxPayloadBytes) {
    return { fit: true, value: redacted, preview: null, originalBytes: byteLen, blobRef: null }
  }
  const sliced = truncateUtf8Head(serialized, maxPayloadBytes)
  const blobRef = blobDir ? persistRedactedBlob(blobDir, serialized) : null
  return {
    fit: false,
    value: null,
    preview: sliced.text,
    originalBytes: byteLen,
    blobRef
  }
}

function extractCallId(e) {
  const d = e?.data
  if (!d || typeof d !== 'object') return null
  const id = d.id ?? d.toolCallId ?? d.message?.toolCallId
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

export function buildToolCallIndex(events) {
  const callById = new Map()
  const callSeqToResultSeqs = new Map()
  const resultSeqToCall = new Map()
  const openCallsInStep = new Map()

  for (const e of events) {
    if (!e || typeof e !== 'object') continue
    const stepKey = `${e.data?.turn ?? 0}:${e.data?.step ?? 0}`
    if (e.type === 'tool/call') {
      const callId = extractCallId(e)
      const entry = { seq: e.seq, callId, tool: typeof e.data?.name === 'string' ? e.data.name : null, event: e }
      if (callId) callById.set(callId, entry)
      if (!openCallsInStep.has(stepKey)) openCallsInStep.set(stepKey, [])
      openCallsInStep.get(stepKey).push(entry)
    } else if (e.type === 'tool/result') {
      const callId = extractCallId(e)
      let matched = callId ? callById.get(callId) ?? null : null
      if (!matched) {
        const queue = openCallsInStep.get(stepKey)
        if (queue && queue.length > 0) matched = queue.shift()
      } else {
        const queue = openCallsInStep.get(stepKey)
        if (queue) {
          const idx = queue.indexOf(matched)
          if (idx >= 0) queue.splice(idx, 1)
        }
      }
      if (matched) {
        resultSeqToCall.set(e.seq, matched)
        if (!callSeqToResultSeqs.has(matched.seq)) callSeqToResultSeqs.set(matched.seq, [])
        callSeqToResultSeqs.get(matched.seq).push(e.seq)
      }
    }
  }
  return { callById, callSeqToResultSeqs, resultSeqToCall }
}

export function filterTraceEvents(range, { stepRange = null, tools = null, failedOnly = false, allEvents = null } = {}) {
  const hasStepFilter = Array.isArray(stepRange) && stepRange.length === 2
  const toolSet = Array.isArray(tools) && tools.length > 0 ? new Set(tools) : null
  if (!hasStepFilter && !toolSet && !failedOnly) return range

  const indexSource = allEvents ?? range
  const { resultSeqToCall } = buildToolCallIndex(indexSource)
  const inStepRange = e => {
    if (!hasStepFilter) return true
    const step = e?.data?.step
    return Number.isInteger(step) && step >= stepRange[0] && step <= stepRange[1]
  }

  const resolveToolName = e => {
    if (e.type === 'tool/call') return typeof e.data?.name === 'string' ? e.data.name : null
    if (e.type === 'tool/result') {
      const direct = e.data?.name ?? e.data?.toolName ?? e.data?.message?.toolName
      if (typeof direct === 'string' && direct) return direct
      return resultSeqToCall.get(e.seq)?.tool ?? null
    }
    return null
  }

  const isFailedResult = e =>
    e.type === 'tool/result' && Boolean(e.data?.message?.isError ?? e.data?.isError)

  const keepSeqs = new Set()
  const rangeBySeq = new Map(range.map(e => [e.seq, e]))

  if (failedOnly) {
    for (const e of range) {
      if (isFailedResult(e)) {
        const toolName = resolveToolName(e)
        if (toolSet && (!toolName || !toolSet.has(toolName))) continue
        if (!inStepRange(e)) continue
        keepSeqs.add(e.seq)
        const pairedCall = resultSeqToCall.get(e.seq)
        if (pairedCall && rangeBySeq.has(pairedCall.seq) && inStepRange(pairedCall.event)) {
          keepSeqs.add(pairedCall.seq)
        }
      } else if (e.type === 'assistant/attempt' && !toolSet && inStepRange(e)) {
        keepSeqs.add(e.seq)
      }
    }
    return range.filter(e => keepSeqs.has(e.seq))
  }

  for (const e of range) {
    if (!inStepRange(e)) continue
    if (toolSet) {
      if (e.type !== 'tool/call' && e.type !== 'tool/result') continue
      const toolName = resolveToolName(e)
      if (!toolName || !toolSet.has(toolName)) continue
      keepSeqs.add(e.seq)
      if (e.type === 'tool/result') {
        const pairedCall = resultSeqToCall.get(e.seq)
        if (pairedCall && rangeBySeq.has(pairedCall.seq) && inStepRange(pairedCall.event)) {
          keepSeqs.add(pairedCall.seq)
        }
      }
    } else {
      keepSeqs.add(e.seq)
    }
  }
  return range.filter(e => keepSeqs.has(e.seq))
}

function extractVisibleContentParts(rawContent) {
  if (typeof rawContent === 'string') {
    return { text: rawContent, nonTextParts: [] }
  }
  if (!Array.isArray(rawContent)) {
    return { text: '', nonTextParts: [] }
  }
  const textParts = []
  const nonTextParts = []
  for (const part of rawContent) {
    if (!part || typeof part !== 'object') continue
    // Never forward hidden reasoning / thinking streams at any detail level.
    if (part.type === 'reasoning' || part.type === 'thinking' || part.type === 'redacted_thinking') {
      continue
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      textParts.push(part.text)
    } else if (part.type === 'image' || part.type === 'audio' || part.type === 'video' || typeof part.data === 'string') {
      nonTextParts.push({ type: part.type ?? 'binary', omittedBinary: true })
    } else if (part.type === 'tool-call') {
      nonTextParts.push({ type: 'tool-call', id: part.id ?? null, name: part.name ?? null })
    } else {
      const { data: _omitData, bytes: _omitBytes, ...safeMeta } = part
      nonTextParts.push(safeMeta)
    }
  }
  return { text: textParts.join('\n'), nonTextParts }
}

export function projectDiagnosticEvent(e, {
  detail = 'summary',
  showText = false,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  blobDir = null,
  envSecrets = null,
  toolCallIndex = null
} = {}) {
  const { type, seq, data = {} } = e
  const row = { seq, type, turn: data.turn, step: data.step }
  if (type === 'tool/call') row.tool = data.name
  if (type === 'tool/result') row.failed = Boolean(data.message?.isError ?? data.isError)
  if (type === 'turn/end') row.reason = data.reason?.kind

  if (detail === 'summary') {
    if (showText && ['user/message', 'assistant/message', 'tool/result'].includes(type)) {
      const content = (data.message ?? data).content
      row.text = typeof content === 'string'
        ? content
        : (content ?? []).filter(part => part?.type === 'text').map(part => part.text).join('\n')
    }
    return row
  }

  const secrets = envSecrets ?? collectEnvSecrets()
  const boundOpts = { envSecrets: secrets, maxPayloadBytes, blobDir }

  if (type === 'tool/call') {
    const callId = extractCallId(e)
    if (callId) row.toolCallId = callId
    if (data.arguments !== undefined) {
      let parsedArgs = data.arguments
      if (typeof data.arguments === 'string') {
        try {
          parsedArgs = JSON.parse(data.arguments)
        } catch {
          parsedArgs = data.arguments
        }
      }
      if (typeof parsedArgs === 'string') {
        const bounded = boundRedactedString(parsedArgs, boundOpts)
        if (bounded.truncated) {
          row.argsPreview = bounded.value
          row.argsTruncated = true
          row.argsOriginalBytes = bounded.originalBytes
          if (bounded.blobRef) row.argsBlobRef = bounded.blobRef
        } else {
          row.args = bounded.value
        }
      } else {
        const bounded = boundRedactedStructured(parsedArgs, boundOpts)
        if (bounded.fit) {
          row.args = bounded.value
        } else {
          row.argsPreview = bounded.preview
          row.argsTruncated = true
          row.argsOriginalBytes = bounded.originalBytes
          if (bounded.blobRef) row.argsBlobRef = bounded.blobRef
        }
      }
    }
    return row
  }

  if (type === 'tool/result') {
    const matchedCall = toolCallIndex?.resultSeqToCall?.get(seq) ?? null
    const callId = extractCallId(e) ?? matchedCall?.callId ?? null
    if (callId) row.toolCallId = callId
    const toolName = data.name ?? data.toolName ?? data.message?.toolName ?? matchedCall?.tool ?? null
    if (typeof toolName === 'string' && toolName) row.tool = toolName

    const msg = (data.message && typeof data.message === 'object') ? data.message : data
    const { text: visText, nonTextParts } = extractVisibleContentParts(msg.content)
    const resultPayload = { isError: row.failed }

    if (visText.length > 0) {
      const bounded = boundRedactedString(visText, boundOpts)
      resultPayload.text = bounded.value
      if (bounded.truncated) {
        resultPayload.truncated = true
        resultPayload.originalBytes = bounded.originalBytes
        if (bounded.blobRef) resultPayload.blobRef = bounded.blobRef
      }
      if (showText) row.text = bounded.value
    } else if (showText) {
      row.text = ''
    }

    if (Number.isInteger(msg.exitCode ?? data.exitCode)) {
      resultPayload.exitCode = msg.exitCode ?? data.exitCode
    }
    const rawStructuredErr = msg.error ?? data.error ?? msg.details ?? data.details
    if (rawStructuredErr !== undefined && rawStructuredErr !== null) {
      const boundedStruct = boundRedactedStructured(rawStructuredErr, boundOpts)
      if (boundedStruct.fit) {
        resultPayload.structured = boundedStruct.value
      } else {
        resultPayload.structuredPreview = boundedStruct.preview
        resultPayload.structuredTruncated = true
        resultPayload.structuredOriginalBytes = boundedStruct.originalBytes
        if (boundedStruct.blobRef) resultPayload.structuredBlobRef = boundedStruct.blobRef
      }
    }
    if (detail === 'detailed' && nonTextParts.length > 0) {
      resultPayload.parts = redactValue(nonTextParts, secrets)
    }
    row.result = resultPayload
    return row
  }

  if (type === 'user/message' || type === 'assistant/message') {
    const msg = (data.message && typeof data.message === 'object') ? data.message : data
    const { text: visText, nonTextParts } = extractVisibleContentParts(msg.content)
    const bounded = boundRedactedString(visText, boundOpts)
    row.text = bounded.value
    if (bounded.truncated) {
      row.textTruncated = true
      row.textOriginalBytes = bounded.originalBytes
      if (bounded.blobRef) row.textBlobRef = bounded.blobRef
    }
    if (detail === 'detailed') {
      if (type === 'user/message' && typeof data.source?.kind === 'string') {
        row.sourceKind = data.source.kind
      }
      if (type === 'assistant/message') {
        const usageSrc = data.usage ?? msg.usage
        if (usageSrc && typeof usageSrc === 'object') {
          row.usage = Object.fromEntries(
            USAGE_FIELDS.map(f => [f, Number.isFinite(usageSrc[f]) ? usageSrc[f] : null])
          )
        }
        const model = data.model ?? msg.model
        if (typeof model === 'string' && model) row.model = model
        const stopReason = data.stopReason ?? msg.stopReason ?? data.reason?.kind
        if (typeof stopReason === 'string' && stopReason) row.stopReason = stopReason
        const toolCallRefs = nonTextParts.filter(p => p.type === 'tool-call')
        if (toolCallRefs.length > 0) row.toolCallRefs = toolCallRefs
      }
    }
    return row
  }

  if (detail === 'detailed') {
    if (type === 'assistant/attempt') {
      if (Number.isInteger(data.attempt)) row.attempt = data.attempt
      const rawErr = data.error?.message ?? data.error ?? data.reason
      if (rawErr !== undefined && rawErr !== null) {
        const bounded = boundRedactedString(typeof rawErr === 'string' ? rawErr : JSON.stringify(rawErr), boundOpts)
        row.error = bounded.value
        if (bounded.truncated) {
          row.errorTruncated = true
          row.errorOriginalBytes = bounded.originalBytes
          if (bounded.blobRef) row.errorBlobRef = bounded.blobRef
        }
      }
    } else if (type === 'subagent/catalog') {
      row.subagent = {
        childId: data.childId ?? null,
        name: data.name ?? null,
        label: data.label ?? null,
        mode: data.mode ?? null
      }
    } else if (type === 'workspace-root/change') {
      row.workspace = {
        cwd: typeof data.cwd === 'string' ? redactText(data.cwd, secrets) : null,
        ...(data.host !== undefined && { host: data.host })
      }
    } else if (type === 'compaction' || type.endsWith('/compaction') || type.startsWith('compaction/')) {
      const compaction = {}
      if (Number.isFinite(data.beforeTokens)) compaction.beforeTokens = data.beforeTokens
      if (Number.isFinite(data.afterTokens)) compaction.afterTokens = data.afterTokens
      const rawSummary = data.summary ?? data.text
      if (typeof rawSummary === 'string' && rawSummary) {
        const bounded = boundRedactedString(rawSummary, boundOpts)
        compaction.summary = bounded.value
        if (bounded.truncated) {
          compaction.truncated = true
          compaction.originalBytes = bounded.originalBytes
          if (bounded.blobRef) compaction.blobRef = bounded.blobRef
        }
      }
      row.compaction = compaction
    } else if ((type === 'turn/start' || type === 'step/start') && Array.isArray(data.tools)) {
      row.toolDefinitions = data.tools
        .map(t => (typeof t === 'string' ? t : (typeof t?.name === 'string' ? t.name : null)))
        .filter(Boolean)
    }
  }

  return row
}
