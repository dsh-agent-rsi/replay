import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { originalPrompt } from './selection.mjs'

// A fork closes the old turn. Drive a new turn in a DSH process started in
// the restored checkout, never in the source repository.
export async function drive(ctx, { branch, maxSteps }) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('Invalid step limit')
  const { id, parent, at, cwd, boundary } = branch
  const child = await ctx.sessionData.open(id, { mode: 'read' })
  if (child.inheritedEventCount !== at + 1 || child.header.cwd !== cwd ||
      realpathSync(cwd) !== realpathSync(process.cwd())) throw new Error('Wrong branch or workspace')
  const source = await ctx.sessionData.open(parent, { mode: 'read' })
  const history = await source.readEvents(0, source.persistedEventCount)
  if (history[at]?.type !== boundary) throw new Error('Source checkpoint changed')
  const rerun = boundary === 'step/start'
  // The DSH 0.3.0-rc.4 loop resolves runtime-context slots at step admission.
  // Wake the driver without inserting a synthetic "continue" user prompt.
  const input = rerun
    ? { source: { kind: 'user' }, content: originalPrompt(history, at) }
    : { source: { kind: 'runtime-context', form: 'snapshot', sections: [] }, content: [] }
  const started = Date.now()
  let steps = 0, limited = false
  const agents = ctx.get('agents')
  const selection = ctx.get('agentDefaultModel')?.currentSelection()
  if (!agents || !selection) throw new Error('Headless agent services unavailable')
  const handle = await agents.resume({
    resumeSessionId: id, agentOptions: { ...selection },
    setup(scope) {
      scope.on('agent/pre-step', async ({ agent }, next) => {
        if (agent.id !== id) return next()
        if (steps >= maxSteps) {
          limited = true
          return { kind: 'reject' }
        }
        const decision = await next()
        if (decision.kind === 'enter') steps++
        return decision
      }, { prepend: true })
    }
  })
  const { agent } = handle
  try {
    await agent.whenIdle()
    if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length)
      throw new Error('Fork has pending messages. Cannot replay a single turn.')
    const first = agent.session.seq
    agent.followup({ ...input, role: 'user', id: 'msg-' + randomUUID() })
    await agent.whenIdle()
    await ctx.sessions.flush(agent.session)
    const events = await agent.session.readEvents(first)
    const messages = events.filter(e => e.type === 'assistant/message')
    const retries = events.filter(e => e.type === 'assistant/attempt').length
    const finish = events.findLast(e => e.type === 'turn/end')?.data.reason
    const counts = type => events.filter(e => e.type === type).length
    const usage = {}
    for (const field of ['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','reasoningTokens']) {
      const values = messages.map(e => e.data.usage?.[field])
      usage[field] = !retries && values.length && values.every(Number.isFinite)
        ? values.reduce((x, y) => x + y, 0) : null
    }
    const used = counts('step/start')
    const status = limited && finish?.kind === 'blocked' ? 'step_limit'
      : finish?.kind === 'completed' && used > 0 ? 'completed' : 'incomplete'
    return { ...branch, mode: 'branch', status, reason: finish?.kind ?? 'unknown',
      ...(finish?.error && { error: finish.error.message }),
      replay: rerun ? 'original_user_input' : 'after_step',
      maxSteps, steps: used, modelCalls: messages.length + retries, attemptsWithoutMessage: retries,
      toolCalls: counts('tool/call'), toolErrors: events.filter(e => e.type === 'tool/result' && e.data.message.isError).length,
      usage, durationMs: Date.now() - started, model: agent.model.current(),
      finalText: messages.at(-1)?.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? '',
      validity: 'conditional_new_turn', scope: 'root_agent' }
  } finally {
    await handle.dispose()
  }
}
