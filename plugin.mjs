import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { capture, defaultOut, defaultStore, hasSnapshot, NOT_RESTORED, restore, samePath } from './snapshots.mjs'
import { select, plan } from './selection.mjs'
import { drive } from './runner.mjs'
import { collectCatalogChildren, collectOfflineTree, summarizeEvents } from './tree.mjs'
import {
  buildToolCallIndex,
  collectEnvSecrets,
  DEFAULT_MAX_PAYLOAD_BYTES,
  filterTraceEvents,
  projectDiagnosticEvent
} from './diagnostics.mjs'

export const name = 'dsh-rsi-replay'
export const inject = ['sessions', 'sessionData', 'sessionPersistence']

// Default summary mode keeps only visible text and never forwards raw model streams,
// reasoning, or tool arguments. Higher detail levels redact secrets and still exclude hidden reasoning.
export function project(e, showTextOrOpts = false) {
  if (showTextOrOpts && typeof showTextOrOpts === 'object') {
    return projectDiagnosticEvent(e, showTextOrOpts)
  }
  return projectDiagnosticEvent(e, { detail: 'summary', showText: Boolean(showTextOrOpts) })
}

async function verifyDescendantSubagent(sessionData, rootId, rootEvents, fromSeq, targetId) {
  const visited = new Set([rootId])
  const queue = [{ events: fromSeq > 0 ? rootEvents.filter(e => e.seq >= fromSeq) : rootEvents }]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const entry of collectCatalogChildren(current.events, 0)) {
      if (entry.id === targetId) return entry
      if (visited.has(entry.id)) continue
      visited.add(entry.id)
      if (entry.mode === 'external') continue
      try {
        const child = await sessionData.open(entry.id, { mode: 'read' })
        const count = child.persistedEventCount
        const start = Number.isSafeInteger(child.inheritedEventCount) && child.inheritedEventCount > 0
          ? child.inheritedEventCount : 0
        if (Number.isSafeInteger(count) && count >= start) {
          queue.push({ events: await child.readEvents(start, count) })
        }
      } catch {
        // Unreadable intermediate log fails closed if target is only reachable below it.
      }
    }
  }
  return null
}

function resolveSessionStore(cfg, header, requireExplicitOrExisting = false) {
  if (cfg.store) return cfg.store
  if (!header.cwd) return null
  const candidate = defaultStore(header.cwd)
  return !requireExplicitOrExisting || existsSync(candidate) ? candidate : null
}

