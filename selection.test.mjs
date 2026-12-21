import { test } from 'node:test'
import assert from 'node:assert/strict'
import { plan, select } from './selection.mjs'
import { project } from './plugin.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('invalid CLI requests produce one versioned JSON error and a nonzero exit', () => {
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  for (const input of ['bad input', '{"action":"run"}', '{"action":"replay","id":"x","event":-1}',
    '{"action":"replay","id":"x","event":1,"turn":1}', '{"action":"inspect","id":"x","text":"yes"}']) {
    const result = spawnSync(process.execPath, [cli, '--json'], { input, encoding: 'utf8' })
    assert.equal(result.status, 1)
    const body = JSON.parse(result.stdout)
    assert.equal(body.schemaVersion, 1)
    assert.equal(typeof body.error.message, 'string')
  }
})

const log = [1, 2, 3].flatMap(turn => [
  { type: 'turn/start', data: { turn } },
  { type: 'step/start', data: { turn, step: 1 } },
  { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
  { type: 'step/end', data: { turn, step: 1 } },
  { type: 'turn/end', data: { turn } },
  { type: 'annotation', data: {} }
]).map((e, seq) => ({ ...e, seq }))

test('turn range starts at the requested turn and stops at turn/end', () => {
  assert.deepEqual(select(log, { turn: 2, count: 2 }), log.slice(6, 17))
  assert.deepEqual(select(log, { turn: 3, count: 5 }), log.slice(12, 17))
  assert.deepEqual(select(log.slice(0, 15), { turn: 3 }), log.slice(12, 15))
  assert.equal(plan(log, { action: 'run', turn: 2 }).at, 7)
})
test('event sequence is zero-based, inclusive and never silently rounded', () => {
  assert.deepEqual(select(log, { at: 0 }), [log[0]])
  assert.deepEqual(select(log, { at: 16, count: 3 }), log.slice(16))
  assert.throws(() => plan(log, { at: 2 }), /boundary|step\/end/)
  for (const cfg of [{}, { turn: 4 }, { at: 1, turn: 1 }, { at: -1 }, { at: 18 }, { at: 1, count: 0 }])
    assert.throws(() => select(log, cfg))
})
test('no reasoning, raw arguments or hidden content in the projection', () => {
  const message = { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'visible' }] }
  const event = { type: 'assistant/message', data: { message } }
  assert.equal(project(event).text, undefined)
  assert.equal(project(event, true).text, 'visible')
  assert.equal(project({ type: 'tool/call', data: { arguments: 'private' } }, true).arguments, undefined)
})

test('CLI parser supports positional record prompt, flags, and rejects conflicts', async () => {
  const { parseArgs, validateInput } = await import('./cli.mjs')
  const pos = validateInput(parseArgs(['record', 'Check README', '--account', '--approval-policy', 'never']))
  assert.equal(pos.action, 'record')
  assert.equal(pos.options.prompt, 'Check README')
  assert.equal(pos.options.account, true)
  assert.equal(pos.options.approvalPolicy, 'never')

  const multiline = validateInput(parseArgs(['record', '--prompt', '- item 1\n- item 2']))
  assert.equal(multiline.options.prompt, '- item 1\n- item 2')

  const minimalRun = validateInput(parseArgs(['run', '--id', 'session-1', '--turn', '1']))
  assert.equal(minimalRun.options.id, 'session-1')
  assert.equal(minimalRun.options.turn, 1)
  assert.equal(minimalRun.options.store, undefined)
  assert.equal(minimalRun.options.out, undefined)

  const dashed = validateInput(parseArgs(['record', '--', '- start with dash']))
  assert.equal(dashed.options.prompt, '- start with dash')

  assert.throws(() => parseArgs(['record', 'a', '--prompt', 'b']), /not both/)
  assert.throws(() => parseArgs(['record', 'a', 'b']), /single argument/)
  assert.throws(() => parseArgs(['inspect', '--', 'stray']), /Unexpected positional/)
  assert.throws(() => parseArgs(['inspect', '--id']), /Missing value/)
  assert.throws(() => validateInput({ action: 'record', prompt: 'hi', approvalPolicy: 'always' }), /approvalPolicy/)
  assert.throws(() => validateInput({ action: 'record', prompt: '   ' }), /prompt/)
})

test('defaultStore is deterministic per repo and isolated under DSH_HOME', async () => {
  const { defaultStore } = await import('./snapshots.mjs')
  const prev = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '/tmp/fake-dsh-home'
    const a = defaultStore('/tmp/repo-a')
    const b = defaultStore('/tmp/repo-b')
    assert.notEqual(a, b)
    assert.equal(a, defaultStore('/tmp/repo-a'))
    assert.ok(a.startsWith('/tmp/fake-dsh-home/replay-stores/'))
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

