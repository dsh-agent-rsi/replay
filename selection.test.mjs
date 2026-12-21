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
  const { join, resolve, sep } = await import('node:path')
  const { defaultStore } = await import('./snapshots.mjs')
  const prev = process.env.DSH_HOME
  try {
    const fakeHome = resolve('/tmp/fake-dsh-home')
    process.env.DSH_HOME = fakeHome
    const a = defaultStore('/tmp/repo-a')
    const b = defaultStore('/tmp/repo-b')
    assert.notEqual(a, b)
    assert.equal(a, defaultStore('/tmp/repo-a'))
    assert.ok(a.startsWith(join(fakeHome, 'replay-stores') + sep))
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

test('run and compare validate variant injection flags and multi-arm specs', async () => {
  const { parseArgs, validateInput } = await import('./cli.mjs')

  const runVar = validateInput(parseArgs([
    'run', '--id', 's-1', '--event', '3',
    '--inject', 'Check edge cases',
    '--system', 'Be concise',
    '--provider', 'deepseek',
    '--model', 'deepseek-reasoner',
    '--reasoning-effort', 'high'
  ]))
  assert.deepEqual(runVar.options.variant, {
    inject: 'Check edge cases',
    system: 'Be concise',
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high'
  })

  const cmp2 = validateInput(parseArgs([
    'compare', '--id', 's-1', '--turn', '1', '--name', 'concise', '--system', 'Keep short'
  ]))
  assert.equal(cmp2.options.variants.length, 2)
  assert.equal(cmp2.options.variants[0].name, 'baseline')
  assert.equal(cmp2.options.variants[0].variant, null)
  assert.equal(cmp2.options.variants[1].name, 'concise')
  assert.deepEqual(cmp2.options.variants[1].variant, { system: 'Keep short' })

  const cmpMulti = validateInput({
    action: 'compare',
    id: 's-1',
    event: 3,
    variants: [
      { name: 'base' },
      { name: 'hint-a', inject: 'try A' },
      { name: 'hint-b', prompt: 'try B', maxSteps: 2 }
    ]
  })
  assert.equal(cmpMulti.options.variants.length, 3)
  assert.equal(cmpMulti.options.variants[2].maxSteps, 2)

  // Conflicts and invalid specs
  assert.throws(() => validateInput({ action: 'run', id: 's-1', turn: 1, prompt: 'a', inject: 'b' }), /not both/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1 }), /at least one variant/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, name: 'baseline', inject: 'x' }), /cannot be baseline/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: 'a' }] }), /2 to 10/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: 'dup' }, { name: 'dup' }] }), /Duplicate variant/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: '../bad' }, { name: 'ok' }] }), /Variant name/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: '..' }, { name: 'ok' }] }), /Variant name/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: 'a' }, { name: 'b' }], inject: 'x' }), /Cannot combine/)

  // plan() allows prompt replacement on a turn without plain-text original user message
  const nonTextTurn = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image' }] } },
    { seq: 3, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', data: { turn: 1 } }
  ]
  assert.throws(() => plan(nonTextTurn, { action: 'run', turn: 1 }), /text-only/)
  assert.equal(plan(nonTextTurn, { action: 'run', turn: 1, prompt: 'override' }).at, 1)
})

