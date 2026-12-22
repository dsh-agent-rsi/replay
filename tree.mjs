import { realpathSync } from 'node:fs'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'

export const USAGE_FIELDS = Object.freeze([
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens'
])

export const WRITE_ACTIVITY = Object.freeze(['read_only', 'structured', 'opaque', 'unknown'])
export const WORKSPACE_ATTRIBUTION = Object.freeze(['none', 'exact', 'path_filtered', 'ambiguous', 'unknown'])

// Verified DSH 0.3.0-rc.4 tools with zero direct workspace file writes (tree-internal delegation tools
// spawn/message tracked subagents whose own logs are accounted for separately). Unknown/custom/MCP tools
// and `session_send_message` (steers untracked top-level sessions) intentionally fail closed to opaque.
const READ_ONLY_TOOLS = new Set([
  'read', 'read_image', 'glob', 'grep',
  'web_search', 'web_fetch',
  'subagent', 'subagent_fork', 'send_message', 'interrupt_agent',
  'list_agents', 'wait_agent', 'list_subagent_models',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'job_output', 'job_list',
  'terminal_read', 'terminal_list',
  'list_host', 'cordis_inspect',
  'team_task_list', 'team_task_get',
  'get_goal', 'schedule_list', 'schedule_view',
  'ask_user_question', 'present'
])

const STRUCTURED_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
const PATCH_HEADER_PREFIXES = ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ']
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'

function pathKey(p) {
  return CASE_INSENSITIVE ? p.toLowerCase() : p
}

function canonicalDirKey(p) {
  try {
    return pathKey((realpathSync.native ?? realpathSync)(p))
  } catch {
    return pathKey(resolve(p))
  }
}

export function normalizeWorkspacePath(rawPath, cwd = null) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  // DSH expands leading ~ / ~/ against the user home directory (fail closed).
  if (trimmed === '~' || /^~[\\/]/.test(trimmed)) return null
  if (cwd != null) {
    const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed)
    const rel = relative(cwd, abs)
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null
    return rel.split(sep).join('/')
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) return null
  const norm = posix.normalize(trimmed.replaceAll('\\', '/'))
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null
  return norm
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function analyzeToolWrites(events, { cwd = null } = {}) {
  if (!Array.isArray(events)) {
    return { writeActivity: 'unknown', touchedPaths: [], opaqueTools: [] }
  }
  const touched = new Set()
  const opaque = new Set()
  const canonicalCwdKey = cwd != null ? canonicalDirKey(cwd) : null
  let seenEventCwdKey = null
  for (const event of events) {
    if (event?.type === 'workspace-root/change') {
      if (event.data?.host != null) {
        opaque.add('workspace-root/change')
      } else if (typeof event.data?.cwd === 'string') {
        const nextKey = canonicalDirKey(event.data.cwd)
        if (canonicalCwdKey != null) {
          if (nextKey !== canonicalCwdKey) opaque.add('workspace-root/change')
        } else if (seenEventCwdKey != null && nextKey !== seenEventCwdKey) {
          opaque.add('workspace-root/change')
        }
        seenEventCwdKey = nextKey
      } else {
        opaque.add('workspace-root/change')
      }
      continue
    }
    if (event?.type === 'tool/ptc-dispatch' || event?.type === 'tool/ptc-dispatch-start') {
      opaque.add(event.type)
      continue
    }
    if (event?.type !== 'tool/call') continue
    const name = event.data?.name
    if (typeof name !== 'string' || !name.trim()) {
      opaque.add('<unknown>')
      continue
    }
    if (READ_ONLY_TOOLS.has(name)) continue
    if (!STRUCTURED_WRITE_TOOLS.has(name)) {
      opaque.add(name)
      continue
    }
    const args = parseToolArgs(event.data?.arguments)
    if (!args) {
      opaque.add(name)
      continue
    }
    if (name === 'write' || name === 'edit') {
      const norm = normalizeWorkspacePath(args.file_path, cwd)
      if (!norm) opaque.add(name)
      else touched.add(norm)
    } else if (name === 'str_replace_editor') {
      if (typeof args.command !== 'string' || !args.command.trim()) {
        opaque.add(name)
        continue
      }
      if (args.command === 'view') continue
      const norm = normalizeWorkspacePath(args.path, cwd)
      if (!norm) opaque.add(name)
      else touched.add(norm)
    } else if (name === 'apply_patch') {
      if (typeof args.input !== 'string') {
        opaque.add(name)
        continue
      }
      const extracted = []
      let invalid = false
      for (const line of args.input.split(/\r?\n/)) {
        const prefix = PATCH_HEADER_PREFIXES.find(p => line.startsWith(p))
        if (!prefix) continue
        const norm = normalizeWorkspacePath(line.slice(prefix.length), cwd)
        if (!norm) {
          invalid = true
          break
        }
        extracted.push(norm)
      }
      if (invalid || extracted.length === 0) {
        opaque.add(name)
        continue
      }
      for (const p of extracted) touched.add(p)
    }
  }
  const touchedPaths = [...touched].sort()
  const opaqueTools = [...opaque].sort()
  const writeActivity = opaqueTools.length > 0
    ? 'opaque'
    : touchedPaths.length > 0 ? 'structured' : 'read_only'
  return { writeActivity, touchedPaths, opaqueTools }
}

