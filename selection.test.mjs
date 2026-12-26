import { test } from 'node:test'
import assert from 'node:assert/strict'
import { originalPrompt, plan, select } from './selection.mjs'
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
    assert.equal(body.producer, 'dsh-agent-rsi/replay')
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

  // Pure A/A and repeated A/B specs
  const aa = validateInput(parseArgs(['compare', '--id', 's-1', '--turn', '1', '--repeats', '3']))
  assert.equal(aa.options.repeats, 3)
  assert.deepEqual(aa.options.variants.map(a => [a.name, a.group, a.repeat, a.variant]), [
    ['baseline-1', 'baseline', 1, null],
    ['baseline-2', 'baseline', 2, null],
    ['baseline-3', 'baseline', 3, null]
  ])

  const abRep = validateInput(parseArgs([
    'compare', '--id', 's-1', '--turn', '1', '--name', 'concise', '--system', 'Short', '--repeats', '2'
  ]))
  assert.deepEqual(abRep.options.variants.map(a => [a.name, a.group, a.repeat]), [
    ['baseline-1', 'baseline', 1],
    ['baseline-2', 'baseline', 2],
    ['concise-1', 'concise', 1],
    ['concise-2', 'concise', 2]
  ])

  // Conflicts and invalid specs
  assert.throws(() => validateInput({ action: 'run', id: 's-1', turn: 1, prompt: 'a', inject: 'b' }), /not both/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1 }), /at least one variant/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, repeats: 1 }), /at least one variant/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, repeats: 21 }), /1 and 20/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], repeats: 17 }), /between 2 and 50/)
  const ab20 = validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: 'a' }, { name: 'b' }], repeats: 20 })
  assert.equal(ab20.options.variants.length, 40)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: 'a', out: '/tmp/x' }], repeats: 2 }), /per-arm out/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, name: 'baseline', inject: 'x' }), /cannot be baseline/)
  assert.throws(() => validateInput({ action: 'compare', id: 's-1', turn: 1, variants: [{ name: 'a' }] }), /1 to 10|2 to 10/)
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

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const runGit = (cwd, args) => execFileSync('git', [
    '-c', 'core.autocrlf=false',
    '-c', 'core.hooksPath=',
    '-c', 'commit.gpgSign=false',
    '-c', 'user.name=T',
    '-c', 'user.email=t@t',
    ...args
  ], { cwd, encoding: 'utf8', env: cleanEnv })

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-diff-unit-'))
  try {
    const initRepo = dir => {
      runGit(base, ['init', '--quiet', dir])
      writeFileSync(join(dir, '.gitignore'), '*.ignored\n')
      writeFileSync(join(dir, 'a.txt'), 'hello\n')
      writeFileSync(join(dir, 'b.txt'), 'keep\n')
      runGit(dir, ['add', '.'])
      runGit(dir, ['commit', '-qm', 'init'])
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

test('workspaceDiff and compareWorkspaces remain accurate after agents git commit or amend', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { capture, restore, compareWorkspaces } = await import('./snapshots.mjs')
  const { attachWorkspaceDiffs, buildComparison } = await import('./compare.mjs')

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const runGit = (cwd, args) => execFileSync('git', [
    '-c', 'core.autocrlf=false',
    '-c', 'core.hooksPath=',
    '-c', 'commit.gpgSign=false',
    '-c', 'user.name=T',
    '-c', 'user.email=t@t',
    ...args
  ], { cwd, encoding: 'utf8', env: cleanEnv })

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-commit-unit-'))
  try {
    const src = join(base, 'src')
    const store = join(base, 'store')
    mkdirSync(src)
    runGit(src, ['init', '--quiet'])
    writeFileSync(join(src, '.gitignore'), '*.ignored\ncache/\n')
    writeFileSync(join(src, 'a.txt'), 'initial\n')
    writeFileSync(join(src, 'skip.ignored'), 'x\n')
    mkdirSync(join(src, 'cache'))
    writeFileSync(join(src, 'cache', 'big.bin'), 'y\n')
    runGit(src, ['add', '.gitignore', 'a.txt'])
    runGit(src, ['commit', '-qm', 'init'])

    const header = { id: 'sess-commit', createdAt: 1, cwd: src }
    const event = { seq: 1, type: 'step/end', data: { turn: 1, step: 1 } }
    const snap = capture(store, header, event)
    assert.equal(snap.ignored, 2)

    const dirBase = join(base, 'arm-baseline')
    const dirVar = join(base, 'arm-variant')
    const dirUncommitted = join(base, 'arm-uncommitted')
    restore(store, header, event, dirBase)
    restore(store, header, event, dirVar)
    restore(store, header, event, dirUncommitted)

    // Baseline edits a.txt to "before" and commits
    writeFileSync(join(dirBase, 'a.txt'), 'before\n')
    runGit(dirBase, ['add', 'a.txt'])
    runGit(dirBase, ['commit', '-qm', 'baseline commit'])

    // Variant edits a.txt to "after", adds added.txt, amends HEAD and prunes local loose objects
    writeFileSync(join(dirVar, 'a.txt'), 'after\n')
    writeFileSync(join(dirVar, 'added.txt'), 'extra\n')
    runGit(dirVar, ['add', '.'])
    runGit(dirVar, ['commit', '--amend', '-qm', 'variant amended commit'])
    runGit(dirVar, ['gc', '--prune=now', '--quiet'])

    // Third arm matches baseline file contents without committing
    writeFileSync(join(dirUncommitted, 'a.txt'), 'before\n')

    const arms = attachWorkspaceDiffs([
      { name: 'baseline', result: { cwd: dirBase, store, snapshot: snap, status: 'completed', finalText: 'ok', steps: 1, modelCalls: 1, toolCalls: 1, toolErrors: 0, durationMs: 50, usage: {} } },
      { name: 'variant', result: { cwd: dirVar, store, snapshot: snap, status: 'completed', finalText: 'ok', steps: 1, modelCalls: 1, toolCalls: 1, toolErrors: 0, durationMs: 60, usage: {} } },
      { name: 'uncommitted', result: { cwd: dirUncommitted, store, snapshot: snap, status: 'completed', finalText: 'ok', steps: 1, modelCalls: 1, toolCalls: 1, toolErrors: 0, durationMs: 55, usage: {} } }
    ])

    assert.equal(arms[0].workspaceDiff.hasChanges, true)
    assert.deepEqual(arms[0].workspaceDiff.changedFiles, ['a.txt'])
    assert.equal(arms[1].workspaceDiff.hasChanges, true)
    assert.deepEqual(arms[1].workspaceDiff.changedFiles, ['a.txt'])
    assert.deepEqual(arms[1].workspaceDiff.addedFiles, ['added.txt'])

    const cmp = buildComparison(arms)
    assert.equal(cmp.stability, undefined)
    assert.equal(cmp.deltas[0].name, 'variant')
    assert.equal(cmp.deltas[0].sameWorkspace, false)
    assert.deepEqual(cmp.deltas[0].filesDifferent, ['a.txt', 'added.txt'])
    assert.match(cmp.deltas[0].crossDiff, /-before/)
    assert.match(cmp.deltas[0].crossDiff, /\+after/)

    assert.equal(cmp.deltas[1].name, 'uncommitted')
    assert.equal(cmp.deltas[1].sameWorkspace, true)
    assert.deepEqual(cmp.deltas[1].filesDifferent, [])

    // Repeated groups report per-group stability (consistent baseline group vs divergent variant group)
    const repCmp = buildComparison([
      { ...arms[0], name: 'baseline-1', group: 'baseline', repeat: 1 },
      { ...arms[2], name: 'baseline-2', group: 'baseline', repeat: 2 },
      { ...arms[0], name: 'noisy-1', group: 'noisy', repeat: 1 },
      { ...arms[1], name: 'noisy-2', group: 'noisy', repeat: 2 }
    ])
    assert.deepEqual(repCmp.stability, [
      { group: 'baseline', runs: 2, allSameStatus: true, allSameFinalText: true, allSameWorkspace: true },
      { group: 'noisy', runs: 2, allSameStatus: true, allSameFinalText: true, allSameWorkspace: false }
    ])

    // Direct compareWorkspaces works solely from final Git trees without candidateFiles or snapshot metadata
    const direct = compareWorkspaces(dirBase, dirVar)
    assert.equal(direct.sameWorkspace, false)
    assert.deepEqual(direct.filesDifferent, ['a.txt', 'added.txt'])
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

test('parseWin32Shim and buildWin32CmdInvocation handle npm shims and spaced Desktop DSH wrappers', async () => {
  const { resolve } = await import('node:path')
  const { parseWin32Shim, buildWin32CmdInvocation } = await import('./cli.mjs')

  const localCmd = '/tools/node_modules/.bin/dsh.cmd'
  const localContent = '"%_prog%"  "%dp0%\\..\\@deepseek-ai\\dsh\\lib\\bin.js" %*'
  assert.equal(parseWin32Shim(localCmd, localContent), resolve('/tools/node_modules/@deepseek-ai/dsh/lib/bin.js'))

  const globalCmd = '/node/dsh.cmd'
  const globalContent = '"%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*'
  assert.equal(parseWin32Shim(globalCmd, globalContent), resolve('/node/node_modules/@deepseek-ai/dsh/lib/bin.js'))

  const pnpmContent = '"node" "%~dp0\\..\\@deepseek-ai\\dsh\\lib\\bin.js" %*'
  assert.equal(parseWin32Shim(localCmd, pnpmContent), resolve('/tools/node_modules/@deepseek-ai/dsh/lib/bin.js'))

  // Electron Desktop DSH .cmd wrapper must NOT be hijacked into plain node.exe
  const electronContent = '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0\\..\\DeepSeek Harness.exe" "%~dp0\\..\\resources\\app\\cli.js" %*'
  assert.equal(parseWin32Shim(localCmd, electronContent), null)
  assert.equal(parseWin32Shim(localCmd, '@echo off\r\necho hello'), null)

  // Spaced path uses outer-quoted cmd.exe /d /s /c with windowsVerbatimArguments so /s preserves inner quotes
  const desktopCmd = 'C:\\Users\\arcfi\\AppData\\Local\\Programs\\DeepSeek Harness\\dsh.cmd'
  const inv = buildWin32CmdInvocation(desktopCmd, ['headless', '--patch', 'C:\\Users\\a b\\patch.yml', 'replay-kit'])
  assert.equal(inv.windowsVerbatimArguments, true)
  assert.deepEqual(inv.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(
    inv.args[3],
    '""C:\\Users\\arcfi\\AppData\\Local\\Programs\\DeepSeek Harness\\dsh.cmd" "headless" "--patch" "C:\\Users\\a b\\patch.yml" "replay-kit""'
  )

  // REM comments, :: comments, and fixed wrapper flags must NOT match parseWin32Shim
  assert.equal(parseWin32Shim(localCmd, 'REM node "%~dp0\\old.mjs" %*\r\n"C:\\app.exe" %*'), null)
  assert.equal(parseWin32Shim(localCmd, ':: node "%~dp0\\old.mjs" %*\r\n"C:\\app.exe" %*'), null)
  assert.equal(parseWin32Shim(localCmd, '@echo off\r\nnode "%~dp0\\..\\@deepseek-ai\\dsh\\lib\\bin.js" --preset fast %*'), null)

  const pct = buildWin32CmdInvocation(desktopCmd, ['--patch', 'C:\\tmp\\100%ok\\p.yml'])
  assert.equal(
    pct.args[3],
    '""C:\\Users\\arcfi\\AppData\\Local\\Programs\\DeepSeek Harness\\dsh.cmd" "--patch" "C:\\tmp\\100"^%"ok\\p.yml""'
  )
  // Backslashes immediately before % must be doubled to prevent CommandLineToArgvW quote inversion
  const pctSlash = buildWin32CmdInvocation(desktopCmd, ['C:\\dir\\%x --injected'])
  assert.equal(
    pctSlash.args[3],
    '""C:\\Users\\arcfi\\AppData\\Local\\Programs\\DeepSeek Harness\\dsh.cmd" "C:\\dir\\\\"^%"x --injected""'
  )
  assert.throws(() => buildWin32CmdInvocation(desktopCmd, ['bad"arg']), /Invalid Windows command argument/)
})

test('compare --repeats interleaves execution by repeat while preserving grouped output order', async () => {
  const { basename, join } = await import('node:path')
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { invoke } = await import('./cli.mjs')

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-interleave-'))
  try {
    const outRoot = join(base, 'cmp')
    const execOrder = []
    let seq = 0
    const res = invoke({
      action: 'compare', id: 's-1', turn: 1, name: 'concise', inject: 'short', repeats: 3, out: outRoot
    }, {
      executeBranch(args) {
        execOrder.push(basename(args.explicitOut))
        return {
          schemaVersion: 1, action: 'run', id: `child-${++seq}`, parent: args.id,
          cwd: args.explicitOut, store: '/tmp/store', at: 1, boundary: 'step/start', turn: 1, step: 1,
          status: 'completed', finalText: args.variant?.inject ?? 'base',
          steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, durationMs: 10, usage: {},
          timing: { forkMs: 1, runMs: 2, totalMs: 3 }
        }
      },
      attachDiffs: arms => arms.map(a => ({ ...a, workspaceDiff: { hasChanges: false, changedFiles: [], addedFiles: [], deletedFiles: [], stat: '', patch: '', patchTruncated: false } })),
      buildCmp: arms => ({ baseline: arms[0].name, deltas: [] })
    })

    assert.deepEqual(execOrder, ['baseline-1', 'concise-1', 'baseline-2', 'concise-2', 'baseline-3', 'concise-3'])
    assert.deepEqual(res.arms.map(a => [a.name, a.group, a.repeat]), [
      ['baseline-1', 'baseline', 1],
      ['baseline-2', 'baseline', 2],
      ['baseline-3', 'baseline', 3],
      ['concise-1', 'concise', 1],
      ['concise-2', 'concise', 2],
      ['concise-3', 'concise', 3]
    ])
    assert.equal(res.repeats, 3)
    assert.equal(existsSync(join(outRoot, '.replay-progress.json')), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('prepareFrozenPatches freezes bytes against TOCTOU and preserves relative plugin path anchoring', async () => {
  const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { dirname, join, resolve } = await import('node:path')
  const { prepareFrozenPatches, invoke } = await import('./cli.mjs')

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-freeze-'))
  try {
    const absPatch = join(base, 'abs.yml')
    const relPatch = join(base, 'rel.yml')
    writeFileSync(absPatch, '- id: demo\n  config:\n    v: 1\n')
    writeFileSync(relPatch, '- insert:\n    - id: local-p\n      name: ./local-plugin.mjs\n')

    const frozen = prepareFrozenPatches([{ patch: absPatch }, { patch: absPatch }, { patch: relPatch }])
    try {
      assert.equal(frozen.map.size, 2)
      const absEntry = frozen.map.get(resolve(absPatch))
      const relEntry = frozen.map.get(resolve(relPatch))
      // Patch without relative plugin path lives in tmpdir(); relative plugin patch stays beside original
      assert.notEqual(dirname(absEntry.frozenPath), base)
      assert.equal(dirname(relEntry.frozenPath), base)

      // Mutating original file after freeze does not alter frozen bytes
      writeFileSync(absPatch, '- id: demo\n  config:\n    v: 2\n')
      assert.match(readFileSync(absEntry.frozenPath, 'utf8'), /v: 1/)
    } finally {
      frozen.cleanup()
    }
    for (const entry of frozen.map.values()) assert.equal(existsSync(entry.frozenPath), false)

    // End-to-end compare repeats share one frozen snapshot even if original patch changes mid-run
    writeFileSync(absPatch, 'v1-content\n')
    const seen = []
    invoke({
      action: 'compare', id: 's-1', turn: 1, repeats: 2,
      variants: [{ name: 'p', patch: absPatch }]
    }, {
      executeBranch({ variant, frozenPatch }) {
        seen.push({ sha: variant.patchSha256, content: readFileSync(frozenPatch.frozenPath, 'utf8') })
        // Mutate original patch during arm 1
        writeFileSync(absPatch, 'v2-mutated\n')
        return {
          schemaVersion: 1, action: 'run', id: `c-${seen.length}`, parent: 's-1',
          cwd: base, store: '/tmp/s', at: 1, boundary: 'step/start', turn: 1, step: 1,
          status: 'completed', finalText: 'ok', steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, durationMs: 5, usage: {},
          timing: { forkMs: 1, runMs: 2, totalMs: 3 }
        }
      },
      attachDiffs: arms => arms.map(a => ({ ...a, workspaceDiff: { tree: 't1', hasChanges: false, changedFiles: [], addedFiles: [], deletedFiles: [], stat: '', patch: '', patchTruncated: false } })),
      buildCmp: arms => ({ baseline: arms[0].name, deltas: [] })
    })
    assert.equal(seen.length, 2)
    assert.equal(seen[0].sha, seen[1].sha)
    assert.equal(seen[0].content, 'v1-content\n')
    assert.equal(seen[1].content, 'v1-content\n')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('compare preserves completedArms, failedArm, pendingArms and progress file on mid-batch failure', async () => {
  const { existsSync, mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { basename, join } = await import('node:path')
  const { invoke } = await import('./cli.mjs')

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-partial-'))
  try {
    const outRoot = join(base, 'cmp-fail')
    let calls = 0
    let caught = null
    try {
      invoke({
        action: 'compare', id: 's-1', turn: 1, name: 'v', inject: 'try', repeats: 2, out: outRoot
      }, {
        executeBranch(args) {
          calls++
          const label = basename(args.explicitOut)
          if (label === 'baseline-2') throw new Error('Simulated API failure on arm 3')
          return {
            schemaVersion: 1, action: 'run', id: `child-${calls}`, parent: args.id,
            cwd: args.explicitOut, store: '/tmp/store', at: 1, boundary: 'step/start', turn: 1, step: 1,
            status: 'completed', finalText: label,
            steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, durationMs: 10, usage: { inputTokens: 10 },
            timing: { forkMs: 1, runMs: 2, totalMs: 3 }
          }
        },
        attachDiffs: arms => arms.map(a => ({ ...a, workspaceDiff: { tree: 't1', hasChanges: false, changedFiles: [], addedFiles: [], deletedFiles: [], stat: '', patch: '', patchTruncated: false } })),
        buildCmp: arms => ({ baseline: arms[0].name, deltas: [{ name: arms[1].name, sameWorkspace: true }] })
      })
    } catch (err) {
      caught = err
    }

    assert.ok(caught?.payload, 'Expected structured partial payload on mid-batch error')
    assert.equal(caught.payload.partial, true)
    assert.deepEqual(caught.payload.completedArms.map(a => a.name), ['baseline-1', 'v-1'])
    assert.equal(caught.payload.failedArm.name, 'baseline-2')
    assert.match(caught.payload.failedArm.error, /Simulated API failure/)
    assert.deepEqual(caught.payload.pendingArms, ['v-2'])
    assert.equal(caught.payload.comparison.deltas.length, 1)

    const progressPath = join(outRoot, '.replay-progress.json')
    assert.equal(existsSync(progressPath), true)
    const saved = JSON.parse(readFileSync(progressPath, 'utf8'))
    assert.equal(saved.partial, true)
    assert.deepEqual(saved.completedArms.map(a => a.name), ['baseline-1', 'v-1'])
    assert.equal(saved.failedArm.name, 'baseline-2')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('snapshot.ignored stays invariant on nested ignored directories and buildComparison reuses cached worktree trees', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { capture, workspaceDiff, compareWorkspaces } = await import('./snapshots.mjs')
  const { buildComparison } = await import('./compare.mjs')

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const runGit = (cwd, args) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=T', '-c', 'user.email=t@t', ...args
  ], { cwd, encoding: 'utf8', env: cleanEnv })

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-ign-tree-'))
  try {
    const src = join(base, 'src')
    const store = join(base, 'store')
    mkdirSync(src)
    runGit(src, ['init', '--quiet'])
    writeFileSync(join(src, '.gitignore'), '*.log\nbuild/\n')
    writeFileSync(join(src, 'a.txt'), 'ok\n')
    runGit(src, ['add', '.'])
    runGit(src, ['commit', '-qm', 'init'])

    mkdirSync(join(src, 'logs', 'sub'), { recursive: true })
    writeFileSync(join(src, 'logs', 'sub', 'one.log'), 'x\n')
    const header = { id: 'sess-ign', createdAt: 1, cwd: src }
    assert.equal(capture(store, header, { seq: 1, type: 'step/end', data: { turn: 1, step: 1 } }).ignored, 1)

    // Adding a non-ignored file inside logs/ must NOT change the ignored count
    writeFileSync(join(src, 'logs', 'keep.txt'), 'keep\n')
    assert.equal(capture(store, header, { seq: 2, type: 'step/end', data: { turn: 1, step: 2 } }).ignored, 1)

    mkdirSync(join(src, 'build', 'deep'), { recursive: true })
    writeFileSync(join(src, 'build', 'deep', 'out.bin'), 'bin\n')
    assert.equal(capture(store, header, { seq: 3, type: 'step/end', data: { turn: 1, step: 3 } }).ignored, 2)

    // 10-arm A/A: stability uses cached workspaceDiff.tree so compareFs is only called 9 times (deltas only), not 18
    const diff = workspaceDiff(src)
    assert.match(diff.tree, /^[a-f0-9]{40}$/)
    let compareCalls = 0
    const spyCompare = (a, b, opts) => {
      compareCalls++
      return compareWorkspaces(a, b, opts)
    }
    const arms = Array.from({ length: 10 }, (_, i) => ({
      name: `baseline-${i + 1}`,
      group: 'baseline',
      repeat: i + 1,
      result: { cwd: src, status: 'completed', finalText: 'ok', steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, durationMs: 10, usage: {} },
      workspaceDiff: diff
    }))
    const cmp = buildComparison(arms, { compareFs: spyCompare })
    assert.equal(compareCalls, 9)
    assert.deepEqual(cmp.stability, [
      { group: 'baseline', runs: 10, allSameStatus: true, allSameFinalText: true, allSameWorkspace: true }
    ])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('compareWorkspaces handles >64 MiB diffs without ENOBUFS and truncates patch cleanly', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { workspaceDiff, compareWorkspaces } = await import('./snapshots.mjs')

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const runGit = (cwd, args) => execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=T', '-c', 'user.email=t@t', ...args
  ], { cwd, encoding: 'utf8', env: cleanEnv })

  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-bigdiff-'))
  try {
    const dirA = join(base, 'a')
    const dirB = join(base, 'b')
    for (const dir of [dirA, dirB]) {
      mkdirSync(dir)
      runGit(dir, ['init', '--quiet'])
      writeFileSync(join(dir, 'big.txt'), 'seed\n')
      runGit(dir, ['add', '.'])
      runGit(dir, ['commit', '-qm', 'init'])
    }
    // 35 MiB each of completely different lines => ~70 MiB unified cross-diff (> 64 MiB maxBuffer)
    const lineA = 'a'.repeat(99) + '\n'
    const lineB = 'b'.repeat(99) + '\n'
    writeFileSync(join(dirA, 'big.txt'), lineA.repeat(360000))
    writeFileSync(join(dirB, 'big.txt'), lineB.repeat(360000))

    const diffA = workspaceDiff(dirA, { maxPatchBytes: 4096 })
    const diffB = workspaceDiff(dirB, { maxPatchBytes: 4096 })
    assert.equal(diffA.patchTruncated, true)
    assert.ok(Buffer.byteLength(diffA.patch, 'utf8') <= 4096)

    const cross = compareWorkspaces(dirA, dirB, { maxPatchBytes: 4096, treeA: diffA.tree, treeB: diffB.tree })
    assert.equal(cross.sameWorkspace, false)
    assert.deepEqual(cross.filesDifferent, ['big.txt'])
    assert.equal(cross.patchTruncated, true)
    assert.ok(Buffer.byteLength(cross.patch, 'utf8') <= 4096)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('tree helpers enforce null propagation, skip inherited fork prefixes, detect concurrency, and build DAG edges', async () => {
  const {
    buildRunTreeArtifacts,
    collectCatalogChildren,
    collectOfflineTree,
    summarizeEvents,
    sumUsage
  } = await import('./tree.mjs')
  const { parseArgs, validateInput } = await import('./cli.mjs')
  const { buildComparison } = await import('./compare.mjs')

  // summarizeEvents: root vs child empty handling, retries -> null, reasoningTokens separate
  const emptyRoot = summarizeEvents([], { zeroIfEmpty: false })
  assert.equal(emptyRoot.usage.outputTokens, null)
  const emptyChild = summarizeEvents([], { zeroIfEmpty: true })
  assert.equal(emptyChild.usage.outputTokens, 0)

  const retried = summarizeEvents([
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'assistant/attempt', data: {} },
    { type: 'assistant/message', data: { usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 5 } } }
  ])
  assert.equal(retried.modelCalls, 2)
  assert.equal(retried.attemptsWithoutMessage, 1)
  assert.equal(retried.usage.outputTokens, null)
  assert.equal(retried.usage.reasoningTokens, null)

  const completeEvents = [
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'tool/call', data: { name: 'read' } },
    { type: 'tool/result', data: { message: { isError: true } } },
    { type: 'assistant/message', data: { usage: { inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 4, reasoningTokens: 3 } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  ]
  const complete = summarizeEvents(completeEvents)
  assert.equal(complete.usage.outputTokens, 4)
  assert.equal(complete.usage.reasoningTokens, 3)
  assert.equal(complete.toolCalls, 1)
  assert.equal(complete.toolErrors, 1)

  // sumUsage propagates null strictly
  assert.deepEqual(sumUsage([]), {
    inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0
  })
  const merged = sumUsage([
    { inputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 2 },
    { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: null, reasoningTokens: 1 }
  ])
  assert.equal(merged.inputTokens, 30)
  assert.equal(merged.outputTokens, null)
  assert.equal(merged.reasoningTokens, 3)

  // collectCatalogChildren dedupes and respects fromSeq
  const rootEvents = [
    { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 1, type: 'subagent/catalog', data: { childId: 'old-child', mode: 'continuable', name: 'old' } },
    { seq: 2, type: 'subagent/catalog', data: { childId: 'child-1', mode: 'continuable', name: 'worker', label: 'Worker' } },
    { seq: 3, type: 'subagent/catalog', data: { childId: 'child-1', mode: 'continuable', name: 'worker' } },
    { seq: 4, type: 'subagent/catalog', data: { childId: 'ext-1', mode: 'external', name: 'ext' } },
    { seq: 5, type: 'assistant/message', data: { usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 1 } } },
    { seq: 6, type: 'turn/end', data: { reason: { kind: 'completed' } } }
  ]
  assert.deepEqual(collectCatalogChildren(rootEvents, 2).map(c => c.id), ['child-1', 'ext-1'])

  // collectOfflineTree skips inheritedEventCount (subagent_fork), walks depth 2, guards cycles, handles external child
  const fakeSessions = {
    'child-1': {
      inheritedEventCount: 2,
      persistedEventCount: 6,
      events: [
        // Inherited parent prefix (must NOT be counted!)
        { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } },
        { seq: 1, type: 'assistant/message', data: { usage: { inputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 999, reasoningTokens: 0 } } },
        // Child's own events
        { seq: 2, type: 'step/start', data: { turn: 2, step: 1 } },
        { seq: 3, type: 'subagent/catalog', data: { childId: 'grandchild-1', mode: 'continuable', name: 'leaf' } },
        { seq: 4, type: 'assistant/message', data: { usage: { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 8, reasoningTokens: 2 } } },
        { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } }
      ]
    },
    'grandchild-1': {
      inheritedEventCount: 0,
      persistedEventCount: 4,
      events: [
        { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } },
        // Cycle back to root must be ignored
        { seq: 1, type: 'subagent/catalog', data: { childId: 'root-1', mode: 'continuable', name: 'cycle' } },
        { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0 } } },
        { seq: 3, type: 'turn/end', data: { reason: { kind: 'error' } } }
      ]
    }
  }
  const fakeSessionData = {
    async open(id) {
      const entry = fakeSessions[id]
      if (!entry) throw new Error('missing session')
      return {
        inheritedEventCount: entry.inheritedEventCount,
        persistedEventCount: entry.persistedEventCount,
        async readEvents(from, to) { return entry.events.slice(from, to) }
      }
    }
  }
  const offline = await collectOfflineTree(fakeSessionData, 'root-1', rootEvents.slice(2))
  assert.equal(offline.subagents.count, 3)
  assert.equal(offline.subagents.maxDepth, 2)
  assert.equal(offline.subagents.failed, 1) // grandchild-1 ended in error
  assert.equal(offline.subagents.accountingComplete, false) // ext-1 has no local log
  assert.equal(offline.subagents.items[0].steps, 1) // inherited prefix skipped!
  assert.equal(offline.subagents.items[0].usage.inputTokens, 20)
  assert.equal(offline.subagents.items[2].hasLog, false)
  assert.equal(offline.subagents.usage.outputTokens, null)
  assert.equal(offline.graph.nodes.length, 4)
  assert.deepEqual(offline.graph.edges.map(e => [e.from, e.to]), [
    ['root-1', 'child-1'],
    ['child-1', 'grandchild-1'],
    ['root-1', 'ext-1']
  ])

  // Single-agent buildRunTreeArtifacts keeps tree === root
  const single = buildRunTreeArtifacts({
    rootId: 'root-1',
    rootSummary: complete,
    rootStatus: 'completed',
    rootReason: 'completed',
    rootStartTree: 'a'.repeat(40),
    rootEndTree: 'b'.repeat(40)
  })
  assert.equal(single.subagents.count, 0)
  assert.equal(single.subagents.accountingComplete, true)
  assert.deepEqual(single.tree.usage, complete.usage)
  assert.equal(single.tree.steps, 1)
  assert.equal(single.graph.nodes.length, 1)
  assert.equal(single.graph.edges.length, 0)

  // Mixed live activation + catalog-only nested child preserves edges for all children
  const mixed = buildRunTreeArtifacts({
    rootId: 'root-1',
    rootSummary: complete,
    rootStatus: 'completed',
    rootReason: 'completed',
    activations: [{ runId: 'r1', parentId: 'root-1', childId: 'c1', provider: 'spawn', local: true }],
    childRecords: [
      { id: 'c1', parentId: 'root-1', depth: 1, provider: 'spawn', mode: null, local: true, hasLog: true, status: 'completed', stopReason: 'completed', startTree: '1'.repeat(40), endTree: '2'.repeat(40), concurrentWriters: true, summary: complete },
      { id: 'c2', parentId: 'c1', depth: 2, provider: null, mode: 'continuable', local: true, hasLog: true, status: 'completed', stopReason: 'completed', startTree: null, endTree: null, concurrentWriters: false, summary: complete, parentSeq: 4 }
    ]
  })
  assert.equal(mixed.subagents.concurrentWriters, true)
  assert.equal(mixed.tree.steps, 3)
  assert.equal(mixed.tree.usage.outputTokens, 12)
  assert.equal(mixed.subagents.items[0].provider, 'spawn')
  assert.equal(mixed.subagents.items[0].mode, undefined)
  assert.equal(mixed.subagents.items[1].provider, undefined)
  assert.equal(mixed.subagents.items[1].mode, 'continuable')
  assert.deepEqual(mixed.graph.edges.map(e => [e.from, e.to]), [['root-1', 'c1'], ['c1', 'c2']])

  // Regression [P1]: collectOfflineTree with fromSeq excludes inherited root catalog events and prefix steps/usage
  const inheritedRootEvents = [
    { seq: 0, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 1, type: 'subagent/catalog', data: { childId: 'src-child', mode: 'continuable', name: 'old' } },
    { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 0 } } },
    { seq: 3, type: 'step/start', data: { turn: 2, step: 1 } },
    { seq: 4, type: 'assistant/message', data: { usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } } },
    { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } }
  ]
  const fromSeqTree = await collectOfflineTree(fakeSessionData, 'branch-1', inheritedRootEvents, { fromSeq: 3 })
  assert.equal(fromSeqTree.subagents.count, 0)
  assert.equal(fromSeqTree.graph.nodes[0].steps, 1)
  assert.equal(fromSeqTree.graph.nodes[0].usage.inputTokens, 10)
  assert.equal(fromSeqTree.graph.edges.length, 0)
  assert.equal(offline.subagents.items[0].provider, undefined)
  assert.equal(offline.subagents.items[0].mode, 'continuable')

  // Regression [P2]: DSH stopReason (aborted/max-tokens/refusal) overrides an earlier completed turn/end
  const { deriveChildStatus } = await import('./tree.mjs')
  for (const reason of ['aborted', 'max-tokens', 'refusal']) {
    const derived = deriveChildStatus(complete, reason)
    assert.deepEqual(derived, { status: 'incomplete', stopReason: reason })
    const failedTree = buildRunTreeArtifacts({
      rootId: 'root-1',
      rootSummary: complete,
      rootStatus: 'completed',
      rootReason: 'completed',
      childRecords: [
        { id: 'c-fail', parentId: 'root-1', depth: 1, provider: 'spawn', mode: null, local: true, hasLog: true, ...derived, startTree: null, endTree: null, concurrentWriters: false, summary: complete }
      ]
    })
    assert.equal(failedTree.subagents.failed, 1)
  }

  // CLI flag validation for --max-tree-steps and inspect --tree
  const inspectParsed = validateInput(parseArgs(['inspect', '--id', 's1', '--tree']))
  assert.equal(inspectParsed.options.tree, true)
  const runParsed = validateInput(parseArgs(['run', '--id', 's1', '--turn', '1', '--max-tree-steps', '6']))
  assert.equal(runParsed.options.maxTreeSteps, 6)
  const cmpParsed = validateInput(parseArgs(['compare', '--id', 's1', '--turn', '1', '--max-tree-steps', '8', '--repeats', '2']))
  assert.equal(cmpParsed.options.maxTreeSteps, 8)
  const varParsed = validateInput({
    action: 'compare',
    id: 's1',
    turn: 1,
    variants: [{ name: 'a', maxTreeSteps: 4 }, { name: 'b', maxTreeSteps: 10 }]
  })
  assert.equal(varParsed.options.variants[1].maxTreeSteps, 10)
  assert.throws(() => validateInput(parseArgs(['run', '--id', 's1', '--turn', '1', '--max-tree-steps', '0'])))
  assert.throws(() => validateInput(parseArgs(['run', '--id', 's1', '--turn', '1', '--max-tree-steps', '-1'])))

  // buildComparison emits treeDelta when arms carry tree metrics
  const baseArm = {
    name: 'baseline',
    workspaceDiff: { changedFiles: [], addedFiles: [], deletedFiles: [], tree: 'a'.repeat(40) },
    result: {
      cwd: '/tmp/a', status: 'completed', finalText: 'ok', steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, durationMs: 10,
      usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4, reasoningTokens: 0 },
      subagents: { count: 0 },
      tree: { steps: 1, modelCalls: 1, toolCalls: 0, toolErrors: 0, usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4, reasoningTokens: 0 } }
    }
  }
  const treatArm = {
    name: 'multi',
    workspaceDiff: { changedFiles: [], addedFiles: [], deletedFiles: [], tree: 'a'.repeat(40) },
    result: {
      cwd: '/tmp/b', status: 'completed', finalText: 'ok', steps: 1, modelCalls: 1, toolCalls: 1, toolErrors: 0, durationMs: 20,
      usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4, reasoningTokens: 0 },
      subagents: { count: 1 },
      tree: { steps: 3, modelCalls: 3, toolCalls: 2, toolErrors: 1, usage: { inputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 14, reasoningTokens: 2 } }
    }
  }
  const cmp = buildComparison([baseArm, treatArm], { compareFs: () => ({ sameWorkspace: true, filesDifferent: [], patch: '', patchTruncated: false }) })
  assert.deepEqual(cmp.deltas[0].treeDelta, {
    stepsDelta: 2,
    modelCallsDelta: 2,
    toolCallsDelta: 2,
    toolErrorsDelta: 1,
    subagentCountDelta: 1,
    usageDelta: { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 2 }
  })
})

test('originalPrompt and plan support allowAgentMessage only when explicitly enabled', () => {
  const subLog = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root-1' }, content: [{ type: 'text', text: 'do work' }] } },
    { seq: 3, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', data: { turn: 1 } }
  ]
  assert.throws(() => originalPrompt(subLog, 1), /text-only/)
  assert.throws(() => plan(subLog, { action: 'run', turn: 1 }), /text-only/)
  assert.deepEqual(originalPrompt(subLog, 1, { allowAgentMessage: true }), [{ type: 'text', text: 'do work' }])
  assert.equal(plan(subLog, { action: 'run', turn: 1, allowAgentMessage: true }).at, 1)

  const nonTextAgent = [
    subLog[0],
    subLog[1],
    { seq: 2, type: 'user/message', data: { source: { kind: 'agent-message' }, content: [{ type: 'image' }] } },
    subLog[3],
    subLog[4]
  ]
  assert.throws(() => originalPrompt(nonTextAgent, 1, { allowAgentMessage: true }), /text-only/)

  const twoAgentMsgs = [
    subLog[0],
    subLog[1],
    subLog[2],
    { seq: 3, type: 'user/message', data: { source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'second' }] } },
    { seq: 4, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 5, type: 'turn/end', data: { turn: 1 } }
  ]
  assert.throws(() => originalPrompt(twoAgentMsgs, 1, { allowAgentMessage: true }), /text-only/)

  const multiStepSubLog = [
    subLog[0],
    subLog[1],
    subLog[2],
    subLog[3],
    { seq: 4, type: 'step/start', data: { turn: 1, step: 2 } },
    { seq: 5, type: 'step/end', data: { turn: 1, step: 2 } },
    { seq: 6, type: 'turn/end', data: { turn: 1 } }
  ]
  assert.throws(
    () => plan(multiStepSubLog, { action: 'run', at: 4, allowAgentMessage: true, turnStartOnly: true }),
    /turn-start/i
  )
  assert.throws(
    () => plan(multiStepSubLog, { action: 'run', at: 3, allowAgentMessage: true, turnStartOnly: true }),
    /turn-start/i
  )
})

