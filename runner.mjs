import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { originalPrompt } from './selection.mjs'

function buildInput(history, at, rerun, variant) {
  if (variant?.prompt) {
    return {
      replayMode: 'replaced_prompt',
      input: { source: { kind: 'user' }, content: [{ type: 'text', text: variant.prompt }] }
    }
  }
  if (variant?.inject) {
    if (rerun) {
      const baseText = originalPrompt(history, at).map(part => part.text).join('\n')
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
      ? { source: { kind: 'user' }, content: originalPrompt(history, at) }
      : { source: { kind: 'runtime-context', form: 'snapshot', sections: [] }, content: [] }
  }
}

// A fork closes the old turn. Drive a new turn in a DSH process started in
// the restored checkout, never in the source repository.
export async function drive(ctx, { branch, maxSteps, variant = null }) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('Invalid step limit')
  if (variant?.prompt && variant?.inject) throw new Error('Specify either prompt or inject, not both')
  const { id, parent, at, cwd, boundary } = branch
  const child = await ctx.sessionData.open(id, { mode: 'read' })
  if (child.inheritedEventCount !== at + 1 || child.header.cwd !== cwd ||
      realpathSync(cwd) !== realpathSync(process.cwd())) throw new Error('Wrong branch or workspace')
  const source = await ctx.sessionData.open(parent, { mode: 'read' })
  const history = await source.readEvents(0, source.persistedEventCount)
  if (history[at]?.type !== boundary) throw new Error('Source checkpoint changed')
  const rerun = boundary === 'step/start'
  const { input, replayMode } = buildInput(history, at, rerun, variant)
  const started = Date.now()
  let steps = 0, limited = false
  const agents = ctx.get('agents')
  const selection = ctx.get('agentDefaultModel')?.currentSelection()
  if (!agents || (!selection && !(variant?.provider && variant?.model)))
    throw new Error('Headless agent services unavailable')
  const agentOptions = {
    ...(selection || {}),
    ...(variant?.provider && { provider: variant.provider }),
    ...(variant?.model && { model: variant.model }),
    ...(variant?.reasoningEffort && { reasoningEffort: variant.reasoningEffort })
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
    const hasVariant = variant && Object.keys(variant).length > 0
    return { ...branch, mode: 'branch', status, reason: finish?.kind ?? 'unknown',
      ...(finish?.error && { error: finish.error.message }),
      ...(hasVariant && { variant }),
      replay: replayMode,
      maxSteps, steps: used, modelCalls: messages.length + retries, attemptsWithoutMessage: retries,
      toolCalls: counts('tool/call'), toolErrors: events.filter(e => e.type === 'tool/result' && e.data.message.isError).length,
      usage, durationMs: Date.now() - started, model: agent.model.current(),
      finalText: messages.at(-1)?.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? '',
      validity: 'conditional_new_turn', scope: 'root_agent' }
  } finally {
    await handle.dispose()
  }
}
