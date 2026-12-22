export const USAGE_FIELDS = Object.freeze([
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens'
])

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
  const items = childRecords.map(child => ({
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

export async function collectOfflineTree(sessionData, rootId, rootEvents, { fromSeq = 0 } = {}) {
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
