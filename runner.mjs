import { randomUUID } from 'node:crypto'
import { originalPrompt } from './selection.mjs'
import { captureWorktreeTree, realpath, samePath, workspaceDiff } from './snapshots.mjs'
import { analyzeToolWrites, buildRunTreeArtifacts, collectCatalogChildren, computeWindowOverlaps, deriveChildStatus, nullUsage, resolveWorkspaceAttribution, summarizeEvents } from './tree.mjs'

function buildInput(history, at, rerun, variant, { allowAgentMessage = false } = {}) {
  if (variant?.prompt) {
    return {
      replayMode: 'replaced_prompt',
      input: { source: { kind: 'user' }, content: [{ type: 'text', text: variant.prompt }] }
    }
  }
  if (variant?.inject) {
    if (rerun) {
      const baseText = originalPrompt(history, at, { allowAgentMessage }).map(part => part.text).join('\n')
      return {
        replayMode: 'injected_prompt',
        input: { source: { kind: 'user' }, content: [{ type: 'text', text: `${baseText}\n\n${variant.inject}` }] }
      }
    }
    return {
      replayMode: 'injected_prompt',
      input: { source: { kind: 'user' }, content: [{ type: 'text', text: variant.inject }] }
    }
  }
  // The DSH 0.3.0-rc.4 loop resolves runtime-context slots at step admission.
  // Wake the driver without inserting a synthetic "continue" user prompt.
  return {
    replayMode: rerun ? 'original_user_input' : 'after_step',
    input: rerun
      ? { source: { kind: 'user' }, content: originalPrompt(history, at, { allowAgentMessage }) }
      : { source: { kind: 'runtime-context', form: 'snapshot', sections: [] }, content: [] }
  }
}

function tryRootId(subagentsSvc, stepAgent) {
  try { return subagentsSvc?.rootOf?.(stepAgent)?.id ?? null } catch { return null }
}

