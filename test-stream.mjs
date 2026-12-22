// Only used by smoke.test.mjs in its disposable, offline DSH profile.
export const name = 'replay-test-stream'
export const inject = ['llm']

function flattenText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(p => p?.type === 'text').map(p => p.text).join('\n')
}

export function apply(ctx) {
  if (!process.env.DSH_HOME?.includes('dsh-replay-test-')) throw new Error('Test profile only')
  if (typeof ctx.llm?.registerAdapter === 'function') {
    const adapter = {
      providerInfo: provider => ({ id: provider, name: provider }),
      providerRetryPolicy: () => undefined,
      imageRequestPricing: () => undefined,
      imageRequestTarget: (_p, _m, img) => ({ width: img.width, height: img.height, maxImageBytes: img.bytes, imageTargetBytes: img.bytes }),
      listModels: async provider => [
        { provider, id: 'fixture', name: 'fixture', contextWindow: 128000 },
        { provider, id: 'fixture-v2', name: 'fixture-v2', contextWindow: 128000 }
      ],
      resolveModel: async (provider, model) => ({
        provider, id: model, name: model, contextWindow: 128000,
        context: { contextWindow: 128000 },
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] }
      }),
      prepareCall: async (provider, model) => ({
        model: await adapter.resolveModel(provider, model),
        stream: options => adapter.stream(options)
      }),
      async *stream() { throw new Error('Expected llm/stream hook to handle replay-offline') }
    }
    ctx.llm.registerAdapter(['replay-offline'], adapter)
  }
  ctx.on('llm/stream', async function* (req) {
    const users = req.messages.filter(m => m.role === 'user' && m.source?.kind === 'user')
    const allUserText = users.map(u => flattenText(u.content)).join('\n')
    const lastUserText = users.length ? flattenText(users.at(-1).content) : ''
    const allSystemText = req.messages
      .filter(m => m.role === 'system' || m.role === 'developer')
      .map(m => flattenText(m.content))
      .join('\n')
    const tools = req.messages.filter(m => m.role === 'tool' || m.role === 'tool-result')
    const lastTool = tools.at(-1)

    const allMessagesText = req.messages.map(m => flattenText(m.content)).join('\n')
    const wantsPrivate = lastUserText.includes('Check private file')
    const wantsWrite = allUserText.includes('WRITE_VARIANT_NOTE')
    const wantsSubagent = allUserText.includes('DELEGATE_SUBAGENT')
    const isSubagentWorker = req.messages.some(m => m.role === 'user' && flattenText(m.content).includes('SUBAGENT_WORKER_TASK'))
    const hasWritten = tools.some(t => JSON.stringify(t.content).includes('variant-note.txt'))
    const hasDelegated = tools.some(t => JSON.stringify(t.content).includes('started subagent'))
    const hasSubagentResult = allMessagesText.includes('worker-verified-result')

    if (isSubagentWorker) {
      if (!lastTool) {
        const args = JSON.stringify({ file_path: 'example.txt' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'sub-read', name: 'read', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'sub-read', name: 'read', arguments: args } }
        yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, reasoningTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      let text = 'worker-verified-result'
      if (allSystemText.includes('PREFIX_TAG:')) text = '[TAG] ' + text
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 4, cacheReadTokens: 1, cacheWriteTokens: 0, reasoningTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    if (wantsSubagent && !hasDelegated) {
      const args = JSON.stringify({
        description: 'Verify example file',
        name: 'worker',
        prompt: 'SUBAGENT_WORKER_TASK: read example.txt and return verification token.'
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: 'call-subagent', name: 'subagent', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-subagent', name: 'subagent', arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    if (wantsSubagent && hasDelegated && !hasSubagentResult) {
      const text = 'delegated and waiting'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 2, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    if (wantsSubagent && hasSubagentResult) {
      const text = 'synthesized: worker-verified-result'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 6, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    if (!lastTool && !wantsPrivate && !wantsWrite) {
      if (users.length !== 1 || !allUserText.includes('Check the first version'))
        throw new Error('Unexpected user input count: ' + users.length)
      const args = JSON.stringify({ file_path: 'example.txt' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: 'test-read', name: 'read', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'test-read', name: 'read', arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    if (wantsPrivate && !lastTool) {
      const args = JSON.stringify({ file_path: 'private.tmp' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: 'test-read-private', name: 'read', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'test-read-private', name: 'read', arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    if (wantsWrite && !hasWritten) {
      const args = JSON.stringify({ file_path: 'variant-note.txt', content: 'written by variant\n' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: 'test-write-note', name: 'write', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'test-write-note', name: 'write', arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    const toolBlob = JSON.stringify(lastTool?.content ?? '')
    let text = wantsPrivate
      ? (toolBlob.includes('untracked') ? 'observed untracked' : 'missing untracked')
      : wantsWrite && hasWritten
        ? 'wrote variant note'
        : (toolBlob.includes('first') ? 'observed first' : 'observed staged')

    if (allUserText.includes('UPPERCASE')) text = text.toUpperCase()
    if (allSystemText.includes('PREFIX_TAG:')) text = '[TAG] ' + text
    if (req.model && req.model !== 'fixture') text += ` (model:${req.model})`
    if (req.reasoningEffort) text += ` (effort:${req.reasoningEffort})`
    if (process.env.DSH_REPLAY_PATCH_MARKER) text += ` (patch:${process.env.DSH_REPLAY_PATCH_MARKER})`

    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, { prepend: true })
}
