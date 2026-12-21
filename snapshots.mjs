import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Never borrow a caller's Git index, overlay or repository.
function git(cwd, args, input, index) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args], {
    cwd, input, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, ...(index ? { GIT_INDEX_FILE: index } : {}), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Replay', GIT_COMMITTER_NAME: 'Replay',
      GIT_AUTHOR_EMAIL: 'replay@localhost', GIT_COMMITTER_EMAIL: 'replay@localhost' }
  })
}

export function dshHome() {
  return resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
}

export function gitRoot(cwd) {
  const dir = realpathSync(cwd)
  return realpathSync(git(dir, ['rev-parse', '--show-toplevel']).trimEnd())
}

export function defaultStore(root) {
  const canonical = existsSync(root) ? realpathSync(root) : resolve(root)
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  return join(dshHome(), 'replay-stores', hash)
}

export function defaultOut(id) {
  const parent = join(dshHome(), 'replay-branches')
  mkdirSync(parent, { recursive: true })
  const safe = String(id).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'branch'
  return join(parent, `${safe}-${randomUUID().slice(0, 8)}`)
}

export function outside(root, other) {
  const rel = relative(root, other)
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

export function capture(store, header, event) {
  if (!['step/start', 'step/end'].includes(event.type)) throw new Error('Expected a step boundary')
  const cwd = realpathSync(header.cwd)
  const root = realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).trimEnd())
  if (relative(root, cwd)) throw new Error('Run DSH at the Git root')
  outside(root, resolve(store))
  mkdirSync(store, { recursive: true })
  outside(root, realpathSync(store))
  const db = join(store, 'snapshots.git')
  if (!existsSync(db)) git(root, ['init', '--bare', '--quiet', db])
  const name = key(header, event.seq)
  const isolated = (args, input) => git(root, ['--git-dir=' + db, '--work-tree=' + root, ...args], input)
  const tracked = git(root, ['ls-files', '--stage', '-z'])
  if (tracked.split('\0').some(row => /^(?:160000|120000) |^\d+ [a-f0-9]+ [1-3]\t/.test(row)))
    throw new Error('Submodules, symlinks and unresolved merges are unsupported')
  const files = tracked.split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1) + '\0').join('')
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean).length
  // Use a private index for each capture, even with parallel sessions.
  const index = join(db, randomUUID() + '.index')
  const run = (args, input) => git(root, ['--git-dir=' + db, '--work-tree=' + root, ...args], input, index)
  let tree
  try {
    run(['read-tree', '--empty'])
    run(['update-index', '--add', '--remove', '-z', '--stdin'], files)
    tree = run(['write-tree']).trim()
  } finally { rmSync(index, { force: true }) }
  const commit = isolated(['commit-tree', tree, '-m', name]).trim()
  isolated(['update-ref', 'refs/heads/' + name, commit, ''])
  const info = { seq: event.seq, type: event.type, turn: event.data.turn, step: event.data.step,
    commit, tree, untracked, scope: 'tracked-worktree-only' }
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
  const target = resolve(realpathSync(dirname(out)), relative(dirname(out), out))
  outside(header.cwd, target)
  if (existsSync(header.cwd)) outside(realpathSync(header.cwd), target)
  outside(realpathSync(store), target)
  mkdirSync(target) // Refuse to write to any existing directory.
  git(store, ['clone', '--quiet', '--no-local', '--single-branch', '--branch', name, '--', db, target])
  git(target, ['remote', 'remove', 'origin'])
  if (git(target, ['rev-parse', 'HEAD']).trim() !== info.commit) throw new Error('Clone mismatch')
  return info
}
