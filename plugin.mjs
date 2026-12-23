import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { capture, defaultOut, defaultStore, hasSnapshot, NOT_RESTORED, restore, samePath } from './snapshots.mjs'
import { select, plan } from './selection.mjs'
import { drive } from './runner.mjs'
import { collectOfflineTree, summarizeEvents } from './tree.mjs'

export const name = 'dsh-rsi-replay'
export const inject = ['sessions', 'sessionData', 'sessionPersistence']

// Keep only visible text. Never forward raw model streams, reasoning or tool arguments.
export function project(e, showText = false) {
  const { type, seq, data } = e
  const row = { seq, type, turn: data.turn, step: data.step }
  if (type === 'tool/call') row.tool = data.name
  if (type === 'tool/result') row.failed = Boolean(data.message?.isError)
  if (type === 'turn/end') row.reason = data.reason?.kind
  if (showText && ['user/message', 'assistant/message', 'tool/result'].includes(type)) {
    const content = (data.message ?? data).content
    row.text = typeof content === 'string' ? content : (content ?? [])
      .filter(part => part.type === 'text').map(part => part.text).join('\n')
  }
  return row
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
  const data = await ctx.sessionData.open(cfg.id, { mode: 'read' })
  const count = data.persistedEventCount
  if (!Number.isSafeInteger(count)) throw new Error('Stored event count unavailable')
  const events = await data.readEvents(0, count)
  if (cfg.action === 'inspect' || cfg.action === 'replay') {
    const replay = cfg.action === 'replay'
    if (!replay && cfg.at >= count) throw new Error('Invalid or unpersisted event sequence')
    const range = replay ? select(events, cfg) : events.slice(0, (cfg.at ?? count - 1) + 1)
    const unit = cfg.turn == null ? 'event' : 'turn'
    const returned = unit === 'event' ? range.length : range.filter(e => e.type === 'turn/end').length
    const store = resolveSessionStore(cfg, data.header, true)
    let treeData = null
    if (!replay) {
      const inherited = Number.isSafeInteger(data.inheritedEventCount) && data.inheritedEventCount > 0
        ? data.inheritedEventCount : 0
      const own = range.slice(inherited)
      if (cfg.tree || own.some(e => e.type === 'subagent/catalog')) {
        treeData = await collectOfflineTree(ctx.sessionData, cfg.id, range, { fromSeq: inherited, cwd: data.header?.cwd ?? null })
      }
    }
    return {
      id: cfg.id, count, at: range.at(-1)?.seq ?? null,
      ...(store && { store }),
      ...(replay && { mode: 'history', modelCalls: 0, from: range[0].seq, unit, returned,
        requested: cfg.count, partial: returned !== cfg.count, eventsRead: range.length }),
      events: range.map(e => {
        const row = project(e, cfg.text)
        if (store && ['step/start', 'step/end'].includes(e.type))
          row.hasSnapshot = hasSnapshot(store, data.header, e.seq)
        return row
      }),
      ...(treeData && { subagents: treeData.subagents, graph: treeData.graph })
    }
  }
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