async function query(ctx, cfg) {
  await ctx.get('loader')?.await()
  if (cfg.action === 'drive') return drive(ctx, cfg)
  const rootData = await ctx.sessionData.open(cfg.id, { mode: 'read' })
  const rootCount = rootData.persistedEventCount
  if (!Number.isSafeInteger(rootCount)) throw new Error('Stored event count unavailable')
  const rootEvents = await rootData.readEvents(0, rootCount)
  if (cfg.action === 'inspect' || cfg.action === 'replay') {
    const replay = cfg.action === 'replay'
    let activeId = cfg.id
    let data = rootData
    let count = rootCount
    let events = rootEvents
    let subagentFloor = 0

    if (cfg.subagentId) {
      const rootInherited = Number.isSafeInteger(rootData.inheritedEventCount) && rootData.inheritedEventCount > 0
        ? rootData.inheritedEventCount : 0
      const matched = await verifyDescendantSubagent(ctx.sessionData, cfg.id, rootEvents, rootInherited, cfg.subagentId)
      if (!matched) {
        throw new Error(`Subagent ${cfg.subagentId} is not a recorded descendant of session ${cfg.id}`)
      }
      if (matched.mode === 'external') {
        throw new Error(`Subagent ${cfg.subagentId} is external and has no local session log`)
      }
      activeId = cfg.subagentId
      data = await ctx.sessionData.open(activeId, { mode: 'read' })
      count = data.persistedEventCount
      if (!Number.isSafeInteger(count)) throw new Error('Stored subagent event count unavailable')
      events = await data.readEvents(0, count)
      subagentFloor = Number.isSafeInteger(data.inheritedEventCount) && data.inheritedEventCount > 0
        ? data.inheritedEventCount : 0
    }

    if (!replay && cfg.at >= count) throw new Error('Invalid or unpersisted event sequence')
    const rawRange = replay
      ? select(events, cfg)
      : events.slice(cfg.at == null ? subagentFloor : 0, (cfg.at ?? count - 1) + 1)
    const unit = cfg.turn == null ? 'event' : 'turn'
    const returned = unit === 'event' ? rawRange.length : rawRange.filter(e => e.type === 'turn/end').length
    const store = resolveSessionStore(cfg, rootData.header, true)
    let treeData = null
    if (!replay) {
      const inherited = Number.isSafeInteger(data.inheritedEventCount) && data.inheritedEventCount > 0
        ? data.inheritedEventCount : 0
      const own = rawRange.slice(cfg.at == null && cfg.subagentId ? 0 : inherited)
      if (cfg.tree || own.some(e => e.type === 'subagent/catalog')) {
        treeData = await collectOfflineTree(ctx.sessionData, activeId, events.slice(0, (cfg.at ?? count - 1) + 1), {
          fromSeq: inherited,
          cwd: data.header?.cwd ?? rootData.header?.cwd ?? null
        })
      }
    }

    const detail = cfg.detail ?? 'summary'
    const hasFilter = Boolean(cfg.stepRange || (Array.isArray(cfg.tools) && cfg.tools.length > 0) || cfg.failedOnly)
    const filteredRange = hasFilter
      ? filterTraceEvents(rawRange, {
          stepRange: cfg.stepRange ?? null,
          tools: cfg.tools ?? null,
          failedOnly: Boolean(cfg.failedOnly),
          allEvents: events
        })
      : rawRange
    const needToolIndex = detail !== 'summary'
    const toolCallIndex = needToolIndex ? buildToolCallIndex(events) : null
    const envSecrets = detail !== 'summary' ? collectEnvSecrets() : null
    const maxPayloadBytes = cfg.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES
    const blobDir = cfg.blobDir ?? null

    return {
      id: activeId,
      ...(cfg.subagentId && { rootId: cfg.id, subagentId: cfg.subagentId }),
      ...(cfg.detail !== undefined && { detail }),
      count,
      at: rawRange.at(-1)?.seq ?? null,
      ...(store && { store }),
      ...(replay && {
        mode: 'history',
        modelCalls: 0,
        from: rawRange[0].seq,
        unit,
        returned,
        requested: cfg.count,
        partial: returned !== cfg.count,
        eventsRead: rawRange.length
      }),
      ...(hasFilter && {
        filtered: true,
        scannedEvents: rawRange.length,
        matchedEvents: filteredRange.length
      }),
      events: filteredRange.map(e => {
        const row = projectDiagnosticEvent(e, {
          detail,
          showText: Boolean(cfg.text),
          maxPayloadBytes,
          blobDir,
          envSecrets,
          toolCallIndex
        })
        if (store && ['step/start', 'step/end'].includes(e.type))
          row.hasSnapshot = hasSnapshot(store, data.header, e.seq)
        return row
      }),
      ...(treeData && { subagents: treeData.subagents, graph: treeData.graph })
    }
  }
  const data = rootData
  const events = rootEvents
  const store = resolveSessionStore(cfg, data.header, false)
  const out = cfg.out || defaultOut(cfg.id)
  if (!out || !store) throw new Error('Missing workspace paths')
  const isSubagent = data.header.origin === 'subagent' || (data.header.delegationDepth ?? 0) > 0
  if (cfg.action === 'run' && data.header.agentPreset)
    throw new Error('Only sessions without an agentPreset can run')
  const point = plan(events, { ...cfg, allowAgentMessage: isSubagent, turnStartOnly: isSubagent })
  const { at } = point
  const snapshot = restore(store, data.header, events[at], out)
  const id = 'session-' + randomUUID()
  const child = await data.fork(id, { at, meta: { cwd: out } })
  try {
    await child.flush()
  } finally { await child.close() }
  const check = await ctx.sessionData.open(id, { mode: 'read' })
  if (check.inheritedEventCount !== at + 1 || check.header.cwd !== out) throw new Error('Child session mismatch')
  return {
    id, parent: cfg.id, ...point, cwd: out, store, inherited: check.inheritedEventCount,
    snapshot, notRestored: NOT_RESTORED, modelCalls: 0, status: 'forked',
    ...(isSubagent && {
      sourceOrigin: 'subagent',
      ...(data.header.parentSession && { sourceParent: data.header.parentSession }),
      sourceDepth: data.header.delegationDepth ?? 1
    })
  }
}

