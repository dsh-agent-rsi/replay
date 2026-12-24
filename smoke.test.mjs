import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoDir = fileURLToPath(new URL('.', import.meta.url))
const cliPath = join(repoDir, 'cli.mjs')
const fixturePath = join(repoDir, 'fixture.mjs').replaceAll('\\', '/')
const streamPath = join(repoDir, 'test-stream.mjs').replaceAll('\\', '/')

function cleanEnv(extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k) && k !== 'DSH_REPLAY_STORE' && k !== 'DSH_REPLAY_COMMAND')
  )
  return { ...env, ...extra }
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false', ...args], {
    cwd, encoding: 'utf8', env: cleanEnv({
      GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@localhost', GIT_COMMITTER_EMAIL: 'test@localhost'
    })
  })
}

const isWin = process.platform === 'win32'

function runCli(args, { cwd, env, input, bin } = {}) {
  const cmd = bin || process.execPath
  const cmdArgs = bin ? args : [cliPath, ...args]
  return spawnSync(cmd, cmdArgs, {
    cwd, env: cleanEnv(env), input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    ...(bin && isWin && { shell: true })
  })
}

function runDsh(args, { cwd, env } = {}) {
  return spawnSync('dsh', args, {
    cwd, env: cleanEnv(env), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    ...(isWin && { shell: true })
  })
}

function runNpm(args, { cwd, env } = {}) {
  return execFileSync('npm', args, {
    cwd, encoding: 'utf8', env: cleanEnv(env),
    ...(isWin && { shell: true })
  })
}

function runCliJson(args, opts) {
  const res = runCli(args, opts)
  assert.equal(res.status, 0, `CLI failed (${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function makeSandbox() {
  const base = (realpathSync.native ?? realpathSync)(tmpdir())
  const root = join(base, `dsh-replay-test-${randomUUID()}`)
  const home = join(root, 'home')
  const source = join(root, 'repo')
  mkdirSync(join(home, 'profiles', 'headless'), { recursive: true })
  mkdirSync(source, { recursive: true })
  git(source, ['init', '--quiet'])
  writeFileSync(join(source, '.gitignore'), '*.ignored\n')
  writeFileSync(join(source, 'example.txt'), 'staged\n')
  git(source, ['add', '--', '.gitignore', 'example.txt'])
  writeFileSync(join(source, 'private.tmp'), 'untracked\n')
  writeFileSync(join(source, 'secret.ignored'), 'ignored\n')
  return {
    root, home, source,
    installOfflineStream() {
      writeFileSync(join(home, 'profiles', 'headless', 'cordis.patch.yml'), [
        '- id: agent-default-model',
        '  config:',
        '    provider: replay-offline',
        '    model: fixture',
        '- insert:',
        '    - id: test-stream',
        `      name: '${streamPath.replaceAll("'", "''")}'`
      ].join('\n') + '\n')
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