export function computeWindowOverlaps(childRecords, { finalTick, isAncestor = () => false } = {}) {
  for (const rec of childRecords) {
    if (rec.firstStartTick == null) {
      rec.windowOverlappedIds = null
      rec.lineageOverlappedIds = null
      continue
    }
    const spans = Array.isArray(rec.spans) ? rec.spans : []
    const winStart = rec.firstStartTick
    const hasUnclosed = spans.some(s => s.unclosed || s.endTick >= finalTick)
    const winEnd = hasUnclosed ? finalTick : (rec.lastEndTick ?? finalTick)
    const overlapped = new Set()
    const lineageOverlapped = new Set()
    for (const other of childRecords) {
      if (other.id === rec.id) continue
      // Catalog-only peers have unknown timing, so conservatively treat them as overlapping.
      const otherSpans = Array.isArray(other.spans) ? other.spans : []
      const overlapsWindow = other.firstStartTick == null
        || otherSpans.some(s => s.startTick < winEnd && s.endTick > winStart)
      if (!overlapsWindow) continue
      if (isAncestor(rec.id, other.id) || isAncestor(other.id, rec.id)) {
        lineageOverlapped.add(other.id)
      } else {
        overlapped.add(other.id)
      }
    }
    rec.windowOverlappedIds = overlapped
    rec.lineageOverlappedIds = lineageOverlapped
  }
  return childRecords
}

function isPotentialWriter(rec) {
  return rec.writeActivity !== 'read_only'
}

function allDisjointStructuredWith(rec, peers) {
  if (rec.writeActivity !== 'structured' || rec.touchedPaths.length === 0) return false
  const myKeys = new Set(rec.touchedPaths.map(pathKey))
  return peers.every(peer =>
    peer.writeActivity === 'structured'
    && Array.isArray(peer.touchedPaths)
    && peer.touchedPaths.length > 0
    && peer.touchedPaths.every(p => !myKeys.has(pathKey(p)))
  )
}

export function resolveWorkspaceAttribution(childRecords) {
  const byId = new Map()
  for (const rec of childRecords) {
    byId.set(rec.id, {
      ...rec,
      writeActivity: rec.writeActivity ?? 'unknown',
      touchedPaths: Array.isArray(rec.touchedPaths) ? rec.touchedPaths : [],
      opaqueTools: Array.isArray(rec.opaqueTools) ? rec.opaqueTools : []
    })
  }
  return childRecords.map(raw => {
    const rec = byId.get(raw.id)
    const wa = rec.writeActivity
    if (wa === 'read_only') {
      return { ...rec, concurrentWriters: false, workspaceAttribution: 'none' }
    }
    const extraPeers = []
    if (rec.rootWindowWrite && isPotentialWriter(rec.rootWindowWrite)) {
      extraPeers.push(rec.rootWindowWrite)
    }
    if (rec.lineageOverlappedIds != null) {
      for (const relId of rec.lineageOverlappedIds) {
        const relPeer = byId.get(relId)
        if (relPeer && isPotentialWriter(relPeer)) extraPeers.push(relPeer)
      }
    }
    if (Array.isArray(rec.lineageWriters)) {
      for (const relPeer of rec.lineageWriters) {
        if (relPeer && isPotentialWriter(relPeer)) extraPeers.push(relPeer)
      }
    }
    if (rec.windowOverlappedIds == null) {
      if (rec.concurrentWriters === true) {
        return { ...rec, concurrentWriters: true, workspaceAttribution: 'ambiguous' }
      }
      if (extraPeers.length > 0) {
        return allDisjointStructuredWith(rec, extraPeers)
          ? { ...rec, concurrentWriters: false, workspaceAttribution: (rec.startTree && rec.endTree) ? 'path_filtered' : 'unknown' }
          : { ...rec, concurrentWriters: false, workspaceAttribution: 'ambiguous' }
      }
      return {
        ...rec,
        concurrentWriters: false,
        workspaceAttribution: (rec.startTree && rec.endTree) ? 'exact' : 'unknown'
      }
    }
    const overlapIds = [...rec.windowOverlappedIds]
    const writerPeers = overlapIds.map(id => byId.get(id)).filter(p => p && isPotentialWriter(p))
    const concurrentWriters = writerPeers.length > 0 && !allDisjointStructuredWith(rec, writerPeers)
    const attributionPeers = [...writerPeers, ...extraPeers]
    if (attributionPeers.length === 0) {
      return {
        ...rec,
        concurrentWriters: false,
        workspaceAttribution: (rec.startTree && rec.endTree) ? 'exact' : 'unknown'
      }
    }
    if (allDisjointStructuredWith(rec, attributionPeers)) {
      return {
        ...rec,
        concurrentWriters: false,
        workspaceAttribution: (rec.startTree && rec.endTree) ? 'path_filtered' : 'unknown'
      }
    }
    return { ...rec, concurrentWriters, workspaceAttribution: 'ambiguous' }
  })
}

