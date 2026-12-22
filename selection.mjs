// Never substitute the nearest checkpoint for an explicit event.
export function select(events, cfg) {
  const byTurn = cfg.turn != null
  if (byTurn === (cfg.at != null)) throw new Error('Specify exactly one of -Turn and -At')
  const n = cfg.count ?? 1
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid count')
  if (!byTurn) {
    if (!Number.isSafeInteger(cfg.at) || cfg.at < 0 || cfg.at >= events.length)
      throw new Error('Invalid or unpersisted event sequence')
    return events.slice(cfg.at, cfg.at + n)
  }
  const start = events.findIndex(e => e.type === 'turn/start' && e.data.turn === cfg.turn)
  if (start < 0) throw new Error('Turn not found')
  let turns = 0
  for (let i = start; i < events.length; i++) {
    if (events[i].type === 'turn/end' && ++turns === n) return events.slice(start, i + 1)
  }
  const last = events.findLastIndex(e => e.type === 'turn/start' || e.type === 'turn/end')
  return events.slice(start, events[last].type === 'turn/end' ? last + 1 : events.length)
}

export function plan(events, cfg) {
  const selected = select(events, { ...cfg, count: 1 })
  const point = cfg.turn == null ? selected[0] : selected.find(e => e.type === 'step/start')
  if (!point || !['step/end', 'step/start'].includes(point.type))
    throw new Error('Workspace restore requires step/end or step/start')
  const { turn, step } = point.data
  if (cfg.action === 'run' && cfg.turnStartOnly && (point.type !== 'step/start' || step !== 1))
    throw new Error('Subagent replay supports turn-start (step/start, step 1) boundaries only')
  if (cfg.action === 'run' && point.type === 'step/start') {
    if (step !== 1) throw new Error('For later steps use the preceding step/end')
    if (!cfg.prompt) originalPrompt(events, point.seq, { allowAgentMessage: Boolean(cfg.allowAgentMessage) })
  }
  return { at: point.seq, turn, step, boundary: point.type }
}

// Only re-admit the original user input (or initial agent-message delegation for isolated subagent replay).
// Runtime context is refreshed by DSH.
export function originalPrompt(events, at, { allowAgentMessage = false } = {}) {
  const inputs = []
  for (const event of events.slice(at + 1)) {
    if (['step/end', 'step/start', 'turn/end', 'assistant/message', 'tool/call'].includes(event.type)) break
    const kind = event.data.source?.kind
    if (event.type === 'user/message' && (kind === 'user' || (allowAgentMessage && kind === 'agent-message'))) {
      inputs.push(event.data)
    }
  }
  if (inputs.length !== 1 || !inputs[0].content?.length || inputs[0].content.some(c => c.type !== 'text'))
    throw new Error('Expected exactly one text-only user message at turn start')
  return inputs[0].content
}