test('pure-Node CLI supports zero-config record, inspect, fork, run and explicit store/out parity', () => {
  const sb = makeSandbox()
  try {
    const env = { DSH_HOME: sb.home }
    const store = join(sb.root, 'store')
    const out = join(sb.root, 'branch')
    const recordPatch = join(sb.root, 'record.yml')
    const seedPatch = join(sb.root, 'seed.yml')

    // 1. Seed a synthetic session via explicit recorder patch
    const recPatchInfo = runCliJson(['recorder', '--store', store, '--out', recordPatch], { cwd: sb.source, env })
    assert.equal(recPatchInfo.schemaVersion, 1)
    assert.equal(recPatchInfo.producer, 'dsh-agent-rsi/replay')
    assert.equal(recPatchInfo.action, 'recorder')
    assert.equal(recPatchInfo.patch, recordPatch)

    writeFileSync(seedPatch, [
      '- id: headless-runner',
      '  disabled: true',
      '- insert:',
      '    - id: seed-replay',
      `      name: '${fixturePath.replaceAll("'", "''")}'`
    ].join('\n') + '\n')

    const seedRes = runDsh(['headless', '--patch', recordPatch, '--patch', seedPatch, 'fixture'], {
      cwd: sb.source, env
    })
    assert.equal(seedRes.status, 0, `Seed failed:\n${seedRes.stderr}\n${seedRes.error?.message ?? ''}`)
    const id = 'session-replay-test'

    // 2. Install offline test stream and test zero-config `record` + default store + default out!
    sb.installOfflineStream()
    writeFileSync(join(sb.source, 'example.txt'), 'first\n')

    // Fail-fast checks: subdirectory and store inside repo reject immediately
    const sub = join(sb.source, 'subdir')
    mkdirSync(sub)
    const subRes = runCli(['record', 'Check the first version'], { cwd: sub, env })
    assert.equal(subRes.status, 1)
    assert.match(JSON.parse(subRes.stdout).error.message, /Git root/)
    rmSync(sub, { recursive: true, force: true })

    const insideRes = runCli(['record', 'Check the first version', '--store', join(sb.source, 'bad-store')], { cwd: sb.source, env })
    assert.equal(insideRes.status, 1)
    assert.match(JSON.parse(insideRes.stdout).error.message, /outside the source worktree/)

    // Zero-config record (no --store, no DSH_REPLAY_STORE, no manual --patch)
    const recorded = runCliJson(['record', 'Check the first version'], { cwd: sb.source, env })
    assert.equal(recorded.schemaVersion, 1)
    assert.equal(recorded.producer, 'dsh-agent-rsi/replay')
    assert.equal(recorded.action, 'record')
    assert.equal(recorded.status, 'completed')
    assert.equal(recorded.finalText, 'observed first')
    assert.ok(recorded.id.startsWith('session-'))
    assert.ok(recorded.store.startsWith(join(sb.home, 'replay-stores')))
    assert.equal(recorded.missingCheckpoints.length, 0)
    assert.ok(recorded.steps >= 1)
    assert.ok(recorded.modelCalls >= 1)
    assert.equal(typeof recorded.usage?.inputTokens, 'number')
    assert.equal(typeof recorded.usage?.outputTokens, 'number')
    assert.ok(recorded.model?.model)
    const step1End = recorded.checkpoints.find(c => c.type === 'step/end' && c.step === 1)
    assert.ok(step1End, 'Expected step/end checkpoint for step 1')

    const recordedV2 = runCliJson(['record', 'Check the first version', '--model', 'fixture-v2'], { cwd: sb.source, env })
    assert.equal(recordedV2.status, 'completed')
    assert.match(recordedV2.finalText, /\(model:fixture-v2\)/)
    assert.equal(recordedV2.model?.model, 'fixture-v2')

    // Mutate workspace (including deleting untracked private.tmp) and run from OUTSIDE the source repo
    writeFileSync(join(sb.source, 'example.txt'), 'second\n')
    rmSync(join(sb.source, 'private.tmp'))

    const inspected = runCliJson(['inspect', '--id', recorded.id], { cwd: sb.root, env })
    assert.equal(inspected.store, recorded.store)
    assert.equal(inspected.events.find(e => e.seq === step1End.seq)?.hasSnapshot, true)

    const autoAfter = runCliJson(['run', '--id', recorded.id, '--event', String(step1End.seq)], { cwd: sb.root, env })
    assert.equal(autoAfter.status, 'completed')
    assert.equal(autoAfter.finalText, 'observed first')
    assert.equal(autoAfter.toolCalls, 0)
    assert.equal(autoAfter.modelCalls, 1)
    assert.ok(autoAfter.cwd.startsWith(join(sb.home, 'replay-branches')))

    const autoTurn = runCliJson(['run', '--id', recorded.id, '--turn', '1', '--max-steps', '2'], { cwd: sb.root, env })
    assert.equal(autoTurn.status, 'completed')
    assert.equal(autoTurn.finalText, 'observed first')
    assert.equal(autoTurn.toolCalls, 1)
    assert.equal(autoTurn.modelCalls, 2)
    assert.notEqual(autoTurn.cwd, autoAfter.cwd)

    // 3. P1 Variant injection end-to-end: inject, prompt replacement (reading restored untracked file!), system, model+effort
    const injected = runCliJson([
      'run', '--id', recorded.id, '--event', String(step1End.seq),
      '--inject', 'Format in UPPERCASE'
    ], { cwd: sb.root, env })
    assert.equal(injected.status, 'completed')
    assert.equal(injected.replay, 'injected_prompt')
    assert.equal(injected.finalText, 'OBSERVED FIRST')
    assert.deepEqual(injected.variant, { inject: 'Format in UPPERCASE' })

    const replaced = runCliJson([
      'run', '--id', recorded.id, '--turn', '1', '--max-steps', '2',
      '--prompt', 'Check private file'
    ], { cwd: sb.root, env })
    assert.equal(replaced.status, 'completed')
    assert.equal(replaced.replay, 'replaced_prompt')
    assert.equal(replaced.finalText, 'observed untracked')

    const sysAndModel = runCliJson([
      'run', '--id', recorded.id, '--event', String(step1End.seq),
      '--system', 'PREFIX_TAG: always tag output',
      '--model', 'fixture-v2',
      '--reasoning-effort', 'high'
    ], { cwd: sb.root, env })
    assert.equal(sysAndModel.status, 'completed')
    assert.equal(sysAndModel.finalText, '[TAG] observed first (model:fixture-v2) (effort:high)')
    assert.equal(sysAndModel.model.model, 'fixture-v2')
    assert.equal(sysAndModel.model.reasoningEffort, 'high')

    // 4. Controlled A/B comparison: 2-arm CLI shortcut, pure A/A --repeats, and multi-arm with real file writes
    const cmp2 = runCliJson([
      'compare', '--id', recorded.id, '--event', String(step1End.seq),
      '--name', 'upper', '--inject', 'UPPERCASE'
    ], { cwd: sb.root, env })
    assert.equal(cmp2.schemaVersion, 1)
    assert.equal(cmp2.producer, 'dsh-agent-rsi/replay')
    assert.equal(cmp2.action, 'compare')
    assert.match(cmp2.engineVersion, /^\d+\.\d+\.\d+/)
    assert.ok(Date.parse(cmp2.startedAt) <= Date.parse(cmp2.finishedAt))
    assert.ok(cmp2.timing.totalMs >= 0 && cmp2.timing.forkMs >= 0 && cmp2.timing.runMs >= 0 && cmp2.timing.diffMs >= 0)
    assert.deepEqual(cmp2.notRestored, ['gitignored_files', 'env_vars', 'external_side_effects'])
    assert.equal(cmp2.arms.length, 2)
    assert.equal(cmp2.arms[0].name, 'baseline')
    assert.equal(cmp2.arms[0].finalText, 'observed first')
    assert.equal(cmp2.arms[1].name, 'upper')
    assert.equal(cmp2.arms[1].finalText, 'OBSERVED FIRST')
    assert.equal(cmp2.comparison.baseline, 'baseline')
    assert.equal(cmp2.comparison.deltas[0].sameStatus, true)
    assert.equal(cmp2.comparison.deltas[0].sameFinalText, false)
    assert.equal(cmp2.comparison.deltas[0].sameWorkspace, true)

    const cmpAA = runCliJson([
      'compare', '--id', recorded.id, '--event', String(step1End.seq), '--repeats', '2'
    ], { cwd: sb.root, env })
    assert.equal(cmpAA.repeats, 2)
    assert.deepEqual(cmpAA.arms.map(a => [a.name, a.group, a.repeat]), [
      ['baseline-1', 'baseline', 1],
      ['baseline-2', 'baseline', 2]
    ])
    assert.deepEqual(cmpAA.comparison.stability, [
      { group: 'baseline', runs: 2, allSameStatus: true, allSameFinalText: true, allSameWorkspace: true }
    ])

    // Verify relative ./ plugin path inside --patch works through frozen snapshot copy
    const patchDir = join(sb.root, 'variant-patches')
    mkdirSync(patchDir)
    writeFileSync(join(patchDir, 'marker-plugin.mjs'), [
      "export const name = 'replay-patch-marker'",
      'export function apply() { process.env.DSH_REPLAY_PATCH_MARKER = "v1" }'
    ].join('\n') + '\n')
    const extraPatchFile = join(patchDir, 'relative-variant.yml')
    writeFileSync(extraPatchFile, '- insert:\n    - id: replay-patch-marker\n      name: ./marker-plugin.mjs\n')

    // Invalid YAML patch must fail in preflight BEFORE executing baseline or creating arm dirs
    const badPatchFile = join(patchDir, 'broken.yml')
    writeFileSync(badPatchFile, 'bad: [unterminated\n')
    const badCmpOut = join(sb.root, 'compare-bad-patch')
    const badCmp = runCli(['--json'], {
      cwd: sb.root, env,
      input: JSON.stringify({
        action: 'compare',
        id: recorded.id,
        event: step1End.seq,
        out: badCmpOut,
        variants: [
          { name: 'baseline' },
          { name: 'broken', patch: badPatchFile }
        ]
      })
    })
    assert.equal(badCmp.status, 1)
    assert.match(JSON.parse(badCmp.stdout).error.message, /Invalid variant patch/)
    assert.equal(existsSync(badCmpOut), false)

    const cmpMultiOut = join(sb.root, 'compare-multi')
    const cmpMulti = runCliJson(['--json'], {
      cwd: sb.root, env,
      input: JSON.stringify({
        action: 'compare',
        id: recorded.id,
        event: step1End.seq,
        out: cmpMultiOut,
        maxSteps: 2,
        variants: [
          { name: 'baseline' },
          { name: 'writer', inject: 'WRITE_VARIANT_NOTE' },
          { name: 'tagged', system: 'PREFIX_TAG: tag', patch: extraPatchFile }
        ]
      })
    })
    assert.equal(cmpMulti.arms.length, 3)
    assert.equal(cmpMulti.arms[1].finalText, 'wrote variant note')
    assert.deepEqual(cmpMulti.arms[1].workspaceDiff.addedFiles, ['variant-note.txt'])
    assert.equal(cmpMulti.arms[2].finalText, '[TAG] observed first (patch:v1)')
    assert.match(cmpMulti.arms[2].variant.patchSha256, /^[a-f0-9]{64}$/)
    assert.equal(cmpMulti.comparison.deltas[0].name, 'writer')
    assert.equal(cmpMulti.comparison.deltas[0].sameWorkspace, false)
    assert.deepEqual(cmpMulti.comparison.deltas[0].changedFilesOnlyInVariant, ['variant-note.txt'])
    assert.deepEqual(cmpMulti.comparison.deltas[0].filesDifferent, ['variant-note.txt'])
    assert.match(cmpMulti.comparison.deltas[0].crossDiff, /written by variant/)
    assert.equal(cmpMulti.comparison.deltas[1].name, 'tagged')
    assert.equal(cmpMulti.comparison.deltas[1].sameWorkspace, true)

    // 5. Explicit store/out parity tests on seeded session (including untracked non-ignored vs gitignored!)
    const run = runCliJson(['run', '--id', id, '--at', '3', '--store', store, '--out', join(sb.root, 'run'), '--max-steps', '2'], { cwd: sb.source, env })
    assert.equal(run.finalText, 'observed first')
    assert.equal(run.toolErrors, 0)
    assert.equal(run.steps, 2)
    assert.equal(run.usage.inputTokens, 20)
    assert.equal(run.status, 'completed')
    assert.match(run.engineVersion, /^\d+\.\d+\.\d+/)
    assert.ok(run.timing.totalMs >= 0 && run.timing.forkMs >= 0 && run.timing.runMs >= 0)
    assert.deepEqual(run.notRestored, ['gitignored_files', 'env_vars', 'external_side_effects'])

    const limit = runCliJson(['run', '--id', id, '--turn', '1', '--store', store, '--out', join(sb.root, 'limit'), '--max-steps', '1'], { cwd: sb.source, env })
    assert.equal(limit.status, 'step_limit')
    assert.equal(limit.steps, 1)
    assert.equal(limit.toolCalls, 1)

    const slice = runCliJson(['replay', '--id', id, '--at', '2', '--count', '2'], { cwd: sb.source, env })
    assert.equal(slice.events.length, 2)
    assert.equal(slice.at, 3)
    assert.equal(slice.events[0].text, undefined)

    const turn = runCliJson(['replay', '--id', id, '--turn', '1', '--count', '2', '--text'], { cwd: sb.source, env })
    assert.equal(turn.partial, true)
    assert.equal(turn.returned, 1)
    assert.equal(turn.events[2].text, 'Check the first version')

    const view = runCliJson(['inspect', '--id', id, '--at', '3', '--text', '--store', store], { cwd: sb.source, env })
    assert.ok(view.count >= 7)
    assert.equal(view.events.length, 4)
    assert.equal(view.events[3].hasSnapshot, true)
    assert.equal(view.events[2].text, 'Check the first version')

    const child = runCliJson(['fork', '--id', id, '--at', '3', '--store', store, '--out', out], { cwd: sb.source, env })
    assert.equal(child.inherited, 4)
    assert.equal(child.snapshot.untracked, 1)
    assert.equal(child.snapshot.ignored, 1)
    assert.equal(child.snapshot.scope, 'worktree-non-ignored')
    assert.deepEqual(child.notRestored, ['gitignored_files', 'env_vars', 'external_side_effects'])
    assert.equal(readFileSync(join(out, 'example.txt'), 'utf8').trim(), 'first')
    assert.equal(readFileSync(join(out, 'private.tmp'), 'utf8').trim(), 'untracked')
    assert.equal(existsSync(join(out, 'secret.ignored')), false)
    assert.equal(readFileSync(join(sb.source, 'example.txt'), 'utf8').trim(), 'second')
    assert.equal(git(sb.source, ['show', ':example.txt']).trim(), 'staged')

    const forked = runCliJson(['inspect', '--id', child.id], { cwd: sb.source, env })
    assert.equal(forked.events[2].text, undefined)
    assert.equal(forked.events[4].type, 'session/end-seed')

    // 6. Explicit rejection cases
    for (const { at, s, target, expected } of [
      { at: 3, s: store, target: out, expected: /EEXIST/ },
      { at: 3, s: join(sb.root, 'missing'), target: join(sb.root, 'unused'), expected: /No Git snapshot/ },
      { at: 2, s: store, target: join(sb.root, 'unused'), expected: /requires step\/end/ }
    ]) {
      const bad = runCli(['fork', '--id', id, '--at', String(at), '--store', s, '--out', target], { cwd: sb.source, env })
      assert.equal(bad.status, 1)
      const errMsg = JSON.parse(bad.stdout).error.message
      assert.match(errMsg, expected)
      assert.equal(existsSync(join(sb.root, 'unused')), false)
    }

    // 7. Windows Desktop-style .cmd wrapper inside a spaced path (exercises cmd.exe /d /s /c fallback)
    if (isWin) {
      const whereOut = (spawnSync('where.exe', ['dsh'], { encoding: 'utf8', env: cleanEnv() }).stdout || '')
        .split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      const realDsh = whereOut.find(p => /\.(?:cmd|bat|exe)$/i.test(p))
      assert.ok(realDsh, 'Expected real dsh executable on Windows PATH')
      const spacedDir = join(sb.root, 'DeepSeek Harness')
      mkdirSync(spacedDir, { recursive: true })
      const wrapperCmd = join(spacedDir, 'dsh.cmd')
      writeFileSync(join(spacedDir, 'dsh'), '#!/bin/sh\nexit 99\n')
      writeFileSync(wrapperCmd, `@echo off\r\nsetlocal\r\ncall "${realDsh}" %*\r\nexit /b %ERRORLEVEL%\r\n`)

      const spacedInspect = runCliJson(['inspect', '--id', recorded.id], {
        cwd: sb.root, env: { ...env, DSH_BIN: wrapperCmd }
      })
      assert.equal(spacedInspect.id, recorded.id)

      writeFileSync(join(sb.source, 'example.txt'), 'first\n')
      const spacedRecord = runCliJson(['record', 'Check the first version'], {
        cwd: sb.source, env: { ...env, DSH_BIN: join(spacedDir, 'dsh') }
      })
      assert.equal(spacedRecord.status, 'completed')
      assert.equal(spacedRecord.finalText, 'observed first')
    }
  } finally {
    sb.cleanup()
  }
})