// A fork closes the old turn. Drive a new turn in a DSH process started in
// the restored checkout, never in the source repository.
export async function drive(ctx, { branch, maxSteps, maxTreeSteps = null, variant = null }) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('Invalid step limit')
  if (maxTreeSteps != null && (!Number.isSafeInteger(maxTreeSteps) || maxTreeSteps < 1))
    throw new Error('Invalid tree step limit')
  if (variant?.prompt && variant?.inject) throw new Error('Specify either prompt or inject, not both')
  const { id, parent, at, cwd, boundary } = branch
  const child = await ctx.sessionData.open(id, { mode: 'read' })
  if (child.inheritedEventCount !== at + 1 || child.header.cwd !== cwd ||
      !samePath(cwd, process.cwd())) throw new Error('Wrong branch or workspace')
  const source = await ctx.sessionData.open(parent, { mode: 'read' })
  const history = await source.readEvents(0, source.persistedEventCount)
  if (history[at]?.type !== boundary) throw new Error('Source checkpoint changed')
  const rerun = boundary === 'step/start'
  const { input, replayMode } = buildInput(history, at, rerun, variant, {
    allowAgentMessage: branch.sourceOrigin === 'subagent'
  })
  const started = Date.now()
  let reservedRootSteps = 0, reservedTreeSteps = 0, rootLimited = false, treeLimited = false
  const agents = ctx.get('agents')
  const subagentsSvc = ctx.get('subagents')
  const selection = ctx.get('agentDefaultModel')?.currentSelection()
  if (!agents || (!selection && !(variant?.provider && variant?.model)))
    throw new Error('Headless agent services unavailable')
  const agentOptions = {
    ...(selection || {}),
    ...(variant?.provider && { provider: variant.provider }),
    ...(variant?.model && { model: variant.model }),
    ...(variant?.reasoningEffort && { reasoningEffort: variant.reasoningEffort })
  }
  const trackedIds = new Set([id])
  let tick = 0
  const activeRunSpan = new Map()
  const activations = []
  const childMeta = new Map()
  const disposers = []

  const isTreeMember = stepAgent =>
    stepAgent.id === id || trackedIds.has(stepAgent.id) || tryRootId(subagentsSvc, stepAgent) === id

  const isAncestor = (candidateId, targetId) => {
    let cur = childMeta.get(targetId)?.parentId
    while (cur && cur !== id) {
      if (cur === candidateId) return true
      cur = childMeta.get(cur)?.parentId
    }
    return false
  }

  const handle = await agents.resume({
    resumeSessionId: id, agentOptions,
    setup(scope) {
      if (variant?.system) {
        const systemPrompt = scope.get('systemPrompt')
        if (!systemPrompt) throw new Error('System prompt service unavailable')
        systemPrompt.section({
          name: 'replay:variant-system',
          order: 10300,
          text: variant.system,
          interpolate: false
        })
      }
    }
  })
  const { agent } = handle
  try {
    await agent.whenIdle()
    if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length)
      throw new Error('Fork has pending messages. Cannot replay a single turn.')
    if (variant?.provider || variant?.model || variant?.reasoningEffort) {
      const current = agent.model.current() ?? selection
      const provider = variant.provider ?? current?.provider
      const model = variant.model ?? current?.model
      if (!provider || !model) throw new Error('Model override requires both provider and model')
      const sameRoute = current && current.provider === provider && current.model === model
      const reasoningEffort = variant.reasoningEffort ?? (sameRoute ? current?.reasoningEffort : undefined)
      agent.model.select({
        provider,
        model,
        ...(reasoningEffort !== undefined && { reasoningEffort })
      })
    }

    disposers.push(ctx.on('subagent/start', info => {
      if (!info || !trackedIds.has(info.parentSessionId)) return
      trackedIds.add(info.id)
      const startTick = ++tick
      const rootSeq = agent.session.seq
      const parentDepth = childMeta.get(info.parentSessionId)?.depth ?? 0
      let meta = childMeta.get(info.id)
      if (!meta) {
        meta = {
          id: info.id,
          parentId: info.parentSessionId,
          depth: parentDepth + 1,
          name: null,
          label: null,
          provider: info.provider ?? null,
          mode: null,
          local: Boolean(info.local),
          startTree: captureWorktreeTree(cwd),
          endTree: null,
          stopReason: null,
          concurrentWriters: false,
          firstStartTick: startTick,
          lastEndTick: null,
          rootFirstSeq: rootSeq,
          rootLastSeq: null,
          spans: [],
          parentSeq: null
        }
        childMeta.set(info.id, meta)
      } else {
        if (meta.firstStartTick == null) meta.firstStartTick = startTick
        if (meta.rootFirstSeq == null) meta.rootFirstSeq = rootSeq
      }
      const span = { startTick, endTick: Infinity, unclosed: false }
      meta.spans.push(span)
      activeRunSpan.set(info.runId, { childId: info.id, span })
      activations.push({
        runId: info.runId,
        parentId: info.parentSessionId,
        childId: info.id,
        provider: info.provider ?? null,
        local: Boolean(info.local)
      })
    }))

    disposers.push(ctx.on('subagent/end', info => {
      if (!info || !trackedIds.has(info.id)) return
      const endTick = ++tick
      const rootSeq = agent.session.seq
      const active = activeRunSpan.get(info.runId)
      if (active) {
        active.span.endTick = endTick
        activeRunSpan.delete(info.runId)
      }
      const meta = childMeta.get(info.id)
      if (meta) {
        meta.stopReason = info.stopReason ?? meta.stopReason
        meta.lastEndTick = endTick
        meta.rootLastSeq = rootSeq
        meta.endTree = captureWorktreeTree(cwd)
      }
    }))

    disposers.push(ctx.on('agent/pre-step', async ({ agent: stepAgent }, next) => {
      if (!isTreeMember(stepAgent)) return next()
      const isRoot = stepAgent.id === id
      // Reserve synchronously before awaiting next() so concurrent local subagents cannot race past the cap.
      if (isRoot && reservedRootSteps >= maxSteps) {
        rootLimited = true
        return { kind: 'reject' }
      }
      if (maxTreeSteps != null && reservedTreeSteps >= maxTreeSteps) {
        treeLimited = true
        return { kind: 'reject' }
      }
      reservedTreeSteps++
      if (isRoot) reservedRootSteps++
      let decision
      try {
        decision = await next()
      } catch (err) {
        reservedTreeSteps--
        if (isRoot) reservedRootSteps--
        throw err
      }
      if (decision.kind !== 'enter') {
        reservedTreeSteps--
        if (isRoot) reservedRootSteps--
      }
      return decision
    }, { prepend: true }))

    const rootStartTree = captureWorktreeTree(cwd)
    const first = agent.session.seq
    agent.followup({ ...input, role: 'user', id: 'msg-' + randomUUID() })
    while (true) {
      await agent.whenIdle()
      const idleSeq = agent.session.seq
      if (!await subagentsSvc?.waitForTreeWork(agent)
        && agent.status === 'idle' && agent.session.seq === idleSeq) break
    }
    await ctx.sessions.flush(agent.session)
    const events = await agent.session.readEvents(first)
    const rootSummary = summarizeEvents(events, { zeroIfEmpty: false })
    const rootEndTree = captureWorktreeTree(cwd)

    // Backfill metadata and catch any catalog-only entries not observed via live lifecycle events.
    const rootCatalog = collectCatalogChildren(events, first)
    const seenCatalog = new Set(rootCatalog.map(entry => entry.id))
    for (const entry of rootCatalog) {
      let meta = childMeta.get(entry.id)
      if (!meta) {
        meta = {
          id: entry.id,
          parentId: id,
          depth: 1,
          name: entry.name,
          label: entry.label,
          provider: null,
          mode: entry.mode,
          local: entry.mode !== 'external',
          startTree: null,
          endTree: null,
          stopReason: null,
          concurrentWriters: false,
          firstStartTick: null,
          lastEndTick: null,
          rootFirstSeq: null,
          rootLastSeq: null,
          spans: [],
          parentSeq: entry.parentSeq
        }
        childMeta.set(entry.id, meta)
      } else {
        if (!meta.name && entry.name) meta.name = entry.name
        if (!meta.label && entry.label) meta.label = entry.label
        if (!meta.mode && entry.mode) meta.mode = entry.mode
        if (meta.parentSeq == null && entry.parentSeq != null) meta.parentSeq = entry.parentSeq
      }
      trackedIds.add(entry.id)
    }

    const finalTick = ++tick
    for (const active of activeRunSpan.values()) {
      active.span.endTick = finalTick
      active.span.unclosed = true
    }
    activeRunSpan.clear()

    const canonicalCwd = realpath(cwd)
    const childRecords = []
    for (const meta of childMeta.values()) {
      let childEvents = null
      const liveChild = ctx.sessions?.get(meta.id)
      if (liveChild) {
        try { await ctx.sessions.flush(liveChild) } catch { /* ignore flush failure on closing child */ }
      }
      if (meta.local !== false) {
        try {
          const opened = await ctx.sessionData.open(meta.id, { mode: 'read' })
          const count = opened.persistedEventCount
          const start = Number.isSafeInteger(opened.inheritedEventCount) && opened.inheritedEventCount > 0
            ? opened.inheritedEventCount : 0
          if (Number.isSafeInteger(count) && count >= start) childEvents = await opened.readEvents(start, count)
        } catch {
          childEvents = null
        }
      }
      if (childEvents) {
        // Discover nested children recorded in child catalogs.
        for (const nested of collectCatalogChildren(childEvents, 0)) {
          if (seenCatalog.has(nested.id) || nested.id === id) continue
          seenCatalog.add(nested.id)
          if (!childMeta.has(nested.id)) {
            childMeta.set(nested.id, {
              id: nested.id,
              parentId: meta.id,
              depth: meta.depth + 1,
              name: nested.name,
              label: nested.label,
              provider: null,
              mode: nested.mode,
              local: nested.mode !== 'external',
              startTree: null,
              endTree: null,
              stopReason: null,
              concurrentWriters: false,
              firstStartTick: null,
              lastEndTick: null,
              rootFirstSeq: null,
              rootLastSeq: null,
              spans: [],
              parentSeq: nested.parentSeq
            })
            trackedIds.add(nested.id)
          }
        }
        const summary = summarizeEvents(childEvents, { zeroIfEmpty: true })
        const writeInfo = analyzeToolWrites(childEvents, { cwd: canonicalCwd })
        const derived = deriveChildStatus(summary, meta.stopReason)
        childRecords.push({
          ...meta,
          hasLog: true,
          status: derived.status,
          stopReason: derived.stopReason ?? meta.stopReason,
          ...writeInfo,
          summary
        })
      } else {
        childRecords.push({
          ...meta,
          hasLog: false,
          status: meta.stopReason === 'completed' ? 'completed' : (meta.stopReason ? 'incomplete' : 'unknown'),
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

    const lastRootSeq = (events.at(-1)?.seq ?? first - 1) + 1
    for (const rec of childRecords) {
      if (rec.spans.some(s => s.unclosed)) rec.endTree = null
      if (rec.rootFirstSeq != null) {
        // Rewind to the enclosing step/start so parallel sibling tool calls launched in the same step are captured.
        let winStartSeq = rec.rootFirstSeq
        for (let i = events.length - 1; i >= 0; i--) {
          const ev = events[i]
          if (ev.seq < rec.rootFirstSeq && ev.type === 'step/start') {
            winStartSeq = ev.seq
            break
          }
        }
        const hasUnclosed = rec.spans.some(s => s.unclosed)
        const winEndSeq = hasUnclosed ? lastRootSeq : (rec.rootLastSeq ?? lastRootSeq)
        const rootWindowEvents = events.filter(e => e.seq >= winStartSeq && e.seq < winEndSeq)
        rec.rootWindowWrite = analyzeToolWrites(rootWindowEvents, { cwd: canonicalCwd })
      }
    }
    computeWindowOverlaps(childRecords, { finalTick, isAncestor })

    const attributedRecords = resolveWorkspaceAttribution(childRecords).map(rec => {
      if (!rec.startTree || !rec.endTree) return rec
      if (rec.workspaceAttribution !== 'exact' && rec.workspaceAttribution !== 'path_filtered') return rec
      try {
        const diff = workspaceDiff(canonicalCwd, {
          baseRef: rec.startTree,
          tree: rec.endTree,
          maxPatchBytes: 16384,
          ...(rec.workspaceAttribution === 'path_filtered' && { paths: rec.touchedPaths })
        })
        return { ...rec, workspaceDiff: diff }
      } catch {
        return { ...rec, workspaceAttribution: 'unknown' }
      }
    })

    const finish = rootSummary.finish
    const anyLimited = rootLimited || treeLimited
    const limitScope = treeLimited ? 'tree' : rootLimited ? 'root' : null
    const status = anyLimited && finish?.kind === 'blocked'
      ? 'step_limit'
      : finish?.kind === 'completed' && rootSummary.steps > 0 ? 'completed' : 'incomplete'
    const reason = finish?.kind ?? 'unknown'
    const { subagents, tree, graph } = buildRunTreeArtifacts({
      rootId: id,
      rootSummary,
      rootStatus: status,
      rootReason: reason,
      rootStartTree,
      rootEndTree,
      activations,
      childRecords: attributedRecords
    })
    const hasVariant = variant && Object.keys(variant).length > 0
    return {
      ...branch,
      mode: 'branch',
      status,
      reason,
      ...(finish?.error && { error: finish.error.message }),
      ...(hasVariant && { variant }),
      replay: replayMode,
      maxSteps,
      ...(maxTreeSteps != null && { maxTreeSteps }),
      ...(limitScope && { limitScope }),
      steps: rootSummary.steps,
      modelCalls: rootSummary.modelCalls,
      attemptsWithoutMessage: rootSummary.attemptsWithoutMessage,
      toolCalls: rootSummary.toolCalls,
      toolErrors: rootSummary.toolErrors,
      usage: rootSummary.usage,
      durationMs: Date.now() - started,
      model: agent.model.current(),
      finalText: rootSummary.lastAssistantMessage?.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? '',
      validity: branch.sourceOrigin === 'subagent' ? 'isolated_subagent_start' : 'conditional_new_turn',
      scope: 'root_agent',
      subagents,
      tree,
      graph
    }
  } finally {
    for (const dispose of disposers) {
      try { dispose?.() } catch { /* ignore listener cleanup error */ }
    }
    await subagentsSvc?.drainDescendants?.([agent]).catch(() => {})
    await handle.dispose()
  }
}