export function nullUsage() {
  return Object.fromEntries(USAGE_FIELDS.map(field => [field, null]))
}

export function zeroUsage() {
  return Object.fromEntries(USAGE_FIELDS.map(field => [field, 0]))
}

export function summarizeEvents(events, { zeroIfEmpty = false } = {}) {
  const steps = events.filter(e => e.type === 'step/start').length
  const messages = events.filter(e => e.type === 'assistant/message')
  const attemptsWithoutMessage = events.filter(e => e.type === 'assistant/attempt').length
  const modelCalls = messages.length + attemptsWithoutMessage
  const toolCalls = events.filter(e => e.type === 'tool/call').length
  const toolErrors = events.filter(e => e.type === 'tool/result' && e.data?.message?.isError).length
  const finish = events.findLast(e => e.type === 'turn/end')?.data?.reason ?? null
  const usage = {}
  for (const field of USAGE_FIELDS) {
    if (!attemptsWithoutMessage && messages.length === 0 && zeroIfEmpty) {
      usage[field] = 0
    } else if (!attemptsWithoutMessage && messages.length > 0 && messages.every(e => Number.isFinite(e.data?.usage?.[field]))) {
      usage[field] = messages.reduce((sum, e) => sum + e.data.usage[field], 0)
    } else {
      usage[field] = null
    }
  }
  return {
    steps,
    modelCalls,
    attemptsWithoutMessage,
    toolCalls,
    toolErrors,
    usage,
    finish,
    lastAssistantMessage: messages.at(-1) ?? null
  }
}

export function sumUsage(usages) {
  if (!usages.length) return zeroUsage()
  const out = {}
  for (const field of USAGE_FIELDS) {
    out[field] = usages.every(u => u && Number.isFinite(u[field]))
      ? usages.reduce((sum, u) => sum + u[field], 0)
      : null
  }
  return out
}

function sumField(items, getter) {
  if (!items.length) return 0
  const vals = items.map(getter)
  return vals.every(Number.isFinite) ? vals.reduce((sum, v) => sum + v, 0) : null
}

function addMaybe(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) ? a + b : null
}

export function collectCatalogChildren(events, fromSeq = 0) {
  const seen = new Set()
  const out = []
  for (const e of events) {
    if (e.seq < fromSeq || e.type !== 'subagent/catalog' || !e.data?.childId) continue
    if (seen.has(e.data.childId)) continue
    seen.add(e.data.childId)
    out.push({
      id: e.data.childId,
      mode: e.data.mode ?? 'unknown',
      name: e.data.name ?? null,
      label: e.data.label ?? null,
      parentSeq: e.seq
    })
  }
  return out
}

function isUsageComplete(usage) {
  return Boolean(usage) && USAGE_FIELDS.every(field => Number.isFinite(usage[field]))
}

function isFailedChild(child) {
  return Boolean((child.stopReason && child.stopReason !== 'completed') || child.status === 'incomplete' || child.status === 'error')
}