test('packed tarball works both via standalone npm install (dsh-replay) and via dsh plugin add', () => {
  const sb = makeSandbox()
  let tarball = null
  try {
    const packDir = join(sb.root, 'pack')
    mkdirSync(packDir)
    const packed = runNpm(['pack', '--silent', '--pack-destination', packDir], {
      cwd: repoDir
    }).trim().split(/\r?\n/).at(-1)
    tarball = join(packDir, packed)
    assert.ok(existsSync(tarball), 'Tarball should exist')

    const env = { DSH_HOME: sb.home }
    sb.installOfflineStream()
    writeFileSync(join(sb.source, 'example.txt'), 'first\n')

    // Route A: Standalone npm install exposes dsh-replay & dsh-rsi-replay with zero DSH plugin setup
    const standalone = join(sb.root, 'standalone')
    mkdirSync(standalone)
    runNpm(['install', '--no-audit', '--no-fund', '--prefix', standalone, tarball], {
      cwd: standalone
    })
    const binShort = join(standalone, 'node_modules', '.bin', isWin ? 'dsh-replay.cmd' : 'dsh-replay')
    const binLong = join(standalone, 'node_modules', '.bin', isWin ? 'dsh-rsi-replay.cmd' : 'dsh-rsi-replay')
    assert.ok(existsSync(binShort))
    assert.ok(existsSync(binLong))

    const ver = runCli(['--version'], { cwd: sb.source, env, bin: binShort })
    assert.equal(ver.status, 0)
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/)

    const rec = runCliJson(['--json'], {
      cwd: sb.source, env, bin: binShort,
      input: JSON.stringify({ action: 'record', prompt: 'Check the first version' })
    })
    assert.equal(rec.status, 'completed')
    assert.equal(rec.finalText, 'observed first')
    assert.ok(rec.checkpoints.length >= 2)

    const rerun = runCliJson(['run', '--id', rec.id, '--turn', '1', '--max-steps', '2'], { cwd: sb.root, env, bin: binShort })
    assert.equal(rerun.status, 'completed')
    assert.equal(rerun.finalText, 'observed first')

    // Route B: DSH plugin install (`dsh plugin --profile headless add <tarball>`) + ambient DSH_REPLAY_STORE
    const pluginHome = join(sb.root, 'plugin-home')
    const pluginEnv = { DSH_HOME: pluginHome }
    const addRes = runDsh(['plugin', '--profile', 'headless', 'add', tarball], {
      cwd: sb.source, env: pluginEnv
    })
    assert.equal(addRes.status, 0, `dsh plugin add failed:\n${addRes.stdout}\n${addRes.stderr}\n${addRes.error?.message ?? ''}`)

    const ambientStore = join(sb.root, 'ambient-store')
    writeFileSync(join(pluginHome, 'profiles', 'headless', 'cordis.patch.yml'), [
      '- id: agent-default-model',
      '  config:',
      '    provider: replay-offline',
      '    model: fixture',
      '- insert:',
      '    - id: test-stream',
      `      name: '${streamPath.replaceAll("'", "''")}'`
    ].join('\n') + '\n')

    const ambientRun = runDsh(['headless', '--json', 'Check the first version'], {
      cwd: sb.source, env: { ...pluginEnv, DSH_REPLAY_STORE: ambientStore }
    })
    assert.equal(ambientRun.status, 0, `Ambient dsh run failed:\n${ambientRun.stderr}\n${ambientRun.error?.message ?? ''}`)
    const sessionEv = ambientRun.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l)).find(e => e.type === 'session')
    assert.ok(sessionEv?.sessionId)

    const pluginBin = join(pluginHome, 'profiles', 'headless', 'node_modules', '.bin',
      isWin ? 'dsh-rsi-replay.cmd' : 'dsh-rsi-replay')
    const probe = runCliJson(['--json'], {
      cwd: sb.source, env: pluginEnv, bin: pluginBin,
      input: JSON.stringify({ action: 'replay', id: sessionEv.sessionId, turn: 1, store: ambientStore })
    })
    assert.equal(probe.schemaVersion, 1)
    assert.equal(probe.producer, 'dsh-agent-rsi/replay')
    assert.ok(probe.events.some(e => e.type === 'step/end' && e.hasSnapshot === true))
  } finally {
    sb.cleanup()
  }
})

