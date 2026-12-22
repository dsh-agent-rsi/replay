import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

function gitEnv(index, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  return {
    ...env,
    ...extraEnv,
    ...(index ? { GIT_INDEX_FILE: index } : {}),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Replay',
    GIT_COMMITTER_NAME: 'Replay',
    GIT_AUTHOR_EMAIL: 'replay@localhost',
    GIT_COMMITTER_EMAIL: 'replay@localhost'
  }
}

const GIT_BASE_ARGS = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.hooksPath=',
  '-c', 'core.longpaths=true',
  '-c', 'commit.gpgSign=false'
]

// Never borrow a caller's Git index, overlay or repository.
function git(cwd, args, input, index, extraEnv = {}) {
  return execFileSync('git', [...GIT_BASE_ARGS, ...args], {
    cwd, input, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: gitEnv(index, extraEnv)
  })
}

function truncateUtf8Buffer(buf, bytesRead, maxBytes) {
  if (bytesRead <= maxBytes) return { patch: buf.subarray(0, bytesRead).toString('utf8'), patchTruncated: false }
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return { patch: buf.subarray(0, end).toString('utf8'), patchTruncated: true }
}

// Write large git diff stdout to a temp file and read only maxPatchBytes + 1 into memory
// so arbitrarily large diffs never hit Node's maxBuffer (ENOBUFS) limit.
function gitDiffPatchBounded(cwd, args, maxPatchBytes, extraEnv = {}) {
  const tmpPath = join(tmpdir(), `replay-patch-${randomUUID()}.diff`)
  let fd = null
  try {
    fd = openSync(tmpPath, 'w+')
    const res = spawnSync('git', [...GIT_BASE_ARGS, ...args], {
      cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', fd, 'pipe'],
      env: gitEnv(undefined, extraEnv)
    })
    if (res.error) throw res.error
    if (res.status !== 0) {
      const errText = res.stderr ? res.stderr.toString('utf8').trim() : ''
      throw new Error(errText || `git diff exited with ${res.status}`)
    }
    const readCap = Math.max(0, maxPatchBytes) + 1
    const buf = Buffer.allocUnsafe(readCap)
    const bytesRead = readSync(fd, buf, 0, readCap, 0)
    return truncateUtf8Buffer(buf, bytesRead, Math.max(0, maxPatchBytes))
  } finally {
    if (fd !== null) closeSync(fd)
    rmSync(tmpPath, { force: true })
  }
}

function formatAlternateObjects(objectsDir) {
  const normalized = process.platform === 'win32' ? objectsDir.replaceAll('\\', '/') : objectsDir
  return JSON.stringify(normalized)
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

function countIgnoredEntries(root) {
  const tokens = git(root, ['status', '--porcelain=v1', '--ignored=matching', '--no-renames', '-z']).split('\0')
  let count = 0
  for (const entry of tokens) {
    if (entry.startsWith('!! ')) count++
  }
  return count
}

function writeWorktreeTree(root) {
  const { trackedFiles, untrackedFiles } = collectWorktreePaths(root)
  const allFiles = [...trackedFiles, ...untrackedFiles]
  const files = allFiles.length ? allFiles.join('\0') + '\0' : ''
  const gitDir = resolve(root, git(root, ['rev-parse', '--git-dir']).trimEnd())
  const index = join(gitDir, `replay-diff-${randomUUID()}.index`)
  try {
    git(root, ['read-tree', '--empty'], undefined, index)
    if (files) git(root, ['update-index', '--add', '--remove', '-z', '--stdin'], files, index)
    return git(root, ['write-tree'], undefined, index).trim()
  } finally { rmSync(index, { force: true }) }
}

export function captureWorktreeTree(dir) {
  try {
    return writeWorktreeTree(realpath(dir))
  } catch {
    return null
  }
}

export const NOT_RESTORED = Object.freeze(['gitignored_files', 'env_vars', 'external_side_effects'])

export function capture(store, header, event) {
  if (!['step/start', 'step/end'].includes(event.type)) throw new Error('Expected a step boundary')
  const cwd = realpath(header.cwd)
  const root = realpath(git(cwd, ['rev-parse', '--show-toplevel']).trimEnd())
  if (!samePath(root, cwd)) throw new Error('Run DSH at the Git root')
  outside(root, resolve(store))
  mkdirSync(store, { recursive: true })
  outside(root, realpath(store))
  const db = join(store, 'snapshots.git')
  if (!existsSync(db)) {
    git(root, ['init', '--bare', '--quiet', db])
    git(root, ['--git-dir=' + db, 'config', 'core.longpaths', 'true'])
  }
  const name = key(header, event.seq)
  const isolated = (args, input) => git(root, ['--git-dir=' + db, '--work-tree=' + root, ...args], input)
  const { trackedFiles, untrackedFiles } = collectWorktreePaths(root)
  const ignoredCount = countIgnoredEntries(root)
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
    commit, tree, untracked: untrackedFiles.length, ignored: ignoredCount, scope: 'worktree-non-ignored' }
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
  try {
    git(target, ['init', '--quiet'])
    git(target, ['config', 'core.longpaths', 'true'])
    git(target, ['fetch', '--quiet', '--no-tags', '--', pathToFileURL(realpath(db)).href, `refs/heads/${name}`])
    git(target, ['checkout', '--quiet', '-B', 'replay', 'FETCH_HEAD'])
    rmSync(join(target, '.git', 'FETCH_HEAD'), { force: true })
    if (git(target, ['rev-parse', 'HEAD']).trim() !== info.commit) throw new Error('Clone mismatch')
  } catch (err) {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Preserve the original restore error if cleanup hits Windows EBUSY/EPERM.
    }
    throw err
  }
  return info
}