export function deriveChildStatus(summary, stopReason = null) {
  if (stopReason) {
    return { status: stopReason === 'completed' ? 'completed' : 'incomplete', stopReason }
  }
  const kind = summary.finish?.kind
  if (kind === 'completed') return { status: 'completed', stopReason: 'completed' }
  if (kind) return { status: 'incomplete', stopReason: kind }
  return { status: summary.steps > 0 ? 'incomplete' : 'unknown', stopReason: null }
}

export function buildRunTreeArtifacts({
  rootId,
  rootSummary,
  rootStatus,
  rootReason,
  rootStartTree = null,
  rootEndTree = null,
  activations = [],
  childRecords = []
}) {
  const attributedRecords = childRecords.every(c => typeof c.workspaceAttribution === 'string')
    ? childRecords
    : resolveWorkspaceAttribution(childRecords)
  const items = attributedRecords.map(child => ({
    id: child.id,
    parentId: child.parentId,
    depth: child.depth,
    ...(child.name && { name: child.name }),
    ...(child.label && { label: child.label }),
    ...(child.provider && { provider: child.provider }),
    ...(child.mode && { mode: child.mode }),
    local: Boolean(child.local),
    hasLog: Boolean(child.hasLog),
    status: child.status,
    ...(child.stopReason && { stopReason: child.stopReason }),
    ...(child.startTree && { startTree: child.startTree }),
    ...(child.endTree && { endTree: child.endTree }),
    concurrentWriters: Boolean(child.concurrentWriters),
    writeActivity: child.writeActivity ?? 'unknown',
    workspaceAttribution: child.workspaceAttribution ?? 'unknown',
    ...(child.touchedPaths?.length && { touchedPaths: child.touchedPaths }),
    ...(child.opaqueTools?.length && { opaqueTools: child.opaqueTools }),
    ...(child.workspaceDiff && { workspaceDiff: child.workspaceDiff }),
    steps: child.summary.steps,
    modelCalls: child.summary.modelCalls,
    attemptsWithoutMessage: child.summary.attemptsWithoutMessage,
    toolCalls: child.summary.toolCalls,
    toolErrors: child.summary.toolErrors,
    usage: child.summary.usage
  }))

  const count = items.length
  const maxDepth = count ? Math.max(...items.map(item => item.depth)) : 0
  const failed = items.filter(isFailedChild).length
  const accountingComplete = count === 0 || items.every(item =>
    item.hasLog && Number.isFinite(item.steps) && isUsageComplete(item.usage))
  const concurrentWriters = items.some(item => item.concurrentWriters)

  const subagentSteps = sumField(items, item => item.steps)
  const subagentModelCalls = sumField(items, item => item.modelCalls)
  const subagentAttempts = sumField(items, item => item.attemptsWithoutMessage)
  const subagentToolCalls = sumField(items, item => item.toolCalls)
  const subagentToolErrors = sumField(items, item => item.toolErrors)
  const subagentUsage = count === 0 ? zeroUsage() : sumUsage(items.map(item => item.usage))

  const subagents = {
    count,
    activations: activations.length,
    maxDepth,
    failed,
    accountingComplete,
    concurrentWriters,
    steps: subagentSteps,
    modelCalls: subagentModelCalls,
    attemptsWithoutMessage: subagentAttempts,
    toolCalls: subagentToolCalls,
    toolErrors: subagentToolErrors,
    usage: subagentUsage,
    items
  }

  const tree = {
    steps: count === 0 ? rootSummary.steps : addMaybe(rootSummary.steps, subagentSteps),
    modelCalls: count === 0 ? rootSummary.modelCalls : addMaybe(rootSummary.modelCalls, subagentModelCalls),
    attemptsWithoutMessage: count === 0 ? rootSummary.attemptsWithoutMessage : addMaybe(rootSummary.attemptsWithoutMessage, subagentAttempts),
    toolCalls: count === 0 ? rootSummary.toolCalls : addMaybe(rootSummary.toolCalls, subagentToolCalls),
    toolErrors: count === 0 ? rootSummary.toolErrors : addMaybe(rootSummary.toolErrors, subagentToolErrors),
    usage: count === 0 ? rootSummary.usage : sumUsage([rootSummary.usage, subagentUsage])
  }

  const rootNode = {
    id: rootId,
    parentId: null,
    depth: 0,
    role: 'root',
    local: true,
    status: rootStatus,
    ...(rootReason && { reason: rootReason }),
    ...(rootStartTree && { startTree: rootStartTree }),
    ...(rootEndTree && { endTree: rootEndTree }),
    concurrentWriters: false,
    steps: rootSummary.steps,
    modelCalls: rootSummary.modelCalls,
    attemptsWithoutMessage: rootSummary.attemptsWithoutMessage,
    toolCalls: rootSummary.toolCalls,
    toolErrors: rootSummary.toolErrors,
    usage: rootSummary.usage
  }

  const seenEdgeChildren = new Set(activations.map(act => act.childId))
  const edges = activations.map((act, activationIndex) => ({
    from: act.parentId,
    to: act.childId,
    kind: 'spawn',
    ...(act.runId && { runId: act.runId }),
    ...(act.parentSeq != null && { parentSeq: act.parentSeq }),
    activationIndex
  }))
  for (const child of childRecords) {
    if (seenEdgeChildren.has(child.id)) continue
    seenEdgeChildren.add(child.id)
    edges.push({
      from: child.parentId,
      to: child.id,
      kind: 'spawn',
      ...(child.parentSeq != null && { parentSeq: child.parentSeq }),
      activationIndex: edges.length
    })
  }

  return {
    subagents,
    tree,
    graph: {
      rootId,
      nodes: [rootNode, ...items],
      edges
    }
  }
}