test('multi-agent subagent run tracks full tree accounting, DAG graph, maxTreeSteps, offline inspect, and eval compare/aggregate', () => {
  const sb = makeSandbox()
  try {
    const env = { DSH_HOME: sb.home }
    sb.installOfflineStream()
    writeFileSync(join(sb.source, 'example.txt'), 'first\n')

    const recorded = runCliJson(['record', 'Check the first version'], { cwd: sb.source, env })
    const step1End = recorded.checkpoints.find(c => c.type === 'step/end' && c.step === 1)
    assert.ok(step1End)

    // 1. Run a branch that delegates to a real in-process subagent and waits for settlement via waitForTreeWork
    const multiRun = runCliJson([
      'run', '--id', recorded.id, '--event', String(step1End.seq),
      '--inject', 'DELEGATE_SUBAGENT',
      '--max-steps', '5',
      '--max-tree-steps', '10'
    ], { cwd: sb.root, env })
    assert.equal(multiRun.status, 'completed')
    assert.equal(multiRun.finalText, 'synthesized: worker-verified-result')
    assert.equal(multiRun.scope, 'root_agent')
    assert.equal(multiRun.maxTreeSteps, 10)
    assert.equal(multiRun.subagents.count, 1)
    assert.equal(multiRun.subagents.activations, 1)
    assert.equal(multiRun.subagents.maxDepth, 1)
    assert.equal(multiRun.subagents.failed, 0)
    assert.equal(multiRun.subagents.accountingComplete, true)
    assert.equal(multiRun.subagents.concurrentWriters, false)
    assert.equal(multiRun.subagents.items[0].name, 'worker')
    assert.equal(multiRun.subagents.items[0].concurrentWriters, false)
    assert.equal(multiRun.subagents.items[0].writeActivity, 'read_only')
    assert.equal(multiRun.subagents.items[0].workspaceAttribution, 'none')
    assert.equal(multiRun.subagents.items[0].workspaceDiff, undefined)
    assert.equal(multiRun.subagents.items[0].steps, 2)
    assert.equal(multiRun.subagents.items[0].toolCalls, 1)
    assert.equal(multiRun.subagents.items[0].usage.inputTokens, 16)
    assert.equal(multiRun.subagents.items[0].usage.outputTokens, 7)
    assert.equal(multiRun.subagents.items[0].usage.reasoningTokens, 5)
    assert.match(multiRun.subagents.items[0].startTree, /^[a-f0-9]{40}$/)
    assert.match(multiRun.subagents.items[0].endTree, /^[a-f0-9]{40}$/)
    assert.equal(multiRun.tree.steps, multiRun.steps + multiRun.subagents.steps)
    assert.equal(multiRun.tree.toolCalls, multiRun.toolCalls + multiRun.subagents.toolCalls)
    assert.equal(multiRun.tree.usage.inputTokens, multiRun.usage.inputTokens + 16)
    assert.equal(multiRun.tree.usage.outputTokens, multiRun.usage.outputTokens + 7)
    assert.equal(multiRun.tree.usage.reasoningTokens, multiRun.usage.reasoningTokens + 5)
    assert.equal(multiRun.graph.rootId, multiRun.id)
    assert.equal(multiRun.graph.nodes.length, 2)
    assert.equal(multiRun.graph.edges.length, 1)
    assert.equal(multiRun.graph.edges[0].from, multiRun.id)
    assert.equal(multiRun.graph.edges[0].to, multiRun.subagents.items[0].id)

    // 2. Offline inspect automatically exposes subagents and DAG graph from persisted subagent/catalog
    const inspected = runCliJson(['inspect', '--id', multiRun.id], { cwd: sb.root, env })
    assert.equal(inspected.subagents.count, 1)
    assert.equal(inspected.subagents.items[0].name, 'worker')
    assert.equal(inspected.subagents.items[0].writeActivity, 'read_only')
    assert.equal(inspected.subagents.items[0].workspaceAttribution, 'none')
    assert.equal(inspected.subagents.items[0].steps, 2)
    assert.equal(inspected.subagents.items[0].provider, undefined)
    assert.equal(inspected.subagents.items[0].mode, 'continuable')
    assert.equal(inspected.graph.nodes.length, 2)
    assert.equal(inspected.graph.edges.length, 1)

    // Regression [P1]: inspect --event inside inherited prefix excludes inherited events
    const inspectedEarly = runCliJson(['inspect', '--id', multiRun.id, '--event', '0', '--tree'], { cwd: sb.root, env })
    assert.equal(inspectedEarly.subagents.count, 0)
    assert.equal(inspectedEarly.graph.nodes[0].steps, 0)

    // Regression [P1]: branch forked AFTER a delegation must not report the parent's delegated subagent in inspect
    const delegatedRec = runCliJson(['record', 'DELEGATE_SUBAGENT'], { cwd: sb.source, env })
    assert.equal(delegatedRec.status, 'completed')
    assert.ok(Array.isArray(delegatedRec.subagentCheckpoints) && delegatedRec.subagentCheckpoints.length >= 1)
    const subCp = delegatedRec.subagentCheckpoints[0]
    assert.equal(subCp.parentSession, delegatedRec.id)
    assert.equal(subCp.depth, 1)
    assert.equal(subCp.type, 'step/start')
    assert.equal(subCp.step, 1)
    assert.match(subCp.commit, /^[a-f0-9]{40}$/)

    // Phase 2: isolated subagent turn-start replay & compare, diagnostic tool-arg projection, and subagent drill-down
    const parentDiag = runCliJson([
      'inspect', '--id', delegatedRec.id, '--detail', 'diagnostic', '--tools', 'subagent'
    ], { cwd: sb.root, env })
    assert.equal(parentDiag.detail, 'diagnostic')
    assert.equal(parentDiag.filtered, true)
    const subCallRow = parentDiag.events.find(e => e.type === 'tool/call' && e.tool === 'subagent')
    assert.ok(subCallRow, 'Expected diagnostic subagent tool/call row')
    assert.equal(subCallRow.args?.name, 'worker')
    assert.match(String(subCallRow.args?.prompt ?? ''), /SUBAGENT_WORKER_TASK/)

    const subDrill = runCliJson([
      'inspect', '--id', delegatedRec.id, '--subagent', subCp.id, '--detail', 'detailed', '--tools', 'read'
    ], { cwd: sb.root, env })
    assert.equal(subDrill.id, subCp.id)
    assert.equal(subDrill.rootId, delegatedRec.id)
    assert.equal(subDrill.subagentId, subCp.id)
    const subReadCall = subDrill.events.find(e => e.type === 'tool/call' && e.tool === 'read')
    assert.ok(subReadCall)
    assert.deepEqual(subReadCall.args, { file_path: 'example.txt' })

    // Fail-closed when --subagent is not a descendant of --id
    const bogusSubRes = runCli([
      'inspect', '--id', delegatedRec.id, '--subagent', recorded.id, '--detail', 'diagnostic'
    ], { cwd: sb.root, env })
    assert.equal(bogusSubRes.status, 1)
    assert.match(JSON.parse(bogusSubRes.stdout).error.message, /not a recorded descendant/)

    const childInspect = runCliJson(['inspect', '--id', subCp.id, '--store', delegatedRec.store], { cwd: sb.root, env })
    assert.ok(childInspect.events.some(e => e.seq === subCp.seq && e.type === 'step/start' && e.step === 1 && e.hasSnapshot === true))

    const childRun = runCliJson([
      'run', '--id', subCp.id, '--turn', '1', '--max-steps', '3', '--store', delegatedRec.store
    ], { cwd: sb.root, env })
    assert.equal(childRun.status, 'completed')
    assert.equal(childRun.validity, 'isolated_subagent_start')
    assert.equal(childRun.sourceOrigin, 'subagent')
    assert.equal(childRun.sourceParent, delegatedRec.id)
    assert.equal(childRun.sourceDepth, 1)
    assert.equal(childRun.finalText, 'worker-verified-result')

    const childCmp = runCliJson([
      'compare', '--id', subCp.id, '--turn', '1',
      '--name', 'tagged-worker', '--system', 'PREFIX_TAG: hi',
      '--max-steps', '3', '--store', delegatedRec.store
    ], { cwd: sb.root, env })
    assert.equal(childCmp.arms.length, 2)
    assert.equal(childCmp.arms[0].validity, 'isolated_subagent_start')
    assert.equal(childCmp.arms[1].validity, 'isolated_subagent_start')
    assert.equal(childCmp.arms[0].finalText, 'worker-verified-result')
    assert.equal(childCmp.arms[1].finalText, '[TAG] worker-verified-result')

    const childStepEnd = childInspect.events.find(e => e.type === 'step/end')
    assert.ok(childStepEnd)
    const midTurnRes = runCli(['run', '--id', subCp.id, '--event', String(childStepEnd.seq), '--store', delegatedRec.store], {
      cwd: sb.root, env
    })
    assert.notEqual(midTurnRes.status, 0)
    assert.match(midTurnRes.stdout + midTurnRes.stderr, /turn-start/i)

    const postDelegateCp = delegatedRec.checkpoints.filter(c => c.type === 'step/end').at(-1)
    assert.ok(postDelegateCp)
    const postBranch = runCliJson([
      'run', '--id', delegatedRec.id, '--event', String(postDelegateCp.seq), '--max-steps', '1'
    ], { cwd: sb.root, env })
    assert.equal(postBranch.subagents.count, 0)
    const postInspectAuto = runCliJson(['inspect', '--id', postBranch.id], { cwd: sb.root, env })
    assert.equal(postInspectAuto.subagents, undefined)
    const postInspectTree = runCliJson(['inspect', '--id', postBranch.id, '--tree'], { cwd: sb.root, env })
    assert.equal(postInspectTree.subagents.count, 0)
    assert.equal(postInspectTree.graph.nodes[0].steps, postBranch.steps)

    // 3. --max-tree-steps caps combined root + local subagent steps
    const capped = runCliJson([
      'run', '--id', recorded.id, '--event', String(step1End.seq),
      '--inject', 'DELEGATE_SUBAGENT',
      '--max-steps', '10',
      '--max-tree-steps', '2'
    ], { cwd: sb.root, env })
    assert.equal(capped.status, 'step_limit')
    assert.equal(capped.limitScope, 'tree')
    assert.ok(capped.tree.steps <= 2)

    // 4. compare single-agent baseline vs multi-agent treatment emits treeDelta and pipes cleanly into dsh-eval and dsh-reader
    const cmp = runCliJson([
      'compare', '--id', recorded.id, '--event', String(step1End.seq),
      '--name', 'delegated', '--inject', 'DELEGATE_SUBAGENT',
      '--max-steps', '5', '--max-tree-steps', '10'
    ], { cwd: sb.root, env })
    assert.equal(cmp.comparison.deltas[0].treeDelta.subagentCountDelta, 1)
    assert.ok(cmp.comparison.deltas[0].treeDelta.stepsDelta > 0)
    assert.ok(cmp.comparison.deltas[0].treeDelta.usageDelta.outputTokens > 0)

    const readerCli = resolve(repoDir, '..', 'reader', 'bin', 'cli.mjs')
    if (existsSync(readerCli)) {
      const rHtml = spawnSync(process.execPath, [readerCli, '--format', 'html'], { input: JSON.stringify(cmp), encoding: 'utf8' })
      assert.equal(rHtml.status, 0, rHtml.stderr)
      assert.ok(rHtml.stdout.includes('Full-Tree Metrics &amp; Deltas'))
      assert.ok(rHtml.stdout.includes('Execution DAG: delegated'))
      const rMd = spawnSync(process.execPath, [readerCli, '--format', 'md'], { input: JSON.stringify(cmp), encoding: 'utf8' })
      assert.equal(rMd.status, 0, rMd.stderr)
      assert.ok(rMd.stdout.includes('## Full-Tree Metrics & Deltas'))
      assert.ok(rMd.stdout.includes('Execution DAG: delegated'))
    }

    const evalCli = resolve(repoDir, '..', 'eval', 'cli.mjs')
    if (existsSync(evalCli)) {
      const specPath = join(sb.root, 'eval.yaml')
      writeFileSync(specPath, [
        'version: 1',
        'task: subagent-smoke',
        'evaluators:',
        '  - id: completed',
        '    type: metric',
        '    field: status',
        '    equals: completed',
        '    required: true',
        '  - id: tree-out',
        '    type: metric',
        '    field: tree.usage.outputTokens',
        '    max: 50',
        '    required: true'
      ].join('\n') + '\n')
      const evalRes = spawnSync(process.execPath, [evalCli, 'compare', '--result', '-', '--spec', specPath], {
        input: JSON.stringify(cmp), encoding: 'utf8'
      })
      assert.equal(evalRes.status, 0, evalRes.stderr || evalRes.stdout)
      const evalBody = JSON.parse(evalRes.stdout)
      assert.equal(evalBody.verdict.status, 'pass')
      assert.equal(evalBody.comparisons[0].resourceDeltas.subagentCount, 1)
      assert.ok(evalBody.comparisons[0].resourceDeltas.tree.usage.outputTokens > 0)

      if (existsSync(readerCli)) {
        const erHtml = spawnSync(process.execPath, [readerCli, '--format', 'html'], { input: JSON.stringify(evalBody), encoding: 'utf8' })
        assert.equal(erHtml.status, 0, erHtml.stderr)
        assert.ok(erHtml.stdout.includes('Full-Tree Resource Deltas (treatment - baseline)'))
        const erMd = spawnSync(process.execPath, [readerCli, '--format', 'md'], { input: JSON.stringify(evalBody), encoding: 'utf8' })
        assert.equal(erMd.status, 0, erMd.stderr)
        assert.ok(erMd.stdout.includes('## Full-Tree Resource Deltas (treatment - baseline)'))
      }
    }
  } finally {
    sb.cleanup()
  }
})
