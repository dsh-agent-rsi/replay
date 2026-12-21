// Only used by smoke.test.mjs in its disposable, offline DSH profile.
export const name = 'replay-test-stream'
export const inject = ['llm']
export function apply(ctx) {
  if (!process.env.DSH_HOME?.includes('dsh-replay-test-')) throw new Error('Test profile only')
  ctx.on('llm/stream', async function* (req) {
    const users = req.messages.filter(m => m.role === 'user' && m.source?.kind === 'user')
    if (users.length !== 1 || users[0].content[0].text !== 'Check the first version')
      throw new Error('Unexpected user input count: ' + users.length)
    const tool = req.messages.findLast(m => m.role === 'tool' || m.role === 'tool-result')
    if (!tool) {
      const args = JSON.stringify({ file_path: 'example.txt' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: 'test-read', name: 'read', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'test-read', name: 'read', arguments: args } }
    } else {
      const text = JSON.stringify(tool.content).includes('first') ? 'observed first' : 'observed staged'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } }
    yield { type: 'finish', reason: { kind: tool ? 'stop' : 'tool-calls' } }
  }, { prepend: true })
}
