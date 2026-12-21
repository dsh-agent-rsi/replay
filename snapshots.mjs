import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Never borrow a caller's Git index, overlay or repository.
function git(cwd, args, input, index) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'core.longpaths=true', ...args], {
    cwd, input, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, ...(index ? { GIT_INDEX_FILE: index } : {}), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Replay', GIT_COMMITTER_NAME: 'Replay',
      GIT_AUTHOR_EMAIL: 'replay@localhost', GIT_COMMITTER_EMAIL: 'replay@localhost' }
  })
}

export function realpath(p) {
  return (realpathSync.native ?? realpathSync)(p)
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

export function samePath(a, b) {
  const norm = p => normCase(existsSync(p) ? realpath(p) : resolve(p))
  return norm(a) === norm(b)
}

export function dshHome() {
  return resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
}

export function gitRoot(cwd) {
  const dir = realpath(cwd)
  return realpath(git(dir, ['rev-parse', '--show-toplevel']).trimEnd())
}

export function defaultStore(root) {
  const canonical = normCase(existsSync(root) ? realpath(root) : resolve(root))
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  return join(dshHome(), 'replay-stores', hash)
}

export function defaultOut(id) {
  const parent = join(dshHome(), 'replay-branches')
  mkdirSync(parent, { recursive: true })
  const safe = String(id).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 16) || 'branch'
  return join(parent, `${safe}-${randomUUID().slice(0, 8)}`)
}

export function outside(root, other) {
  const rel = relative(normCase(root), normCase(other))
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
    throw new Error('Use a directory outside the source worktree')
}

function key(header, seq) {
  const id = createHash('sha256').update(JSON.stringify([header.id, header.createdAt, header.cwd])).digest('hex')
  return 's-' + id + '-' + seq
}

export function hasSnapshot(store, header, seq) {
  return existsSync(join(store, key(header, seq) + '.json'))
}

function collectWorktreePaths(root) {
  const tracked = git(root, ['ls-files', '--stage', '-z'])
  if (tracked.split('\0').some(row => /^(?:160000|120000) |^\d+ [a-f0-9]+ [1-3]\t/.test(row)))
    throw new Error('Submodules, symlinks and unresolved merges are unsupported')
  const trackedFiles = tracked.split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1))
  const untrackedFiles = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  for (const file of untrackedFiles) {
    if (lstatSync(join(root, file)).isSymbolicLink())
      throw new Error('Submodules, symlinks and unresolved merges are unsupported')
  }
  return { trackedFiles, untrackedFiles }
}

export function capture(store, header, event) {
  if (!['step/start', 'step/end'].includes(event.type)) throw new Error('Expected a step boundary')
  const cwd = realpath(header.cwd)
  const root = realpath(git(cwd, ['rev-parse', '--show-toplevel']).trimEnd())
  if (!samePath(root, cwd)) throw new Error('Run DSH at the Git root')
  outside(root, resolve(store))
  mkdirSync(store, { recursive: true })
  outside(root, realpath(store))
  const db = join(store, 'snapshots.git')
  if (!existsSync(db)) git(root, ['init', '--bare', '--quiet', db])
  const name = key(header, event.seq)
  const isolated = (args, input) => git(root, ['--git-dir=' + db, '--work-tree=' + root, ...args], input)
  const { trackedFiles, untrackedFiles } = collectWorktreePaths(root)
  const allFiles = [...trackedFiles, ...untrackedFiles]
  const files = allFiles.length ? allFiles.join('\0') + '\0' : ''
  // Use a private index for each capture, even with parallel sessions.
  const index = join(db, randomUUID() + '.index')
  const run = (args, input) => git(root, ['--git-dir=' + db, '--work-tree=' + root, ...args], input, index)
  let tree
  try {
    run(['read-tree', '--empty'])
    if (files) run(['update-index', '--add', '--remove', '-z', '--stdin'], files)
    tree = run(['write-tree']).trim()
  } finally { rmSync(index, { force: true }) }
  const commit = isolated(['commit-tree', tree, '-m', name]).trim()
  isolated(['update-ref', 'refs/heads/' + name, commit, ''])
  const info = { seq: event.seq, type: event.type, turn: event.data.turn, step: event.data.step,
    commit, tree, untracked: untrackedFiles.length, scope: 'worktree-non-ignored' }
  writeFileSync(join(store, name + '.json'), JSON.stringify(info), { flag: 'wx' })
  return info
}

