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

  const pct = buildWin32CmdInvocation(desktopCmd, ['--patch', 'C:\\tmp\\100%ok\\p.yml'])
  assert.equal(
    pct.args[3],
    '""C:\\Users\\arcfi\\AppData\\Local\\Programs\\DeepSeek Harness\\dsh.cmd" "--patch" "C:\\tmp\\100"^%"ok\\p.yml""'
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