export function workspaceDiff(dir, { baseRef = 'HEAD', store = null, maxPatchBytes = 32768, tree = null, paths = null } = {}) {
  const root = realpath(dir)
  const finalTree = tree || writeWorktreeTree(root)
  const emptyResult = {
    tree: finalTree,
    hasChanges: false,
    changedFiles: [],
    addedFiles: [],
    deletedFiles: [],
    stat: '',
    patch: '',
    patchTruncated: false
  }
  if (baseRef === finalTree) return emptyResult
  if (Array.isArray(paths) && paths.length === 0) return emptyResult
  const extraEnv = {}
  if (store) {
    const storeObjects = join(realpath(store), 'snapshots.git', 'objects')
    if (existsSync(storeObjects)) {
      extraEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = formatAlternateObjects(storeObjects)
    }
  }
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
  const pathArgs = Array.isArray(paths)
    ? ['--', ...(caseInsensitive ? paths.map(p => `:(icase,literal)${p}`) : paths)]
    : []
  if (Array.isArray(paths) && !caseInsensitive) extraEnv.GIT_LITERAL_PATHSPECS = '1'
  const diffFlags = ['--no-ext-diff', '--no-color', '--no-renames']
  const statusRaw = git(root, ['diff', ...diffFlags, '--name-status', '-z', baseRef, finalTree, ...pathArgs], undefined, undefined, extraEnv)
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
  const stat = git(root, ['diff', ...diffFlags, '--stat', baseRef, finalTree, ...pathArgs], undefined, undefined, extraEnv).trimEnd()
  const patchResult = gitDiffPatchBounded(root, ['diff', ...diffFlags, baseRef, finalTree, ...pathArgs], maxPatchBytes, extraEnv)
  return {
    tree: finalTree,
    hasChanges: Boolean(changedFiles.length || addedFiles.length || deletedFiles.length),
    changedFiles, addedFiles, deletedFiles,
    stat,
    ...patchResult
  }
}

export function compareWorkspaces(dirA, dirB, { maxPatchBytes = 32768, treeA = null, treeB = null } = {}) {
  const rootA = realpath(dirA)
  const rootB = realpath(dirB)
  const resolvedTreeA = treeA || writeWorktreeTree(rootA)
  const resolvedTreeB = treeB || writeWorktreeTree(rootB)
  if (resolvedTreeA === resolvedTreeB) {
    return {
      sameWorkspace: true,
      filesDifferent: [],
      patch: '',
      patchTruncated: false
    }
  }
  const objectsB = resolve(rootB, git(rootB, ['rev-parse', '--git-path', 'objects']).trimEnd())
  const extraEnv = { GIT_ALTERNATE_OBJECT_DIRECTORIES: formatAlternateObjects(objectsB) }
  const diffFlags = ['--no-ext-diff', '--no-color', '--no-renames']
  const namesRaw = git(rootA, ['diff', ...diffFlags, '--name-only', '-z', resolvedTreeA, resolvedTreeB], undefined, undefined, extraEnv)
  const filesDifferent = namesRaw.split('\0').filter(Boolean).sort()
  const patchResult = gitDiffPatchBounded(rootA, ['diff', ...diffFlags, resolvedTreeA, resolvedTreeB], maxPatchBytes, extraEnv)
  return {
    sameWorkspace: filesDifferent.length === 0,
    filesDifferent,
    ...patchResult
  }
}