test('workspaceDiff, compareWorkspaces, and buildComparison compute exact file and metric deltas', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, writeFileSync, unlinkSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { workspaceDiff, compareWorkspaces } = await import('./snapshots.mjs')
  const { buildComparison } = await import('./compare.mjs')

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-diff-unit-'))
  try {
    const initRepo = dir => {
      execFileSync('git', ['init', '--quiet', dir])
      writeFileSync(join(dir, '.gitignore'), '*.ignored\n')
      writeFileSync(join(dir, 'a.txt'), 'hello\n')
      writeFileSync(join(dir, 'b.txt'), 'keep\n')
      execFileSync('git', ['add', '.'], { cwd: dir })
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: dir })
    }
    const dirA = join(base, 'a')
    const dirB = join(base, 'b')
    const dirC = join(base, 'c')
    initRepo(dirA)
    initRepo(dirB)
    initRepo(dirC)

    // Arm A (baseline): edits a.txt and leaves an ignored file
    writeFileSync(join(dirA, 'a.txt'), 'hello baseline\n')
    writeFileSync(join(dirA, 'skip.ignored'), 'secret\n')
    // Arm B (variant-1): same edit to a.txt, adds untracked c.txt, deletes b.txt
    writeFileSync(join(dirB, 'a.txt'), 'hello baseline\n')
    writeFileSync(join(dirB, 'c.txt'), 'new untracked file\n')
    unlinkSync(join(dirB, 'b.txt'))
    // Arm C (variant-2): identical workspace to baseline
    writeFileSync(join(dirC, 'a.txt'), 'hello baseline\n')

    const diffA = workspaceDiff(dirA)
    const diffB = workspaceDiff(dirB)
    const diffC = workspaceDiff(dirC)
    assert.deepEqual(diffA.changedFiles, ['a.txt'])
    assert.deepEqual(diffA.addedFiles, [])
    assert.deepEqual(diffB.changedFiles, ['a.txt'])
    assert.deepEqual(diffB.addedFiles, ['c.txt'])
    assert.deepEqual(diffB.deletedFiles, ['b.txt'])

    const cmp = buildComparison([
      {
        name: 'baseline',
        result: { cwd: dirA, status: 'completed', finalText: 'base', steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, durationMs: 100, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: null } },
        workspaceDiff: diffA
      },
      {
        name: 'variant-1',
        result: { cwd: dirB, status: 'completed', finalText: 'var1', steps: 2, modelCalls: 2, toolCalls: 1, toolErrors: 0, durationMs: 160, usage: { inputTokens: 25, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 4 } },
        workspaceDiff: diffB
      },
      {
        name: 'variant-2',
        result: { cwd: dirC, status: 'completed', finalText: 'base', steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, durationMs: 90, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: null } },
        workspaceDiff: diffC
      }
    ], { compareFs: compareWorkspaces })

    assert.equal(cmp.baseline, 'baseline')
    assert.equal(cmp.deltas.length, 2)
    assert.equal(cmp.deltas[0].name, 'variant-1')
    assert.equal(cmp.deltas[0].sameFinalText, false)
    assert.equal(cmp.deltas[0].sameWorkspace, false)
    assert.equal(cmp.deltas[0].stepsDelta, 1)
    assert.equal(cmp.deltas[0].usageDelta.inputTokens, 15)
    assert.equal(cmp.deltas[0].usageDelta.reasoningTokens, null)
    assert.deepEqual(cmp.deltas[0].changedFilesInBoth, ['a.txt'])
    assert.deepEqual(cmp.deltas[0].changedFilesOnlyInVariant, ['b.txt', 'c.txt'])
    assert.deepEqual(cmp.deltas[0].filesDifferent, ['b.txt', 'c.txt'])
    assert.match(cmp.deltas[0].crossDiff, /new untracked file/)

    assert.equal(cmp.deltas[1].name, 'variant-2')
    assert.equal(cmp.deltas[1].sameFinalText, true)
    assert.equal(cmp.deltas[1].sameWorkspace, true)
    assert.deepEqual(cmp.deltas[1].filesDifferent, [])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('release-notes script validates tag parity, extracts exact section, and appends compare link', async () => {
  const { buildReleaseNotes, extractSection, validateTagVersion } = await import('./scripts/release-notes.mjs')
  const sample = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '## [0.2.0] - 2026-12-25',
    '### Added',
    '- New feature B.',
    '',
    '## [0.1.0] - 2026-12-21',
    '### Added',
    '- Initial release A.',
    '',
    '## [0.0.1] - 2026-12-01',
    '',
    '[0.2.0]: https://github.com/dsh-agent-rsi/replay/compare/v0.1.0...v0.2.0'
  ].join('\n')

  assert.equal(extractSection(sample, '0.2.0'), '### Added\n- New feature B.')
  assert.equal(extractSection(sample, '0.1.0'), '### Added\n- Initial release A.')
  assert.throws(() => extractSection(sample, '0.0.1'), /empty/)
  assert.throws(() => extractSection(sample, '9.9.9'), /missing section/)

  assert.throws(() => validateTagVersion('0.2.0', '0.2.0'), /Invalid release tag/)
  assert.throws(() => validateTagVersion('v0.2.0', '0.1.0'), /does not match/)
  assert.equal(validateTagVersion('v0.2.0-rc.1', '0.2.0-rc.1').prerelease, true)

  const pkg = { version: '0.2.0', repository: { url: 'git+https://github.com/dsh-agent-rsi/replay.git' } }
  const withPrev = buildReleaseNotes({ tag: 'v0.2.0', pkg, changelogText: sample, prevTag: 'v0.1.0' })
  assert.match(withPrev.notes, /New feature B\./)
  assert.doesNotMatch(withPrev.notes, /Initial release A\./)
  assert.match(withPrev.notes, /\*\*Full Changelog\*\*: https:\/\/github\.com\/dsh-agent-rsi\/replay\/compare\/v0\.1\.0\.\.\.v0\.2\.0/)

  const first = buildReleaseNotes({ tag: 'v0.1.0', pkg: { ...pkg, version: '0.1.0' }, changelogText: sample, prevTag: null })
  assert.match(first.notes, /\*\*Full Changelog\*\*: https:\/\/github\.com\/dsh-agent-rsi\/replay\/commits\/v0\.1\.0/)
})

test('parseWin32Shim resolves npm global, local .bin, and pnpm batch shims cleanly', async () => {
  const { resolve } = await import('node:path')
  const { parseWin32Shim } = await import('./cli.mjs')

  const localCmd = '/tools/node_modules/.bin/dsh.cmd'
  const localContent = '"%_prog%"  "%dp0%\\..\\@deepseek-ai\\dsh\\lib\\bin.js" %*'
  assert.equal(parseWin32Shim(localCmd, localContent), resolve('/tools/node_modules/@deepseek-ai/dsh/lib/bin.js'))

  const globalCmd = '/node/dsh.cmd'
  const globalContent = '"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*'
  assert.equal(parseWin32Shim(globalCmd, globalContent), resolve('/node/node_modules/@deepseek-ai/dsh/lib/bin.js'))

  const pnpmContent = '"node" "%~dp0\\..\\@deepseek-ai\\dsh\\lib\\bin.js" %*'
  assert.equal(parseWin32Shim(localCmd, pnpmContent), resolve('/tools/node_modules/@deepseek-ai/dsh/lib/bin.js'))

  assert.equal(parseWin32Shim(localCmd, '@echo off\r\necho hello'), null)
})