export function apply(ctx, cfg) {
  if (cfg.action === 'installed') {
    const store = process.env.DSH_REPLAY_STORE
    if (!store || process.env.DSH_REPLAY_COMMAND === '1') return
    if (!isAbsolute(store)) throw new Error('Use an absolute DSH_REPLAY_STORE path')
    cfg = { action: 'recorder', root: process.cwd(), store }
  }
  if (cfg.action === 'recorder') {
    const override = cfg.modelOverride
    if (override && (override.provider || override.model || override.reasoningEffort)) {
      const wrapDefaultModel = svc => {
        if (!svc || typeof svc.currentSelection !== 'function' || svc.__dshReplayModelOverrideApplied) return
        const orig = svc.currentSelection.bind(svc)
        Object.defineProperty(svc, 'currentSelection', {
          value: () => {
            const base = orig() || {}
            const { reasoningEffort: baseEffort, ...rest } = base
            const provider = override.provider ?? base.provider
            const model = override.model ?? base.model
            const sameRoute = base.provider === provider && base.model === model
            const reasoningEffort = override.reasoningEffort ?? (sameRoute ? baseEffort : undefined)
            return {
              ...rest,
              ...(provider !== undefined && { provider }),
              ...(model !== undefined && { model }),
              ...(reasoningEffort !== undefined && { reasoningEffort })
            }
          },
          configurable: true,
          writable: true
        })
        Object.defineProperty(svc, '__dshReplayModelOverrideApplied', {
          value: true,
          configurable: true
        })
      }
      const existing = ctx.get?.('agentDefaultModel')
      if (existing) wrapDefaultModel(existing)
      else ctx.inject?.(['agentDefaultModel'], child => wrapDefaultModel(child.get?.('agentDefaultModel') ?? child.agentDefaultModel))
    }
    const recordedEventsBySession = new Map()
    const recordedModelBySession = new Map()
    const SUMMARY_EVENTS = new Set(['assistant/message', 'assistant/attempt', 'step/end', 'turn/end'])
    ctx.on('session/event', (session, event) => {
      if (!session.header.cwd || !samePath(session.header.cwd, cfg.root)) return
      const isSubagent = session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0
      if (!isSubagent) {
        let list = recordedEventsBySession.get(session.id)
        if (!list) {
          list = []
          recordedEventsBySession.set(session.id, list)
        }
        list.push(event)

        const evModel = event?.type === 'model/select'
          ? (event.data?.selection ?? event.data ?? null)
          : (event?.data?.model || event?.data?.provider ? event.data : null)
        if (evModel && (evModel.model || evModel.provider)) {
          recordedModelBySession.set(session.id, {
            ...(evModel.provider && { provider: evModel.provider }),
            ...(evModel.model && { model: evModel.model }),
            ...(evModel.reasoningEffort !== undefined && { reasoningEffort: evModel.reasoningEffort })
          })
        }

        if (SUMMARY_EVENTS.has(event.type)) {
          const summary = summarizeEvents(list, { zeroIfEmpty: false })
          let observedModel = recordedModelBySession.get(session.id) ?? null
          if (!observedModel) {
            try {
              const sel = ctx.get?.('agentDefaultModel')?.currentSelection?.()
              if (sel && (sel.model || sel.provider)) {
                observedModel = {
                  ...(sel.provider && { provider: sel.provider }),
                  ...(sel.model && { model: sel.model }),
                  ...(sel.reasoningEffort !== undefined && { reasoningEffort: sel.reasoningEffort })
                }
              }
            } catch {
              observedModel = null
            }
          }
          console.error(JSON.stringify({
            replay: 'record_summary',
            id: session.id,
            steps: summary.steps,
            modelCalls: summary.modelCalls,
            attemptsWithoutMessage: summary.attemptsWithoutMessage,
            toolCalls: summary.toolCalls,
            toolErrors: summary.toolErrors,
            usage: summary.usage,
            model: observedModel
          }))
        }
      }
      const isTurnStart = event.type === 'step/start' && event.data.step === 1
      if (isSubagent ? !isTurnStart : !(event.type === 'step/end' || isTurnStart)) return
      try {
        const point = capture(cfg.store, session.header, event)
        if (isSubagent) {
          console.error(JSON.stringify({
            replay: 'subagent_captured',
            id: session.id,
            parentSession: session.header.parentSession ?? null,
            depth: session.header.delegationDepth ?? 1,
            ...point
          }))
        } else {
          console.error(JSON.stringify({ replay: 'captured', id: session.id, ...point }))
        }
      } catch (err) {
        console.error(JSON.stringify({
          replay: isSubagent ? 'subagent_missing' : 'missing',
          ...(isSubagent && { id: session.id }),
          seq: event.seq,
          error: err.message
        }))
      }
    })
    return
  }
  const exit = ctx.get('appExit')
  if (!exit || !['fork', 'inspect', 'replay', 'run', 'drive'].includes(cfg.action)) throw new Error('Use the one-shot headless profile')
  void query(ctx, cfg).then(result => {
    console.log(JSON.stringify({ schemaVersion: 1, producer: 'dsh-agent-rsi/replay', action: cfg.action === 'drive' ? 'run' : cfg.action, ...result }))
    exit(0)
  }, err => {
    console.error(JSON.stringify({ error: err.message }))
    exit(1)
  })
}