export function restore(store, header, event, out) {
  if (!['step/start', 'step/end'].includes(event.type)) throw new Error('Workspace restore requires step/end or step/start')
  const name = key(header, event.seq)
  const file = join(store, name + '.json')
  if (!existsSync(file)) throw new Error('No Git snapshot for this event')
  const info = JSON.parse(readFileSync(file, 'utf8'))
  if (info.seq !== event.seq || info.type !== event.type || info.turn !== event.data.turn || info.step !== event.data.step)
    throw new Error('Snapshot metadata mismatch')
  const db = join(store, 'snapshots.git')
  if (git(store, ['--git-dir=' + db, 'rev-parse', 'refs/heads/' + name]).trim() !== info.commit)
    throw new Error('Snapshot ref mismatch')
  const target = resolve(realpath(dirname(out)), relative(dirname(out), out))
  outside(header.cwd, target)
  if (existsSync(header.cwd)) outside(realpath(header.cwd), target)
  outside(realpath(store), target)
  mkdirSync(target) // Refuse to write to any existing directory.
  git(store, ['clone', '--quiet', '--no-local', '--single-branch', '--branch', name, '--', db, target])
  git(target, ['remote', 'remove', 'origin'])
  if (git(target, ['rev-parse', 'HEAD']).trim() !== info.commit) throw new Error('Clone mismatch')
  return info
}

function truncatePatch(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { patch: text, patchTruncated: false }
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return { patch: buf.subarray(0, end).toString('utf8'), patchTruncated: true }
}

export function workspaceDiff(dir, maxPatchBytes = 32768) {
  const root = realpath(dir)
  const { trackedFiles, untrackedFiles } = collectWorktreePaths(root)
  const allFiles = [...trackedFiles, ...untrackedFiles]
  const files = allFiles.length ? allFiles.join('\0') + '\0' : ''
  const index = join(root, '.git', `replay-diff-${randomUUID()}.index`)
  let tree
  try {
    git(root, ['read-tree', '--empty'], undefined, index)
    if (files) git(root, ['update-index', '--add', '--remove', '-z', '--stdin'], files, index)
    tree = git(root, ['write-tree'], undefined, index).trim()
  } finally { rmSync(index, { force: true }) }
  const statusRaw = git(root, ['diff', '--no-renames', '--name-status', '-z', 'HEAD', tree])
  const tokens = statusRaw.split('\0').filter(Boolean)
  const changedFiles = []
  const addedFiles = []
  const deletedFiles = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const code = tokens[i][0]
    const file = tokens[i + 1]
    if (code === 'A') addedFiles.push(file)
    else if (code === 'D') deletedFiles.push(file)
    else changedFiles.push(file)
  }
  const stat = git(root, ['diff', '--stat', 'HEAD', tree]).trimEnd()
  const rawPatch = git(root, ['diff', 'HEAD', tree])
  return {
    hasChanges: Boolean(changedFiles.length || addedFiles.length || deletedFiles.length),
    changedFiles, addedFiles, deletedFiles,
    stat,
    ...truncatePatch(rawPatch, maxPatchBytes)
  }
}

export function compareWorkspaces(dirA, dirB, candidateFiles, maxPatchBytes = 32768) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  const filesDifferent = []
  const patches = []
  for (const rel of [...new Set(candidateFiles)].sort()) {
    const pathA = join(dirA, rel)
    const pathB = join(dirB, rel)
    const existsA = existsSync(pathA)
    const existsB = existsSync(pathB)
    if (!existsA && !existsB) continue
    const res = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', 'diff', '--no-index', '--', existsA ? pathA : '/dev/null', existsB ? pathB : '/dev/null'], {
      encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
    })
    if (res.status === 1) {
      filesDifferent.push(rel)
      patches.push(res.stdout)
    } else if (res.status !== 0) {
      throw new Error(res.stderr?.trim() || `git diff --no-index failed for ${rel}`)
    }
  }
  return {
    sameWorkspace: filesDifferent.length === 0,
    filesDifferent,
    ...truncatePatch(patches.join(''), maxPatchBytes)
  }
}