test('analyzeToolWrites classifies read-only, structured, opaque, and unknown tool calls fail-closed', async () => {
  const { analyzeToolWrites, normalizeWorkspacePath } = await import('./tree.mjs')
  const { resolve } = await import('node:path')
  const cwd = resolve('/tmp/repo-root')

  // normalizeWorkspacePath
  assert.equal(normalizeWorkspacePath('./src/a.js', cwd), 'src/a.js')
  assert.equal(normalizeWorkspacePath(`${cwd}/src/b.js`, cwd), 'src/b.js')
  assert.equal(normalizeWorkspacePath('../outside.js', cwd), null)
  assert.equal(normalizeWorkspacePath('/etc/passwd', cwd), null)
  assert.equal(normalizeWorkspacePath('a\0b', cwd), null)
  assert.equal(normalizeWorkspacePath('src\\sub\\c.js', null), 'src/sub/c.js')
  assert.equal(normalizeWorkspacePath('/abs/file.js', null), null)
  assert.equal(normalizeWorkspacePath('C:\\win\\file.js', null), null)
  assert.equal(normalizeWorkspacePath('../escape.js', null), null)

  // Missing / non-array events -> unknown
  assert.deepEqual(analyzeToolWrites(null, { cwd }), { writeActivity: 'unknown', touchedPaths: [], opaqueTools: [] })

  // Read-only tools + str_replace_editor view
  assert.deepEqual(analyzeToolWrites([
    { type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ file_path: 'a.txt' }) } },
    { type: 'tool/call', data: { name: 'grep', arguments: '{}' } },
    { type: 'tool/call', data: { name: 'str_replace_editor', arguments: JSON.stringify({ command: 'view', path: 'a.txt' }) } }
  ], { cwd }), { writeActivity: 'read_only', touchedPaths: [], opaqueTools: [] })

  // Structured writes: write, edit, str_replace_editor, apply_patch (with hunk decoy ignored)
  const patchText = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+*** Add File: src/decoy.js',
    '+console.log(1)',
    '*** Update File: src/old.js',
    '*** Move to: src/moved.js',
    '@@ -1 +1 @@',
    '-*** Delete File: src/decoy2.js',
    '+const x = 2',
    '*** Delete File: src/gone.js',
    '*** End Patch'
  ].join('\n')
  assert.deepEqual(analyzeToolWrites([
    { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.txt', content: 'hi' }) } },
    { type: 'tool/call', data: { name: 'edit', arguments: { file_path: `${cwd}/src/b.js`, old_string: '1', new_string: '2' } } },
    { type: 'tool/call', data: { name: 'str_replace_editor', arguments: JSON.stringify({ command: 'str_replace', path: 'c.md' }) } },
    { type: 'tool/call', data: { name: 'apply_patch', arguments: JSON.stringify({ input: patchText }) } }
  ], { cwd }), {
    writeActivity: 'structured',
    touchedPaths: ['a.txt', 'c.md', 'src/b.js', 'src/gone.js', 'src/moved.js', 'src/new.js', 'src/old.js'],
    opaqueTools: []
  })

  // Fail-closed cases: bash, unknown MCP tool, ptc-dispatch, malformed JSON, 0-header patch, path escape
  const failCases = [
    [[{ type: 'tool/call', data: { name: 'bash', arguments: '{"command":"ls"}' } }], ['bash']],
    [[{ type: 'tool/call', data: { name: 'custom_mcp_write', arguments: '{}' } }], ['custom_mcp_write']],
    [[{ type: 'tool/ptc-dispatch', data: {} }], ['tool/ptc-dispatch']],
    [[{ type: 'tool/call', data: { name: 'write', arguments: '{bad json' } }], ['write']],
    [[{ type: 'tool/call', data: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch\\n*** End Patch"}' } }], ['apply_patch']],
    [[{ type: 'tool/call', data: { name: 'write', arguments: '{"file_path":"../outside.txt"}' } }], ['write']],
    [[{ type: 'tool/call', data: { name: 'edit', arguments: '{"file_path":"/etc/hosts"}' } }], ['edit']],
    [[{ type: 'tool/call', data: { name: 'str_replace_editor', arguments: '{"command":"create","path":"../escape.txt"}' } }], ['str_replace_editor']]
  ]
  for (const [events, expectedOpaque] of failCases) {
    const res = analyzeToolWrites(events, { cwd })
    assert.equal(res.writeActivity, 'opaque')
    assert.deepEqual(res.opaqueTools, expectedOpaque)
  }
})

test('resolveWorkspaceAttribution handles read-only, disjoint, overlapping, opaque, missing-log, and reactivation windows', async () => {
  const { resolveWorkspaceAttribution, buildRunTreeArtifacts, nullUsage } = await import('./tree.mjs')
  const t1 = '1'.repeat(40)
  const t2 = '2'.repeat(40)
  const emptySummary = { steps: 1, modelCalls: 1, attemptsWithoutMessage: 0, toolCalls: 1, toolErrors: 0, usage: nullUsage() }
  const makeRec = (id, opts) => ({
    id,
    parentId: 'root',
    depth: 1,
    hasLog: true,
    local: true,
    status: 'completed',
    startTree: t1,
    endTree: t2,
    concurrentWriters: false,
    touchedPaths: [],
    opaqueTools: [],
    summary: emptySummary,
    ...opts
  })

  // 1. Read-only + structured overlap -> neither is flagged concurrentWriters
  const roAndWrite = resolveWorkspaceAttribution([
    makeRec('ro', { writeActivity: 'read_only', windowOverlappedIds: new Set(['wr']) }),
    makeRec('wr', { writeActivity: 'structured', touchedPaths: ['a.js'], windowOverlappedIds: new Set(['ro']) })
  ])
  assert.equal(roAndWrite[0].concurrentWriters, false)
  assert.equal(roAndWrite[0].workspaceAttribution, 'none')
  assert.equal(roAndWrite[1].concurrentWriters, false)
  assert.equal(roAndWrite[1].workspaceAttribution, 'exact')

  // 2. Read-only + opaque overlap -> read-only is cleared, opaque is exact (no competing writer)
  const roAndOpaque = resolveWorkspaceAttribution([
    makeRec('ro', { writeActivity: 'read_only', windowOverlappedIds: new Set(['op']) }),
    makeRec('op', { writeActivity: 'opaque', opaqueTools: ['bash'], windowOverlappedIds: new Set(['ro']) })
  ])
  assert.equal(roAndOpaque[0].workspaceAttribution, 'none')
  assert.equal(roAndOpaque[1].concurrentWriters, false)
  assert.equal(roAndOpaque[1].workspaceAttribution, 'exact')

  // 3. Disjoint structured overlap -> path_filtered, concurrentWriters false
  const disjoint = resolveWorkspaceAttribution([
    makeRec('a', { writeActivity: 'structured', touchedPaths: ['a.js'], windowOverlappedIds: new Set(['b']) }),
    makeRec('b', { writeActivity: 'structured', touchedPaths: ['b.js'], windowOverlappedIds: new Set(['a']) })
  ])
  assert.equal(disjoint[0].concurrentWriters, false)
  assert.equal(disjoint[0].workspaceAttribution, 'path_filtered')
  assert.equal(disjoint[1].concurrentWriters, false)
  assert.equal(disjoint[1].workspaceAttribution, 'path_filtered')

  // 4. Overlapping structured path -> ambiguous
  const overlap = resolveWorkspaceAttribution([
    makeRec('a', { writeActivity: 'structured', touchedPaths: ['a.js', 'shared.js'], windowOverlappedIds: new Set(['b']) }),
    makeRec('b', { writeActivity: 'structured', touchedPaths: ['b.js', 'shared.js'], windowOverlappedIds: new Set(['a']) })
  ])
  assert.equal(overlap[0].concurrentWriters, true)
  assert.equal(overlap[0].workspaceAttribution, 'ambiguous')
  assert.equal(overlap[1].concurrentWriters, true)
  assert.equal(overlap[1].workspaceAttribution, 'ambiguous')

  // 5. Structured + opaque -> both ambiguous
  const structOpaque = resolveWorkspaceAttribution([
    makeRec('a', { writeActivity: 'structured', touchedPaths: ['a.js'], windowOverlappedIds: new Set(['b']) }),
    makeRec('b', { writeActivity: 'opaque', opaqueTools: ['bash'], windowOverlappedIds: new Set(['a']) })
  ])
  assert.equal(structOpaque[0].workspaceAttribution, 'ambiguous')
  assert.equal(structOpaque[1].workspaceAttribution, 'ambiguous')

  // 6. Structured + missing-log peer (unknown) -> both ambiguous
  const structUnknown = resolveWorkspaceAttribution([
    makeRec('a', { writeActivity: 'structured', touchedPaths: ['a.js'], windowOverlappedIds: new Set(['ext']) }),
    makeRec('ext', { hasLog: false, writeActivity: 'unknown', windowOverlappedIds: new Set(['a']) })
  ])
  assert.equal(structUnknown[0].workspaceAttribution, 'ambiguous')
  assert.equal(structUnknown[1].workspaceAttribution, 'ambiguous')

  // 7. Reactivation window: A runs [1,2] and [5,6], B runs [3,4] -> A's startTree..endTree spans B
  const treeArt = buildRunTreeArtifacts({
    rootId: 'root',
    rootSummary: emptySummary,
    rootStatus: 'completed',
    rootReason: 'completed',
    childRecords: [
      makeRec('a', { writeActivity: 'structured', touchedPaths: ['a.js'], windowOverlappedIds: new Set(['b']) }),
      makeRec('b', { writeActivity: 'opaque', opaqueTools: ['bash'], windowOverlappedIds: new Set() })
    ]
  })
  assert.equal(treeArt.subagents.concurrentWriters, true)
  assert.equal(treeArt.subagents.items[0].workspaceAttribution, 'ambiguous')
  assert.equal(treeArt.subagents.items[1].workspaceAttribution, 'exact')
})

test('workspaceDiff supports literal path filtering (including brackets) and empty paths fast-path', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { captureWorktreeTree, workspaceDiff } = await import('./snapshots.mjs')

  const dir = mkdtempSync(join(tmpdir(), 'replay-pathdiff-'))
  try {
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
    const git = args => spawnSync('git', [
      '-c', 'core.autocrlf=false',
      '-c', 'core.hooksPath=',
      '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Test',
      '-c', 'user.email=test@localhost',
      ...args
    ], { cwd: dir, encoding: 'utf8', stdio: 'pipe', env: cleanEnv })
    assert.equal(git(['init', '-q']).status, 0)
    writeFileSync(join(dir, 'a.txt'), 'a1\n')
    writeFileSync(join(dir, 'b.txt'), 'b1\n')
    writeFileSync(join(dir, '[id].txt'), 'id1\n')
    assert.equal(git(['add', '.']).status, 0)
    assert.equal(git(['commit', '-q', '-m', 'init']).status, 0)
    const startTree = captureWorktreeTree(dir)

    writeFileSync(join(dir, 'a.txt'), 'a2\n')
    writeFileSync(join(dir, 'b.txt'), 'b2\n')
    writeFileSync(join(dir, '[id].txt'), 'id2\n')
    const endTree = captureWorktreeTree(dir)

    const filtered = workspaceDiff(dir, { baseRef: startTree, tree: endTree, paths: ['a.txt', '[id].txt'] })
    assert.equal(filtered.hasChanges, true)
    assert.deepEqual(filtered.changedFiles.sort(), ['[id].txt', 'a.txt'])
    assert.doesNotMatch(filtered.patch, /b\.txt/)

    const emptyPaths = workspaceDiff(dir, { baseRef: startTree, tree: endTree, paths: [] })
    assert.equal(emptyPaths.hasChanges, false)
    assert.equal(emptyPaths.patch, '')

    const sameTree = workspaceDiff(dir, { baseRef: startTree, tree: startTree })
    assert.equal(sameTree.hasChanges, false)
    assert.equal(sameTree.patch, '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression: ~/, workspace-root/change, computeWindowOverlaps, root/ancestor writes, and path_filtered pipeline', async () => {
  const { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { analyzeToolWrites, computeWindowOverlaps, normalizeWorkspacePath, resolveWorkspaceAttribution, nullUsage } = await import('./tree.mjs')
  const { captureWorktreeTree, workspaceDiff } = await import('./snapshots.mjs')

  const cwd = resolve('/tmp/repo-root')
  // ~/ paths fail closed instead of being treated as literal repo-relative paths
  assert.equal(normalizeWorkspacePath('~/proj/a.js', cwd), null)
  assert.equal(normalizeWorkspacePath('~', cwd), null)
  assert.equal(analyzeToolWrites([
    { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: '~/proj/a.js' }) } }
  ], { cwd }).writeActivity, 'opaque')

  // workspace-root/change fails closed only when host is set or cwd actually changes
  assert.equal(analyzeToolWrites([
    { type: 'workspace-root/change', data: { cwd } },
    { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.js' }) } }
  ], { cwd }).writeActivity, 'structured')
  assert.equal(analyzeToolWrites([
    { type: 'workspace-root/change', data: { cwd: '/tmp/other-root' } },
    { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.js' }) } }
  ], { cwd }).writeActivity, 'opaque')
  assert.equal(analyzeToolWrites([
    { type: 'workspace-root/change', data: { cwd, host: { id: 'remote', cwd } } },
    { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.js' }) } }
  ], { cwd }).writeActivity, 'opaque')

  // Tree-internal delegation tools stay read_only; session_send_message fails closed to opaque
  assert.equal(analyzeToolWrites([
    { type: 'tool/call', data: { name: 'subagent', arguments: '{}' } },
    { type: 'tool/call', data: { name: 'subagent_fork', arguments: '{}' } },
    { type: 'tool/call', data: { name: 'send_message', arguments: '{}' } },
    { type: 'tool/call', data: { name: 'interrupt_agent', arguments: '{}' } }
  ], { cwd }).writeActivity, 'read_only')
  const extMsg = analyzeToolWrites([
    { type: 'tool/call', data: { name: 'session_send_message', arguments: '{}' } }
  ], { cwd })
  assert.equal(extMsg.writeActivity, 'opaque')
  assert.deepEqual(extMsg.opaqueTools, ['session_send_message'])

  // Symlinked header.cwd matches realpath in workspace-root/change without false opaque
  const symParent = mkdtempSync(join(tmpdir(), 'replay-sym-'))
  try {
    const realDir = join(symParent, 'real-root')
    mkdirSync(realDir)
    const canonicalRealDir = (realpathSync.native ?? realpathSync)(realDir)
    const linkPath = join(symParent, 'link-root')
    symlinkSync(canonicalRealDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(analyzeToolWrites([
      { type: 'workspace-root/change', data: { cwd: canonicalRealDir } },
      { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.js' }) } }
    ], { cwd: linkPath }).writeActivity, 'structured')
  } finally {
    rmSync(symParent, { recursive: true, force: true })
  }

  // computeWindowOverlaps: reactivation gap [1,2]+[5,6] vs [3,4], unclosed span, lineage separation, catalog-only peer
  const t1 = '1'.repeat(40)
  const t2 = '2'.repeat(40)
  const emptySummary = { steps: 1, modelCalls: 1, attemptsWithoutMessage: 0, toolCalls: 1, toolErrors: 0, usage: nullUsage() }
  const recs = [
    { id: 'a', parentId: 'root', depth: 1, hasLog: true, writeActivity: 'structured', touchedPaths: ['a.txt'], startTree: t1, endTree: t2, firstStartTick: 1, lastEndTick: 6, spans: [{ startTick: 1, endTick: 2 }, { startTick: 5, endTick: 6 }], summary: emptySummary },
    { id: 'b', parentId: 'root', depth: 1, hasLog: true, writeActivity: 'opaque', opaqueTools: ['bash'], startTree: t1, endTree: t2, firstStartTick: 3, lastEndTick: 4, spans: [{ startTick: 3, endTick: 4 }], summary: emptySummary },
    { id: 'child-of-a', parentId: 'a', depth: 2, hasLog: true, writeActivity: 'structured', touchedPaths: ['c.txt'], startTree: t1, endTree: t2, firstStartTick: 1, lastEndTick: 2, spans: [{ startTick: 1, endTick: 2 }], summary: emptySummary },
    { id: 'cat', parentId: 'root', depth: 1, hasLog: false, writeActivity: 'unknown', touchedPaths: [], startTree: null, endTree: null, firstStartTick: null, lastEndTick: null, spans: [], summary: emptySummary }
  ]
  const isAncestor = (cand, target) => cand === 'a' && target === 'child-of-a'
  computeWindowOverlaps(recs, { finalTick: 7, isAncestor })
  assert.equal(recs[0].windowOverlappedIds.has('b'), true) // reactivation window spans [3,4]
  assert.equal(recs[0].windowOverlappedIds.has('child-of-a'), false) // lineage excluded from concurrentWriters
  assert.equal(recs[0].lineageOverlappedIds.has('child-of-a'), true) // lineage tracked for attribution
  assert.equal(recs[0].windowOverlappedIds.has('cat'), true) // catalog-only peer included conservatively
  assert.equal(recs[1].windowOverlappedIds.has('a'), false) // b's own [3,4] does not overlap a's spans
  assert.equal(recs[1].windowOverlappedIds.has('cat'), true)
  assert.equal(recs[3].windowOverlappedIds, null)
  assert.equal(recs[3].lineageOverlappedIds, null)

  // Depth-1 parent A with overlapping depth-2 descendant B never gets a false 'exact' diff
  const lineageOpaque = [
    { id: 'A', parentId: 'root', depth: 1, hasLog: true, writeActivity: 'structured', touchedPaths: ['a.txt'], startTree: t1, endTree: t2, firstStartTick: 1, lastEndTick: 10, spans: [{ startTick: 1, endTick: 10 }] },
    { id: 'B', parentId: 'A', depth: 2, hasLog: true, writeActivity: 'opaque', opaqueTools: ['bash'], startTree: t1, endTree: t2, firstStartTick: 2, lastEndTick: 6, spans: [{ startTick: 2, endTick: 6 }] }
  ]
  const isAofB = (cand, target) => cand === 'A' && target === 'B'
  computeWindowOverlaps(lineageOpaque, { finalTick: 11, isAncestor: isAofB })
  assert.equal(lineageOpaque[0].windowOverlappedIds.has('B'), false)
  assert.equal(lineageOpaque[0].lineageOverlappedIds.has('B'), true)
  const lineageOpaqueAtt = resolveWorkspaceAttribution(lineageOpaque)
  assert.equal(lineageOpaqueAtt[0].concurrentWriters, false)
  assert.equal(lineageOpaqueAtt[0].workspaceAttribution, 'ambiguous')

  const lineageDisjoint = [
    { id: 'A', parentId: 'root', depth: 1, hasLog: true, writeActivity: 'structured', touchedPaths: ['a.txt'], startTree: t1, endTree: t2, firstStartTick: 1, lastEndTick: 10, spans: [{ startTick: 1, endTick: 10 }] },
    { id: 'B', parentId: 'A', depth: 2, hasLog: true, writeActivity: 'structured', touchedPaths: ['b.txt'], startTree: t1, endTree: t2, firstStartTick: 2, lastEndTick: 6, spans: [{ startTick: 2, endTick: 6 }] }
  ]
  computeWindowOverlaps(lineageDisjoint, { finalTick: 11, isAncestor: isAofB })
  const lineageDisjointAtt = resolveWorkspaceAttribution(lineageDisjoint)
  assert.equal(lineageDisjointAtt[0].concurrentWriters, false)
  assert.equal(lineageDisjointAtt[0].workspaceAttribution, 'path_filtered')

  // Unclosed span extends winEnd to finalTick
  const unclosedRecs = [
    { id: 'u', parentId: 'root', depth: 1, hasLog: true, writeActivity: 'structured', touchedPaths: ['a.txt'], startTree: t1, endTree: null, firstStartTick: 1, lastEndTick: 2, spans: [{ startTick: 1, endTick: 2 }, { startTick: 3, endTick: 7, unclosed: true }] },
    { id: 'late', parentId: 'root', depth: 1, hasLog: true, writeActivity: 'opaque', opaqueTools: ['bash'], startTree: t1, endTree: t2, firstStartTick: 4, lastEndTick: 5, spans: [{ startTick: 4, endTick: 5 }] }
  ]
  computeWindowOverlaps(unclosedRecs, { finalTick: 7, isAncestor: () => false })
  assert.equal(unclosedRecs[0].windowOverlappedIds.has('late'), true)
  assert.equal(resolveWorkspaceAttribution(unclosedRecs)[0].workspaceAttribution, 'ambiguous')

  // Root-window write and lineage write prevent false exact attribution while keeping concurrentWriters scoped to peers
  const rootWriteAtt = resolveWorkspaceAttribution([
    {
      id: 'sub',
      parentId: 'root',
      depth: 1,
      hasLog: true,
      writeActivity: 'structured',
      touchedPaths: ['sub.txt'],
      startTree: t1,
      endTree: t2,
      windowOverlappedIds: new Set(),
      rootWindowWrite: { writeActivity: 'structured', touchedPaths: ['readme.md'] }
    },
    {
      id: 'sub-opaque-root',
      parentId: 'root',
      depth: 1,
      hasLog: true,
      writeActivity: 'structured',
      touchedPaths: ['sub.txt'],
      startTree: t1,
      endTree: t2,
      windowOverlappedIds: new Set(),
      rootWindowWrite: { writeActivity: 'opaque', opaqueTools: ['bash'] }
    },
    {
      id: 'nested',
      parentId: 'sub',
      depth: 2,
      hasLog: true,
      writeActivity: 'structured',
      touchedPaths: ['leaf.txt'],
      startTree: t1,
      endTree: t2,
      windowOverlappedIds: new Set(),
      lineageWriters: [{ writeActivity: 'opaque', opaqueTools: ['bash'] }]
    }
  ])
  assert.equal(rootWriteAtt[0].concurrentWriters, false)
  assert.equal(rootWriteAtt[0].workspaceAttribution, 'path_filtered')
  assert.equal(rootWriteAtt[1].concurrentWriters, false)
  assert.equal(rootWriteAtt[1].workspaceAttribution, 'ambiguous')
  assert.equal(rootWriteAtt[2].concurrentWriters, false)
  assert.equal(rootWriteAtt[2].workspaceAttribution, 'ambiguous')

  // End-to-end disjoint structured pipeline -> path_filtered real workspaceDiff
  const dir = mkdtempSync(join(tmpdir(), 'replay-e2e-attr-'))
  try {
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
    const git = args => spawnSync('git', [
      '-c', 'core.autocrlf=false',
      '-c', 'core.hooksPath=',
      '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Test',
      '-c', 'user.email=test@localhost',
      ...args
    ], { cwd: dir, encoding: 'utf8', stdio: 'pipe', env: cleanEnv })
    assert.equal(git(['init', '-q']).status, 0)
    writeFileSync(join(dir, 'a.txt'), 'a1\n')
    writeFileSync(join(dir, 'b.txt'), 'b1\n')
    assert.equal(git(['add', '.']).status, 0)
    assert.equal(git(['commit', '-q', '-m', 'init']).status, 0)
    const startTree = captureWorktreeTree(dir)
    writeFileSync(join(dir, 'a.txt'), 'a2\n')
    writeFileSync(join(dir, 'b.txt'), 'b2\n')
    const endTree = captureWorktreeTree(dir)

    const wA = analyzeToolWrites([{ type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'a.txt' }) } }], { cwd: dir })
    const wB = analyzeToolWrites([{ type: 'tool/call', data: { name: 'edit', arguments: JSON.stringify({ file_path: 'b.txt' }) } }], { cwd: dir })
    const pair = [
      { id: 'A', parentId: 'root', depth: 1, hasLog: true, ...wA, startTree, endTree, firstStartTick: 1, lastEndTick: 4, spans: [{ startTick: 1, endTick: 4 }] },
      { id: 'B', parentId: 'root', depth: 1, hasLog: true, ...wB, startTree, endTree, firstStartTick: 2, lastEndTick: 3, spans: [{ startTick: 2, endTick: 3 }] }
    ]
    computeWindowOverlaps(pair, { finalTick: 5, isAncestor: () => false })
    const att = resolveWorkspaceAttribution(pair)
    assert.equal(att[0].workspaceAttribution, 'path_filtered')
    assert.equal(att[0].concurrentWriters, false)
    const diffA = workspaceDiff(dir, { baseRef: att[0].startTree, tree: att[0].endTree, paths: att[0].touchedPaths })
    assert.deepEqual(diffA.changedFiles, ['a.txt'])
    assert.doesNotMatch(diffA.patch, /b\.txt/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restore avoids long snapshot remote refs, persists core.longpaths, handles spaces/deep paths, and preserves existing targets on EEXIST', async () => {
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { capture, restore, workspaceDiff } = await import('./snapshots.mjs')

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const runGit = (cwd, args) => spawnSync('git', [
    '-c', 'core.autocrlf=false',
    '-c', 'core.hooksPath=',
    '-c', 'core.longpaths=true',
    '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Test',
    '-c', 'user.email=test@localhost',
    ...args
  ], { cwd, encoding: 'utf8', stdio: 'pipe', env: cleanEnv })

  const base = mkdtempSync(join(tmpdir(), 'replay-longpath-'))
  try {
    const src = join(base, 'src')
    const store = join(base, 'store with space')
    mkdirSync(src)
    assert.equal(runGit(src, ['init', '-q']).status, 0)
    writeFileSync(join(src, 'a.txt'), 'v1\n')
    assert.equal(runGit(src, ['add', 'a.txt']).status, 0)
    assert.equal(runGit(src, ['commit', '-q', '-m', 'init']).status, 0)

    const header = { id: 'sess-longpath', createdAt: 1, cwd: src }
    const event = { seq: 7, type: 'step/end', data: { turn: 1, step: 1 } }
    const snap = capture(store, header, event)

    const bareLongpaths = runGit(store, ['--git-dir=' + join(store, 'snapshots.git'), 'config', '--local', '--bool', 'core.longpaths'])
    assert.equal(bareLongpaths.status, 0)
    assert.equal(bareLongpaths.stdout.trim(), 'true')

    // Deep parent (>160 chars) where old refs/remotes/origin/s-<64hex>-7.lock would exceed Windows MAX_PATH (260).
    let deepParent = base
    for (let i = 0; i < 6; i++) deepParent = join(deepParent, `segment-${i}-0123456789abcdef`)
    mkdirSync(deepParent, { recursive: true })
    const out = join(deepParent, 'arm')
    assert.ok(out.length > 160, `expected deep path > 160 chars, got ${out.length}`)

    const restored = restore(store, header, event, out)
    assert.equal(restored.commit, snap.commit)
    assert.equal(runGit(out, ['rev-parse', 'HEAD']).stdout.trim(), snap.commit)
    assert.equal(readFileSync(join(out, 'a.txt'), 'utf8'), 'v1\n')

    const refs = runGit(out, ['for-each-ref', '--format=%(refname)']).stdout.trim().split(/\r?\n/).filter(Boolean)
    assert.deepEqual(refs, ['refs/heads/replay'])
    assert.equal(runGit(out, ['remote']).stdout.trim(), '')
    assert.equal(runGit(out, ['config', '--local', '--bool', 'core.longpaths']).stdout.trim(), 'true')
    assert.equal(existsSync(join(out, '.git', 'FETCH_HEAD')), false)

    // Existing target directory must fail with EEXIST without deleting its contents.
    const existing = join(base, 'existing-dir')
    mkdirSync(existing)
    const sentinel = join(existing, 'keep.txt')
    writeFileSync(sentinel, 'do-not-delete\n')
    assert.throws(() => restore(store, header, event, existing), err => err && err.code === 'EEXIST')
    assert.equal(readFileSync(sentinel, 'utf8'), 'do-not-delete\n')

    // workspaceDiff against restored checkout remains accurate.
    writeFileSync(join(out, 'a.txt'), 'v2\n')
    const diff = workspaceDiff(out, { baseRef: snap.tree, store })
    assert.equal(diff.hasChanges, true)
    assert.deepEqual(diff.changedFiles, ['a.txt'])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('project validation enforces lowercase, 32-char limit, no trailing dot, and rejects Windows reserved names', async () => {
  const { validateProjectName, validateTaskId, safeRecordFilename, resolveProjectsDir } = await import('./projects.mjs')

  assert.equal(validateProjectName('a'), 'a')
  assert.equal(validateProjectName('synth-multiagent_v0.2'), 'synth-multiagent_v0.2')
  assert.equal(validateProjectName('a'.repeat(32)), 'a'.repeat(32))
  assert.throws(() => validateProjectName('a'.repeat(33)), /Invalid project/)
  assert.throws(() => validateProjectName('UpperCase'), /Invalid project/)
  assert.throws(() => validateProjectName('trailing.'), /Invalid project/)
  assert.throws(() => validateProjectName('.leading'), /Invalid project/)
  for (const reserved of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9', 'con.txt', 'nul.1']) {
    assert.throws(() => validateProjectName(reserved), /Invalid project/, `expected ${reserved} to fail`)
  }

  assert.equal(validateTaskId('Task-01.a_b'), 'Task-01.a_b')
  assert.throws(() => validateTaskId(''), /Invalid task/)
  assert.throws(() => validateTaskId('a'.repeat(65)), /Invalid task/)

  assert.equal(safeRecordFilename('session-abc-123'), 'session-abc-123.json')
  assert.match(safeRecordFilename('con'), /^[a-f0-9]{32}\.json$/)
  assert.match(safeRecordFilename('bad/path:id'), /^[a-f0-9]{32}\.json$/)

  const prev = process.env.DSH_REPLAY_PROJECTS_DIR
  try {
    process.env.DSH_REPLAY_PROJECTS_DIR = 'relative/dir'
    assert.throws(() => resolveProjectsDir(), /absolute DSH_REPLAY_PROJECTS_DIR/)
    assert.throws(() => resolveProjectsDir({ DSH_REPLAY_PROJECTS_DIR: '/tmp/bad\0dir' }), /absolute DSH_REPLAY_PROJECTS_DIR/)
  } finally {
    if (prev === undefined) delete process.env.DSH_REPLAY_PROJECTS_DIR
    else process.env.DSH_REPLAY_PROJECTS_DIR = prev
  }
})

test('project records support atomic writes, root/subagent lookup, bounded corruptFiles, and list action', async () => {
  const { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const {
    findProjectSession,
    listProjects,
    readProjectRecords,
    writeProjectRecord
  } = await import('./projects.mjs')
  const { invoke, parseArgs, validateInput } = await import('./cli.mjs')

  const base = mkdtempSync(join(tmpdir(), 'replay-projects-test-'))
  const prevProjectsDir = process.env.DSH_REPLAY_PROJECTS_DIR
  try {
    const projectsDir = join(base, 'projects')
    process.env.DSH_REPLAY_PROJECTS_DIR = projectsDir

    // Missing projectsDir returns empty array (not error)
    const emptyList = invoke({ action: 'list' })
    assert.equal(emptyList.action, 'list')
    assert.deepEqual(emptyList.projects, [])

    // Missing named project throws explicit error
    assert.throws(() => invoke({ action: 'list', project: 'missing-proj' }), /Project not found: missing-proj/)

    // CLI parsing & validation rules
    assert.throws(() => validateInput(parseArgs(['list', '--task', 't1'])), /requires "project"/)
    assert.throws(() => validateInput(parseArgs(['record', 'hello', '--task', 't1'])), /requires "project"/)
    assert.throws(() => validateInput(parseArgs(['recorder', '--out', 'p.yml', '--project', 'demo'])), /Unsupported option project/)
    const parsedRec = validateInput(parseArgs(['record', 'hello', '--project', 'synth-speed', '--task', 'speed-01']))
    assert.equal(parsedRec.options.project, 'synth-speed')
    assert.equal(parsedRec.options.task, 'speed-01')

    const customStore = join(base, 'custom-store')
    const rec1 = {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      action: 'record',
      project: 'synth-speed',
      task: 'speed-02',
      id: 'session-root-2',
      store: customStore,
      root: join(base, 'repo'),
      status: 'completed',
      reason: 'completed',
      finalText: 'secret-output-snippet',
      checkpoints: [{ seq: 1, type: 'step/start', turn: 1, step: 1 }],
      subagentCheckpoints: [{ id: 'session-sub-2', parentSession: 'session-root-2', depth: 1, seq: 1 }],
      missingCheckpoints: [{ id: 'session-sub-miss', seq: 2, error: 'ignored' }],
      startedAt: '2026-12-23T02:00:00.000Z',
      finishedAt: '2026-12-23T02:00:10.000Z'
    }
    const rec2 = {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      action: 'record',
      project: 'synth-speed',
      task: 'speed-01',
      id: 'session-root-1',
      store: customStore,
      root: join(base, 'repo'),
      status: 'completed',
      reason: 'completed',
      finalText: 'first-output',
      checkpoints: [{ seq: 1, type: 'step/start', turn: 1, step: 1 }, { seq: 4, type: 'step/end', turn: 1, step: 1 }],
      missingCheckpoints: [],
      startedAt: '2026-12-23T01:00:00.000Z',
      finishedAt: '2026-12-23T01:00:05.000Z'
    }

    const file1 = writeProjectRecord('synth-speed', rec1, projectsDir)
    const file2 = writeProjectRecord('synth-speed', rec2, projectsDir)
    if (process.platform !== 'win32') {
      assert.equal(statSync(file1).mode & 0o777, 0o600)
    }

    // Add hidden tmp file (must be ignored) + 3 corrupt files with bounded reasons + invalid project dir name (skipped)
    const recordsDir = join(projectsDir, 'synth-speed', 'records')
    writeFileSync(join(recordsDir, '.in-flight.tmp'), 'partial', 'utf8')
    writeFileSync(join(recordsDir, 'bad-json.json'), '<script>secret</script>', 'utf8')
    writeFileSync(join(recordsDir, 'bad-rec.json'), JSON.stringify({ schemaVersion: 1, action: 'inspect', id: 'x' }), 'utf8')
    writeFileSync(join(recordsDir, 'wrong-name.json'), JSON.stringify({ ...rec2, id: 'session-other' }), 'utf8')
    mkdirSync(join(projectsDir, 'InvalidUpperDir'), { recursive: true })

    // Unscoped list skips invalid dir names and reports valid recordingCount + corruptCount consistently
    const projectsRes = listProjects(projectsDir)
    assert.equal(projectsRes.projects.length, 1)
    assert.equal(projectsRes.projects[0].name, 'synth-speed')
    assert.equal(projectsRes.projects[0].recordingCount, 2)
    assert.equal(projectsRes.projects[0].corruptCount, 3)
    assert.equal(projectsRes.projects[0].latestRecordedAt, '2026-12-23T02:00:10.000Z')

    // Scoped list sorts by startedAt ascending, excludes finalText, reports bounded corruptFiles
    const listed = invoke({ action: 'list', project: 'synth-speed' })
    assert.equal(listed.count, 2)
    assert.deepEqual(listed.recordings.map(r => r.id), ['session-root-1', 'session-root-2'])
    assert.equal(listed.recordings[0].task, 'speed-01')
    assert.equal(listed.recordings[0].recordFile, file2)
    assert.equal('finalText' in listed.recordings[0], false)
    assert.equal(listed.recordings[1].subagentCheckpointCount, 1)
    assert.deepEqual(listed.corruptFiles, [
      { file: 'bad-json.json', reason: 'invalid_json' },
      { file: 'bad-rec.json', reason: 'invalid_record' },
      { file: 'wrong-name.json', reason: 'id_mismatch' }
    ])
    assert.equal(JSON.stringify(listed.corruptFiles).includes('<script>'), false)

    // Task filter
    const filtered = invoke({ action: 'list', project: 'synth-speed', task: 'speed-02' })
    assert.equal(filtered.count, 1)
    assert.equal(filtered.recordings[0].id, 'session-root-2')

    // Root and subagent membership lookups
    assert.equal(findProjectSession('synth-speed', 'session-root-2', projectsDir)?.role, 'root')
    assert.equal(findProjectSession('synth-speed', 'session-sub-2', projectsDir)?.role, 'subagent')
    assert.equal(findProjectSession('synth-speed', 'session-sub-2', projectsDir)?.record.store, customStore)
    assert.equal(findProjectSession('synth-speed', 'session-sub-miss', projectsDir)?.role, 'subagent')
    assert.equal(findProjectSession('synth-speed', 'session-unknown', projectsDir), null)

    const { records } = readProjectRecords('synth-speed', projectsDir)
    assert.equal(records.length, 2)
  } finally {
    if (prevProjectsDir === undefined) delete process.env.DSH_REPLAY_PROJECTS_DIR
    else process.env.DSH_REPLAY_PROJECTS_DIR = prevProjectsDir
    rmSync(base, { recursive: true, force: true })
  }
})

test('compare enforces verified project membership, resolves subagent store, uses project branches out, and adds missing-snapshot hint', async () => {
  const { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, sep } = await import('node:path')
  const { writeProjectRecord } = await import('./projects.mjs')
  const { invoke } = await import('./cli.mjs')

  const base = mkdtempSync(join(tmpdir(), 'replay-project-compare-'))
  const prevProjectsDir = process.env.DSH_REPLAY_PROJECTS_DIR
  const prevEnvStore = process.env.DSH_REPLAY_STORE
  try {
    const projectsDir = join(base, 'projects')
    process.env.DSH_REPLAY_PROJECTS_DIR = projectsDir
    delete process.env.DSH_REPLAY_STORE

    const customStore = join(base, 'custom-store')
    writeProjectRecord('proj-a', {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/replay',
      action: 'record',
      project: 'proj-a',
      id: 'session-root-a',
      store: customStore,
      root: join(base, 'repo'),
      status: 'completed',
      reason: 'completed',
      finalText: 'ok',
      checkpoints: [{ seq: 1, type: 'step/start', turn: 1, step: 1 }],
      subagentCheckpoints: [{ id: 'session-sub-a', parentSession: 'session-root-a', depth: 1, seq: 1 }],
      missingCheckpoints: [],
      startedAt: '2026-12-23T01:00:00.000Z',
      finishedAt: '2026-12-23T01:00:02.000Z'
    }, projectsDir)

    // Non-member fails closed
    assert.throws(
      () => invoke({ action: 'compare', id: 'session-other', project: 'proj-a', at: 1, inject: 'x' }),
      /Session session-other is not recorded in project proj-a/
    )

    // Subagent member resolves recorded customStore and puts default out under <projectDir>/branches/
    const seen = []
    const stubBranch = args => {
      seen.push(args)
      mkdirSync(args.explicitOut, { recursive: true })
      return {
        id: `child-${seen.length}`,
        parent: args.id,
        at: args.at,
        boundary: 'step/start',
        turn: 1,
        step: 1,
        cwd: args.explicitOut,
        store: args.store,
        status: 'completed',
        steps: 1,
        modelCalls: 1,
        toolCalls: 0,
        toolErrors: 0,
        durationMs: 10,
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 },
        finalText: 'ok',
        timing: { forkMs: 1, runMs: 9, totalMs: 10 }
      }
    }
    const stubDiffs = arms => arms.map(a => ({
      ...a,
      workspaceDiff: { tree: 't1', hasChanges: false, changedFiles: [], addedFiles: [], deletedFiles: [], stat: '', patch: '', patchTruncated: false }
    }))
    const stubCmp = arms => ({ baseline: arms[0].name, deltas: [] })

    const cmp = invoke(
      { action: 'compare', id: 'session-sub-a', project: 'proj-a', at: 1, inject: 'be brief' },
      { executeBranch: stubBranch, attachDiffs: stubDiffs, buildCmp: stubCmp, validatePatch: null }
    )
    assert.equal(cmp.project, 'proj-a')
    assert.equal(cmp.store, customStore)
    assert.ok(cmp.out.startsWith(join(projectsDir, 'proj-a', 'branches') + sep))
    assert.equal(existsSync(cmp.out), true)
    assert.equal(seen[0].store, customStore)
    assert.equal(cmp.arms[0].project, 'proj-a')
    assert.equal(cmp.arms[1].project, 'proj-a')

    // Missing snapshot without --project or --store adds helpful hint
    assert.throws(
      () => invoke(
        { action: 'compare', id: 'session-unscoped', at: 1, inject: 'x' },
        { executeBranch: () => { throw new Error('No Git snapshot for this event') }, attachDiffs: stubDiffs, buildCmp: stubCmp, validatePatch: null }
      ),
      /recorded under a project, pass --project <name> or --store <dir>/
    )

    // outside(root, canonicalPath(projectDir)) rejects nested and symlinked non-existent DSH_REPLAY_PROJECTS_DIR before spawning dsh
    const repo = join(base, 'git-repo')
    mkdirSync(repo, { recursive: true })
    const gitInit = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8' })
    assert.equal(gitInit.status, 0)
    writeFileSync(join(repo, 'a.txt'), 'hi\n', 'utf8')
    const prevCwd = process.cwd()
    try {
      process.chdir(repo)
      process.env.DSH_REPLAY_PROJECTS_DIR = join(repo, 'nested-projects')
      assert.throws(
        () => invoke({ action: 'record', prompt: 'hello', project: 'proj-a' }),
        /outside the source worktree/
      )
      const repoLink = join(base, 'repo-symlink')
      let linkCreated = false
      try {
        symlinkSync(repo, repoLink, process.platform === 'win32' ? 'junction' : 'dir')
        linkCreated = true
      } catch {
        // Skip symlink check if platform denies symlink creation.
      }
      if (linkCreated) {
        process.env.DSH_REPLAY_PROJECTS_DIR = join(repoLink, 'not-yet-created-projects')
        assert.throws(
          () => invoke({ action: 'record', prompt: 'hello', project: 'proj-a' }),
          /outside the source worktree/
        )
      }
    } finally {
      process.chdir(prevCwd)
    }
  } finally {
    if (prevProjectsDir === undefined) delete process.env.DSH_REPLAY_PROJECTS_DIR
    else process.env.DSH_REPLAY_PROJECTS_DIR = prevProjectsDir
    if (prevEnvStore === undefined) delete process.env.DSH_REPLAY_STORE
    else process.env.DSH_REPLAY_STORE = prevEnvStore
    rmSync(base, { recursive: true, force: true })
  }
})

test('record accepts model overrides, builds agent-default-model patch, parses per-session record_summary, and emits telemetry in recorder plugin', async () => {
  const { parseArgs, validateInput, buildPatch, parseRecordStderr } = await import('./cli.mjs')
  const { apply } = await import('./plugin.mjs')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  // 1. CLI validation accepts provider, model, reasoningEffort on record
  const rec = validateInput(parseArgs([
    'record', 'Solve task',
    '--provider', 'deepseek',
    '--model', 'deepseek-v4-pro',
    '--reasoning-effort', 'high'
  ]))
  assert.equal(rec.action, 'record')
  assert.equal(rec.options.provider, 'deepseek')
  assert.equal(rec.options.model, 'deepseek-v4-pro')
  assert.equal(rec.options.reasoningEffort, 'high')

  // 2. buildPatch merges account + modelOverride cleanly
  const accOnly = buildPatch('record', { action: 'recorder', root: '/r', store: '/s' }, true, null)
  assert.deepEqual(accOnly.find(p => p.id === 'agent-default-model')?.config, {
    provider: 'deepseek-account',
    model: 'deepseek-flash'
  })
  const modelOnly = buildPatch('record', { action: 'recorder', root: '/r', store: '/s' }, false, {
    provider: 'custom',
    model: 'my-model',
    reasoningEffort: 'low'
  })
  assert.equal(modelOnly.some(p => p.id === 'deepseek-account'), false)
  assert.deepEqual(modelOnly.find(p => p.id === 'agent-default-model')?.config, {
    provider: 'custom',
    model: 'my-model',
    reasoningEffort: 'low'
  })
  const combined = buildPatch('record', { action: 'recorder', root: '/r', store: '/s' }, true, {
    model: 'deepseek-v4-pro',
    reasoningEffort: 'medium'
  })
  assert.deepEqual(combined.find(p => p.id === 'agent-default-model')?.config, {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'medium'
  })
  for (const partial of [
    { model: 'fixture-v2' },
    { reasoningEffort: 'high' },
    { provider: 'custom' }
  ]) {
    const partialPatch = buildPatch('record', { action: 'recorder', root: '/r', store: '/s' }, false, partial)
    assert.equal(partialPatch.some(p => p.id === 'agent-default-model'), false)
    const pluginRow = partialPatch.find(p => Array.isArray(p.insert))?.insert?.find(i => i.id === 'dsh-rsi-replay-command')
    assert.deepEqual(pluginRow?.config?.modelOverride, partial)
  }

  // 3. parseRecordStderr filters by sessionId, picks last matching summary, and returns null when missing
  const stderrLines = [
    JSON.stringify({ replay: 'captured', id: 's-target', seq: 1, type: 'step/start', turn: 1, step: 1 }),
    JSON.stringify({
      replay: 'record_summary',
      id: 's-target',
      steps: 1,
      modelCalls: 1,
      attemptsWithoutMessage: 0,
      toolCalls: 1,
      toolErrors: 0,
      usage: { inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 1 },
      model: { provider: 'replay-offline', model: 'fixture' }
    }),
    JSON.stringify({
      replay: 'record_summary',
      id: 's-other',
      steps: 9,
      modelCalls: 9,
      attemptsWithoutMessage: 0,
      toolCalls: 9,
      toolErrors: 9,
      usage: { inputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 999, reasoningTokens: 0 },
      model: { provider: 'other', model: 'other' }
    }),
    JSON.stringify({
      replay: 'record_summary',
      id: 's-target',
      steps: 2,
      modelCalls: 2,
      attemptsWithoutMessage: 0,
      toolCalls: 1,
      toolErrors: 0,
      usage: { inputTokens: 25, cacheReadTokens: 4, cacheWriteTokens: 0, outputTokens: 12, reasoningTokens: 3 },
      model: { provider: 'replay-offline', model: 'fixture-v2' }
    }),
    'not-json-diagnostic-line'
  ].join('\n')

  const parsed = parseRecordStderr(stderrLines, 's-target')
  assert.equal(parsed.checkpoints.length, 1)
  assert.equal(parsed.summary.steps, 2)
  assert.equal(parsed.summary.modelCalls, 2)
  assert.equal(parsed.summary.usage.inputTokens, 25)
  assert.equal(parsed.summary.usage.outputTokens, 12)
  assert.equal(parsed.summary.usage.reasoningTokens, 3)
  assert.deepEqual(parsed.summary.model, { provider: 'replay-offline', model: 'fixture-v2' })

  const missingSummary = parseRecordStderr(
    JSON.stringify({ replay: 'captured', id: 's-target', seq: 1, type: 'step/start', turn: 1, step: 1 }),
    's-target'
  )
  assert.equal(missingSummary.summary, null)

  // 4. plugin recorder mode emits record_summary JSON lines on stderr
  const base = mkdtempSync(join(tmpdir(), 'dsh-replay-rec-sum-'))
  const logged = []
  const origErr = console.error
  console.error = (...args) => logged.push(args.join(' '))
  try {
    let handler = null
    const ctx = {
      on(ev, fn) { if (ev === 'session/event') handler = fn },
      get(name) {
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
        return null
      }
    }
    apply(ctx, { action: 'recorder', root: base, store: join(base, 'store') })
    assert.ok(handler, 'Expected session/event listener')

    const session = { id: 'sess-live', header: { cwd: base } }
    handler(session, { seq: 0, type: 'turn/start', data: { turn: 1 } })
    handler(session, { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } })
    handler(session, { seq: 2, type: 'assistant/message', data: { usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 5 } } })
    handler(session, { seq: 3, type: 'step/end', data: { turn: 1, step: 1 } })
    handler(session, { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    const summaries = logged
      .map(line => { try { return JSON.parse(line) } catch { return null } })
      .filter(obj => obj?.replay === 'record_summary')
    assert.ok(summaries.length >= 2)
    const last = summaries.at(-1)
    assert.equal(last.id, 'sess-live')
    assert.equal(last.steps, 1)
    assert.equal(last.modelCalls, 1)
    assert.deepEqual(last.usage, { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 5 })
    assert.deepEqual(last.model, { provider: 'deepseek-account', model: 'deepseek-flash' })

    // 5. Partial modelOverride merges onto agentDefaultModel.currentSelection() without clobbering provider
    logged.length = 0
    let overrideHandler = null
    const baseSvc = { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) }
    const overrideCtx = {
      on(ev, fn) { if (ev === 'session/event') overrideHandler = fn },
      get(name) { return name === 'agentDefaultModel' ? baseSvc : null }
    }
    apply(overrideCtx, {
      action: 'recorder',
      root: base,
      store: join(base, 'store'),
      modelOverride: { model: 'fixture-v2', reasoningEffort: 'low' }
    })
    assert.deepEqual(baseSvc.currentSelection(), {
      provider: 'deepseek-account',
      model: 'fixture-v2',
      reasoningEffort: 'low'
    })
    overrideHandler({ id: 'sess-ovr', header: { cwd: base } }, { seq: 0, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    const ovrSummaries = logged
      .map(line => { try { return JSON.parse(line) } catch { return null } })
      .filter(obj => obj?.replay === 'record_summary' && obj.id === 'sess-ovr')
    assert.equal(ovrSummaries.length, 1)
    assert.deepEqual(ovrSummaries[0].model, {
      provider: 'deepseek-account',
      model: 'fixture-v2',
      reasoningEffort: 'low'
    })

    // 5b. Route-changing partial --model drops inherited reasoningEffort from previous route
    const routeSvc = { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' }) }
    apply({
      on() {},
      get(name) { return name === 'agentDefaultModel' ? routeSvc : null }
    }, {
      action: 'recorder',
      root: base,
      store: join(base, 'store'),
      modelOverride: { model: 'deepseek-chat' }
    })
    assert.deepEqual(routeSvc.currentSelection(), {
      provider: 'deepseek-official',
      model: 'deepseek-chat'
    })

    // 5c. Same-route partial --reasoning-effort preserves provider & model
    const effortSvc = { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'low' }) }
    apply({
      on() {},
      get(name) { return name === 'agentDefaultModel' ? effortSvc : null }
    }, {
      action: 'recorder',
      root: base,
      store: join(base, 'store'),
      modelOverride: { reasoningEffort: 'high' }
    })
    assert.deepEqual(effortSvc.currentSelection(), {
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high'
    })

    // 5d. Deferred ctx.inject(['agentDefaultModel'], ...) wraps service registered after apply()
    let injectCb = null
    const deferredSvc = { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' }) }
    apply({
      on() {},
      get() { return null },
      inject(deps, fn) { if (deps.includes('agentDefaultModel')) injectCb = fn }
    }, {
      action: 'recorder',
      root: base,
      store: join(base, 'store'),
      modelOverride: { model: 'deepseek-chat' }
    })
    assert.ok(injectCb, 'Expected ctx.inject registration for agentDefaultModel')
    injectCb({ get: name => (name === 'agentDefaultModel' ? deferredSvc : null) })
    assert.deepEqual(deferredSvc.currentSelection(), {
      provider: 'deepseek-official',
      model: 'deepseek-chat'
    })
  } finally {
    console.error = origErr
    rmSync(base, { recursive: true, force: true })
  }
})

test('diagnostic & detailed projections redact secrets, omit hidden reasoning, enforce UTF-8 byte boundaries, and persist blobs', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const {
    buildToolCallIndex,
    collectEnvSecrets,
    filterTraceEvents,
    projectDiagnosticEvent,
    redactText,
    redactValue,
    truncateUtf8Head
  } = await import('./diagnostics.mjs')
  const { parseArgs, validateInput } = await import('./cli.mjs')

  // 1. Exact UTF-8 multi-byte truncation boundaries (3-byte CJK + 4-byte emoji): N-1, N, N+1 with zero U+FFFD
  const utf8Sample = 'A中文🧪B' // 'A'(1) + '中'(3) + '文'(3) + '🧪'(4) + 'B'(1) = 12 bytes
  assert.deepEqual(truncateUtf8Head(utf8Sample, 12), { text: 'A中文🧪B', truncated: false, originalBytes: 12 })
  assert.deepEqual(truncateUtf8Head(utf8Sample, 11), { text: 'A中文🧪', truncated: true, originalBytes: 12 })
  assert.deepEqual(truncateUtf8Head(utf8Sample, 10), { text: 'A中文', truncated: true, originalBytes: 12 })
  assert.deepEqual(truncateUtf8Head(utf8Sample, 7), { text: 'A中文', truncated: true, originalBytes: 12 })
  assert.deepEqual(truncateUtf8Head(utf8Sample, 6), { text: 'A中', truncated: true, originalBytes: 12 })
  assert.deepEqual(truncateUtf8Head(utf8Sample, 3), { text: 'A', truncated: true, originalBytes: 12 })
  for (let b = 1; b <= 13; b++) {
    assert.equal(truncateUtf8Head(utf8Sample, b).text.includes('\uFFFD'), false, `corrupted UTF-8 at boundary ${b}`)
  }

  // 2. Env secret extraction + structured and inline redaction
  const fakeEnv = {
    CUSTOM_API_KEY: 'super-secret-value-12345',
    SHORT_TOKEN: 'tiny',
    APPROVAL_AUTH: 'read-only',
    PUBLIC_PATH: '/usr/local/bin/very-long-benign-path'
  }
  const envSecrets = collectEnvSecrets(fakeEnv)
  assert.deepEqual(envSecrets, ['super-secret-value-12345'])
  const leaked = 'Header Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 key=sk-abcdefghijklmnopqrstuvwxyz12345 env=super-secret-value-12345 path=/usr/local/bin/very-long-benign-path'
  const cleaned = redactText(leaked, envSecrets)
  assert.equal(cleaned.includes('eyJhbGci'), false)
  assert.equal(cleaned.includes('sk-abcdef'), false)
  assert.equal(cleaned.includes('super-secret-value-12345'), false)
  assert.equal(cleaned.includes('/usr/local/bin/very-long-benign-path'), true)

  const redactedObj = redactValue({
    sql: 'SELECT * FROM orders WHERE note != "super-secret-value-12345"',
    apiKey: 'plain-key-value',
    nested: { client_secret: 'abc', limit: 10 }
  }, envSecrets)
  assert.equal(redactedObj.apiKey, '[REDACTED]')
  assert.equal(redactedObj.nested.client_secret, '[REDACTED]')
  assert.equal(redactedObj.nested.limit, 10)
  assert.match(redactedObj.sql, /\[REDACTED:ENV\]/)
  assert.equal(
    redactText('{"api_key": "my-secret-val", "password": "super-secret-pass"}', envSecrets),
    '{"api_key": "[REDACTED]", "password": "[REDACTED]"}'
  )

  // 3. Summary vs Diagnostic vs Detailed + Blob persistence + Slice filtering (>= 2 tools, >= 2 steps)
  const blobDir = mkdtempSync(join(tmpdir(), 'dsh-replay-blobs-'))
  try {
    const bigSql = 'SELECT ' + 'col_x, '.repeat(30) + '1 FROM orders -- token=sk-1234567890abcdefghijklmnop'
    const syntheticEvents = [
      { seq: 0, type: 'turn/start', data: { turn: 1, tools: [{ name: 'readonly-sql' }, { name: 'read' }] } },
      { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: 2, type: 'user/message', data: { turn: 1, step: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Run revenue query' }] } },
      {
        seq: 3,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          model: 'deepseek-flash',
          stopReason: 'tool-calls',
          usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 15 },
          content: [
            { type: 'reasoning', text: 'SECRET_CHAIN_OF_THOUGHT_MUST_NEVER_LEAK' },
            { type: 'text', text: 'Checking schema and running query.' },
            { type: 'tool-call', id: 'call-sql-1', name: 'readonly-sql' }
          ]
        }
      },
      { seq: 4, type: 'tool/call', data: { turn: 1, step: 1, id: 'call-sql-1', name: 'readonly-sql', arguments: JSON.stringify({ query: bigSql, api_key: 'must-hide' }) } },
      { seq: 5, type: 'tool/result', data: { turn: 1, step: 1, toolCallId: 'call-sql-1', exitCode: 1, error: { code: 'SQLITE_ERROR', detail: 'no such column: col_x' }, message: { isError: true, content: [{ type: 'text', text: 'Error: no such column col_x (Bearer abcdefghijklmnopqrstuvwxyz1234)' }] } } },
      { seq: 6, type: 'step/end', data: { turn: 1, step: 1 } },
      { seq: 7, type: 'step/start', data: { turn: 1, step: 2 } },
      { seq: 8, type: 'tool/call', data: { turn: 1, step: 2, id: 'call-read-2', name: 'read', arguments: JSON.stringify({ file_path: 'schema.sql' }) } },
      { seq: 9, type: 'tool/result', data: { turn: 1, step: 2, toolCallId: 'call-read-2', message: { isError: false, content: [{ type: 'text', text: 'CREATE TABLE orders (id INT);' }, { type: 'image', data: 'AAAA' }] } } },
      { seq: 10, type: 'compaction', data: { turn: 1, step: 2, beforeTokens: 4000, afterTokens: 900, summary: 'Compacted step 1' } }
    ]

    const idx = buildToolCallIndex(syntheticEvents)

    // Summary never leaks args or structured result
    const sumCall = projectDiagnosticEvent(syntheticEvents[4], { detail: 'summary', showText: true, toolCallIndex: idx })
    assert.equal(sumCall.args, undefined)
    assert.equal(sumCall.toolCallId, undefined)

    // Diagnostic redacts secrets, omits reasoning, bounds large args, and writes redacted blob
    const diagMsg = projectDiagnosticEvent(syntheticEvents[3], { detail: 'diagnostic', envSecrets, toolCallIndex: idx })
    assert.equal(diagMsg.text, 'Checking schema and running query.')
    assert.equal(JSON.stringify(diagMsg).includes('SECRET_CHAIN_OF_THOUGHT'), false)
    assert.equal(diagMsg.usage, undefined)

    const diagCall = projectDiagnosticEvent(syntheticEvents[4], {
      detail: 'diagnostic',
      maxPayloadBytes: 96,
      blobDir,
      envSecrets,
      toolCallIndex: idx
    })
    assert.equal(diagCall.toolCallId, 'call-sql-1')
    assert.equal(diagCall.argsTruncated, true)
    assert.ok(diagCall.argsOriginalBytes > 96)
    assert.match(diagCall.argsBlobRef, /^[a-f0-9]{64}\.txt$/)
    const blobContent = readFileSync(join(blobDir, diagCall.argsBlobRef), 'utf8')
    assert.equal(blobContent.includes('sk-123456'), false)
    assert.equal(blobContent.includes('must-hide'), false)
    assert.equal(blobContent.includes('[REDACTED]'), true)

    const diagRes = projectDiagnosticEvent(syntheticEvents[5], { detail: 'diagnostic', envSecrets, toolCallIndex: idx })
    assert.equal(diagRes.tool, 'readonly-sql')
    assert.equal(diagRes.toolCallId, 'call-sql-1')
    assert.equal(diagRes.failed, true)
    assert.equal(diagRes.result.exitCode, 1)
    assert.deepEqual(diagRes.result.structured, { code: 'SQLITE_ERROR', detail: 'no such column: col_x' })
    assert.equal(diagRes.result.text.includes('abcdefghijklmnopqrstuvwxyz1234'), false)

    // Detailed adds usage, toolDefinitions, compaction, and binary part omission markers while still stripping reasoning
    const detStart = projectDiagnosticEvent(syntheticEvents[0], { detail: 'detailed', envSecrets, toolCallIndex: idx })
    assert.deepEqual(detStart.toolDefinitions, ['readonly-sql', 'read'])
    const detMsg = projectDiagnosticEvent(syntheticEvents[3], { detail: 'detailed', envSecrets, toolCallIndex: idx })
    assert.equal(detMsg.model, 'deepseek-flash')
    assert.equal(detMsg.usage.reasoningTokens, 15)
    assert.equal(JSON.stringify(detMsg).includes('SECRET_CHAIN_OF_THOUGHT'), false)
    const detReadRes = projectDiagnosticEvent(syntheticEvents[9], { detail: 'detailed', envSecrets, toolCallIndex: idx })
    assert.deepEqual(detReadRes.result.parts, [{ type: 'image', omittedBinary: true }])
    const detCompact = projectDiagnosticEvent(syntheticEvents[10], { detail: 'detailed', envSecrets, toolCallIndex: idx })
    assert.deepEqual(detCompact.compaction, { beforeTokens: 4000, afterTokens: 900, summary: 'Compacted step 1' })

    // Slice filters: failedOnly pairs failed result with its tool/call; tools filter keeps only matching tool pairs; stepRange filters step
    const failedSlice = filterTraceEvents(syntheticEvents, { failedOnly: true })
    assert.deepEqual(failedSlice.map(e => e.seq), [4, 5])
    const readToolSlice = filterTraceEvents(syntheticEvents, { tools: ['read'] })
    assert.deepEqual(readToolSlice.map(e => e.seq), [8, 9])
    const step2Slice = filterTraceEvents(syntheticEvents, { stepRange: [2, 2] })
    assert.deepEqual(step2Slice.map(e => e.seq), [7, 8, 9, 10])
    const emptyCombined = filterTraceEvents(syntheticEvents, { stepRange: [2, 2], failedOnly: true })
    assert.deepEqual(emptyCombined, [])

    // CLI option parsing and conflict validation
    const parsedInspect = validateInput(parseArgs([
      'inspect', '--id', 's-1', '--detail', 'diagnostic',
      '--step-from', '1', '--step-to', '3',
      '--tools', 'readonly-sql,read', '--failed-only',
      '--subagent', 'sub-1', '--max-payload-bytes', '512'
    ]))
    assert.equal(parsedInspect.options.detail, 'diagnostic')
    assert.deepEqual(parsedInspect.options.stepRange, [1, 3])
    assert.deepEqual(parsedInspect.options.tools, ['readonly-sql', 'read'])
    assert.equal(parsedInspect.options.failedOnly, true)
    assert.equal(parsedInspect.options.subagentId, 'sub-1')
    assert.equal(parsedInspect.options.maxPayloadBytes, 512)

    assert.throws(() => validateInput({ action: 'inspect', id: 's-1', detail: 'raw' }), /Invalid detail/)
    assert.throws(() => validateInput({ action: 'inspect', id: 's-1', step: 1, stepFrom: 1 }), /Cannot combine/)
    assert.throws(() => validateInput({ action: 'inspect', id: 's-1', stepFrom: 4, stepTo: 2 }), /stepFrom cannot exceed stepTo/)
    assert.throws(() => validateInput({ action: 'inspect', id: 's-1', tools: [] }), /Invalid value for tools/)
    assert.throws(() => validateInput({ action: 'inspect', id: 's-1', maxPayloadBytes: 32 }), /maxPayloadBytes/)
    assert.throws(() => validateInput({ action: 'inspect', id: 's-1', subagent: 'a', subagentId: 'b' }), /not both/)
  } finally {
    rmSync(blobDir, { recursive: true, force: true })
  }
})

test('Increment B (B1, B2, B4): balanced_block scheduling, explicit baselineMissing, and CLI options', async () => {
  const { buildExecutionOrder, parseArgs, validateInput, invoke } = await import('./cli.mjs')
  const { buildComparison } = await import('./compare.mjs')

  // B4: default fixed order unchanged; CLI parses --order-policy and --order-seed; rejects invalid values
  const parsedFixed = validateInput(parseArgs([
    'compare', '--id', 's-1', '--turn', '1', '--name', 'cand', '--system', 'Keep short'
  ]))
  assert.equal(parsedFixed.options.orderPolicy, undefined)
  assert.equal(parsedFixed.options.orderSeed, undefined)

  const parsedBalanced = validateInput(parseArgs([
    'compare', '--id', 's-1', '--turn', '1', '--repeats', '4',
    '--order-policy', 'balanced_block', '--order-seed', 'seed-42',
    '--name', 'cand', '--system', 'Keep short'
  ]))
  assert.equal(parsedBalanced.options.orderPolicy, 'balanced_block')
  assert.equal(parsedBalanced.options.orderSeed, 'seed-42')
  assert.throws(() => validateInput({
    action: 'compare', id: 's-1', turn: 1, name: 'cand', system: 'x', orderPolicy: 'random'
  }), /Invalid orderPolicy/)
  assert.throws(() => validateInput({
    action: 'compare', id: 's-1', turn: 1, name: 'cand', system: 'x', orderSeed: '   '
  }), /Invalid value for orderSeed/)

  // B1: K=2, R=4 AB/BA balanced counts & determinism
  const arms2x4 = [
    { name: 'baseline-1', group: 'baseline', repeat: 1 },
    { name: 'baseline-2', group: 'baseline', repeat: 2 },
    { name: 'baseline-3', group: 'baseline', repeat: 3 },
    { name: 'baseline-4', group: 'baseline', repeat: 4 },
    { name: 'cand-1', group: 'cand', repeat: 1 },
    { name: 'cand-2', group: 'cand', repeat: 2 },
    { name: 'cand-3', group: 'cand', repeat: 3 },
    { name: 'cand-4', group: 'cand', repeat: 4 }
  ]
  const fixedOrder = buildExecutionOrder(arms2x4, { orderPolicy: 'fixed' })
  assert.deepEqual(fixedOrder.map(i => arms2x4[i].name), [
    'baseline-1', 'cand-1', 'baseline-2', 'cand-2', 'baseline-3', 'cand-3', 'baseline-4', 'cand-4'
  ])
  const balA = buildExecutionOrder(arms2x4, { orderPolicy: 'balanced_block', orderSeed: 'exp-1:t1' })
  const balB = buildExecutionOrder(arms2x4, { orderPolicy: 'balanced_block', orderSeed: 'exp-1:t1' })
  assert.deepEqual(balA, balB)
  const firstSlots2 = [0, 2, 4, 6].map(pos => arms2x4[balA[pos]].group)
  assert.equal(firstSlots2.filter(g => g === 'baseline').length, 2)
  assert.equal(firstSlots2.filter(g => g === 'cand').length, 2)

  // B1: K=3, R=3 cyclic rotation puts every group in every slot exactly once
  const arms3x3 = ['baseline', 'a', 'b'].flatMap(g => [1, 2, 3].map(r => ({ name: `${g}-${r}`, group: g, repeat: r })))
  const bal3 = buildExecutionOrder(arms3x3, { orderPolicy: 'balanced_block', orderSeed: 'exp-3:t1' })
  for (const g of ['baseline', 'a', 'b']) {
    for (const slot of [0, 1, 2]) {
      const count = [0, 1, 2].filter(b => arms3x3[bal3[b * 3 + slot]].group === g).length
      assert.equal(count, 1, `Expected group ${g} in slot ${slot} exactly once`)
    }
  }

  // B1 + B2 via invoke('compare') with mocked executeBranch / attachDiffs
  const mockResult = (name) => ({
    id: name,
    cwd: '/tmp/fake',
    status: 'completed',
    finalText: 'ok',
    steps: 1,
    modelCalls: 1,
    toolCalls: 0,
    toolErrors: 0,
    durationMs: 10,
    usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 0 },
    timing: { forkMs: 1, runMs: 10 }
  })
  const mockDiff = () => ({ changedFiles: [], addedFiles: [], deletedFiles: [], tree: 't1' })
  const fullOut = invoke({
    action: 'compare',
    id: 's-1',
    turn: 1,
    repeats: 4,
    orderPolicy: 'balanced_block',
    orderSeed: 'det-seed',
    variants: [{ name: 'baseline' }, { name: 'cand', system: 'Short' }]
  }, {
    executeBranch: ({ variant }) => mockResult(variant ? 'cand' : 'baseline'),
    attachDiffs: arms => arms.map(a => ({ ...a, workspaceDiff: mockDiff() })),
    buildCmp: (arms, opts) => buildComparison(arms, {
      ...opts,
      compareFs: () => ({ sameWorkspace: true, filesDifferent: [], patch: '', patchTruncated: false })
    }),
    validatePatch: null
  })
  assert.equal(fullOut.scheduling.orderPolicy, 'balanced_block')
  assert.equal(fullOut.scheduling.blockBalanceComplete, true)
  assert.equal(fullOut.scheduling.baselineGroup, 'baseline')
  assert.equal(fullOut.arms[0].group, 'baseline') // logical display order preserved
  assert.equal(fullOut.arms[0].role, 'baseline')
  assert.equal(fullOut.arms[4].role, 'treatment')
  assert.equal(fullOut.arms[0].pairKey, 's-1:1')
  assert.equal(fullOut.arms[4].pairKey, 's-1:1')
  assert.equal(fullOut.comparison.baselineMissing, undefined)

  // B2: when baseline fails before completing, treatment is NEVER promoted to baseline
  const missingRes = buildComparison([
    { name: 'cand-1', group: 'cand', role: 'treatment', result: mockResult('cand-1'), workspaceDiff: mockDiff() },
    { name: 'cand-2', group: 'cand', role: 'treatment', result: mockResult('cand-2'), workspaceDiff: mockDiff() }
  ], {
    baselineGroup: 'baseline',
    compareFs: () => ({ sameWorkspace: true, filesDifferent: [], patch: '', patchTruncated: false })
  })
  assert.equal(missingRes.baseline, 'baseline')
  assert.equal(missingRes.baselineMissing, true)
  assert.deepEqual(missingRes.deltas, [])
})