export async function collectOfflineTree(sessionData, rootId, rootEvents, { fromSeq = 0, cwd = null } = {}) {
  const ownRootEvents = fromSeq > 0 ? rootEvents.filter(e => e.seq >= fromSeq) : rootEvents
  const rootSummary = summarizeEvents(ownRootEvents, { zeroIfEmpty: false })
  const rootFinish = rootSummary.finish?.kind ?? 'unknown'
  const rootStatus = rootFinish === 'completed' && rootSummary.steps > 0 ? 'completed' : 'incomplete'
  const visited = new Set([rootId])
  const childRecords = []
  const activations = []

  const walk = async (parentId, parentEvents, depth) => {
    for (const entry of collectCatalogChildren(parentEvents, 0)) {
      if (visited.has(entry.id)) continue
      visited.add(entry.id)
      activations.push({ parentId, childId: entry.id, parentSeq: entry.parentSeq })
      let opened = null
      let childEvents = null
      if (entry.mode !== 'external') {
        try {
          opened = await sessionData.open(entry.id, { mode: 'read' })
          const count = opened.persistedEventCount
          const start = Number.isSafeInteger(opened.inheritedEventCount) && opened.inheritedEventCount > 0
            ? opened.inheritedEventCount : 0
          if (Number.isSafeInteger(count) && count >= start) childEvents = await opened.readEvents(start, count)
        } catch {
          childEvents = null
        }
      }
      if (childEvents) {
        const summary = summarizeEvents(childEvents, { zeroIfEmpty: true })
        const writeInfo = analyzeToolWrites(childEvents, { cwd })
        const { status, stopReason } = deriveChildStatus(summary)
        childRecords.push({
          id: entry.id,
          parentId,
          parentSeq: entry.parentSeq,
          depth,
          name: entry.name,
          label: entry.label,
          provider: null,
          mode: entry.mode,
          local: true,
          hasLog: true,
          status,
          stopReason,
          startTree: null,
          endTree: null,
          concurrentWriters: false,
          windowOverlappedIds: null,
          ...writeInfo,
          summary
        })
        await walk(entry.id, childEvents, depth + 1)
      } else {
        childRecords.push({
          id: entry.id,
          parentId,
          parentSeq: entry.parentSeq,
          depth,
          name: entry.name,
          label: entry.label,
          provider: null,
          mode: entry.mode,
          local: entry.mode !== 'external',
          hasLog: false,
          status: 'unknown',
          stopReason: null,
          startTree: null,
          endTree: null,
          concurrentWriters: false,
          windowOverlappedIds: null,
          writeActivity: 'unknown',
          touchedPaths: [],
          opaqueTools: [],
          summary: {
            steps: null,
            modelCalls: null,
            attemptsWithoutMessage: null,
            toolCalls: null,
            toolErrors: null,
            usage: nullUsage()
          }
        })
      }
    }
  }

  await walk(rootId, ownRootEvents, 1)
  const { subagents, graph } = buildRunTreeArtifacts({
    rootId,
    rootSummary,
    rootStatus,
    rootReason: rootFinish,
    activations,
    childRecords
  })
  return { subagents, graph }
}
