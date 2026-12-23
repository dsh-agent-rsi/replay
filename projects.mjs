import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { dshHome, realpath } from './snapshots.mjs'

export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const CORRUPT_RECORD_REASONS = Object.freeze(['invalid_json', 'invalid_record', 'id_mismatch'])

const SAFE_RECORD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const RECORD_FILE_RE = /^[^.].*\.json$/
const ALLOWED_RECORD_PRODUCERS = new Set(['dsh-agent-rsi/replay', 'replay'])
const WINDOWS_RESERVED_STEMS = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9'
])

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

// Resolve symlinks and Windows 8.3 short names on the nearest existing ancestor
// so outside() checks cannot be bypassed by not-yet-created paths under a symlink.
export function canonicalPath(p) {
  let cur = resolve(p)
  const tail = []
  while (!existsSync(cur)) {
    const up = dirname(cur)
    if (up === cur) break
    tail.unshift(basename(cur))
    cur = up
  }
  const base = existsSync(cur) ? realpath(cur) : cur
  return tail.length ? join(base, ...tail) : base
}

export function isValidProjectName(value) {
  if (typeof value !== 'string' || !PROJECT_ID_RE.test(value) || value.endsWith('.')) return false
  const stem = value.split('.')[0]
  return !WINDOWS_RESERVED_STEMS.has(stem)
}

export function validateProjectName(value) {
  if (!isValidProjectName(value)) {
    throw new Error(
      `Invalid project "${String(value)}": must match ${PROJECT_ID_RE}, not end with ".", and not use a Windows reserved device name`
    )
  }
  return value
}

export function validateTaskId(value) {
  if (typeof value !== 'string' || !TASK_ID_RE.test(value)) {
    throw new Error(`Invalid task "${String(value)}": must match ${TASK_ID_RE}`)
  }
  return value
}

export function resolveProjectsDir(env = process.env) {
  const envDir = env.DSH_REPLAY_PROJECTS_DIR
  if (envDir !== undefined && envDir !== '') {
    if (typeof envDir !== 'string' || !envDir.trim() || envDir.includes('\0') || !isAbsolute(envDir)) {
      throw new Error('Use an absolute DSH_REPLAY_PROJECTS_DIR path')
    }
    return resolve(envDir)
  }
  return join(dshHome(), 'replay-projects')
}

export function resolveProjectDir(project, projectsDir = resolveProjectsDir()) {
  const valid = validateProjectName(project)
  return join(projectsDir, valid)
}

export function projectStore(root, project, projectsDir = resolveProjectsDir()) {
  const dir = resolveProjectDir(project, projectsDir)
  const canonical = normCase(existsSync(root) ? realpath(root) : resolve(root))
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
  return join(dir, 'stores', hash)
}

export function projectBranchOut(id, project, projectsDir = resolveProjectsDir()) {
  const dir = resolveProjectDir(project, projectsDir)
  const parent = join(dir, 'branches')
  mkdirSync(parent, { recursive: true })
  const safe = String(id).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 16) || 'branch'
  return join(parent, `${safe}-${randomUUID().slice(0, 8)}`)
}

export function safeRecordFilename(sessionId) {
  if (
    typeof sessionId === 'string' &&
    SAFE_RECORD_ID_RE.test(sessionId) &&
    !sessionId.startsWith('.') &&
    !sessionId.endsWith('.') &&
    !WINDOWS_RESERVED_STEMS.has(sessionId.split('.')[0].toLowerCase())
  ) {
    return `${sessionId}.json`
  }
  const hash = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)
  return `${hash}.json`
}

export function writeProjectRecord(project, record, projectsDir = resolveProjectsDir()) {
  const dir = resolveProjectDir(project, projectsDir)
  const recordsDir = join(dir, 'records')
  mkdirSync(recordsDir, { recursive: true })
  const filename = safeRecordFilename(record.id)
  const finalPath = join(recordsDir, filename)
  const tmpPath = join(recordsDir, `.${filename}.${randomUUID()}.tmp`)
  try {
    writeFileSync(tmpPath, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, finalPath)
    return finalPath
  } catch (err) {
    try { rmSync(tmpPath, { force: true }) } catch { /* ignore cleanup error */ }
    throw err
  }
}

function isValidStoredRecord(raw) {
  return Boolean(
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    raw.schemaVersion === 1 &&
    ALLOWED_RECORD_PRODUCERS.has(raw.producer) &&
    raw.action === 'record' &&
    typeof raw.id === 'string' &&
    raw.id.trim().length > 0 &&
    typeof raw.store === 'string' &&
    raw.store.trim().length > 0
  )
}

export function readProjectRecords(project, projectsDir = resolveProjectsDir()) {
  const dir = resolveProjectDir(project, projectsDir)
  if (!existsSync(dir)) {
    throw new Error(`Project not found: ${project}`)
  }
  const recordsDir = join(dir, 'records')
  if (!existsSync(recordsDir)) {
    return { projectDir: dir, records: [], corruptFiles: [] }
  }
  const entries = readdirSync(recordsDir, { withFileTypes: true })
    .filter(d => d.isFile() && RECORD_FILE_RE.test(d.name))
    .map(d => d.name)
    .sort((a, b) => a.localeCompare(b))

  const records = []
  const corruptFiles = []
  for (const file of entries) {
    const fullPath = join(recordsDir, file)
    let raw
    try {
      raw = JSON.parse(readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      corruptFiles.push({ file, reason: 'invalid_json' })
      continue
    }
    if (!isValidStoredRecord(raw)) {
      corruptFiles.push({ file, reason: 'invalid_record' })
      continue
    }
    if (safeRecordFilename(raw.id) !== file) {
      corruptFiles.push({ file, reason: 'id_mismatch' })
      continue
    }
    records.push({ record: raw, recordFile: fullPath })
  }

  records.sort((a, b) => {
    const ta = typeof a.record.startedAt === 'string' ? a.record.startedAt : ''
    const tb = typeof b.record.startedAt === 'string' ? b.record.startedAt : ''
    return ta.localeCompare(tb) || a.record.id.localeCompare(b.record.id)
  })
  return { projectDir: dir, records, corruptFiles }
}

export function findProjectSession(project, sessionId, projectsDir = resolveProjectsDir()) {
  const { projectDir, records, corruptFiles } = readProjectRecords(project, projectsDir)
  for (const entry of records) {
    if (entry.record.id === sessionId) {
      return { role: 'root', projectDir, record: entry.record, recordFile: entry.recordFile, corruptFiles }
    }
  }
  for (const entry of records) {
    const subCps = Array.isArray(entry.record.subagentCheckpoints) ? entry.record.subagentCheckpoints : []
    if (subCps.some(cp => cp && typeof cp === 'object' && cp.id === sessionId)) {
      return { role: 'subagent', projectDir, record: entry.record, recordFile: entry.recordFile, corruptFiles }
    }
    const missCps = Array.isArray(entry.record.missingCheckpoints) ? entry.record.missingCheckpoints : []
    if (missCps.some(cp => cp && typeof cp === 'object' && cp.id === sessionId)) {
      return { role: 'subagent', projectDir, record: entry.record, recordFile: entry.recordFile, corruptFiles }
    }
  }
  return null
}

export function summarizeProjectRecord(record, recordFile) {
  return {
    id: record.id,
    ...(typeof record.task === 'string' && record.task && { task: record.task }),
    store: record.store,
    root: typeof record.root === 'string' ? record.root : null,
    status: typeof record.status === 'string' ? record.status : 'unknown',
    reason: typeof record.reason === 'string' ? record.reason : 'unknown',
    checkpointCount: Array.isArray(record.checkpoints) ? record.checkpoints.length : 0,
    subagentCheckpointCount: Array.isArray(record.subagentCheckpoints) ? record.subagentCheckpoints.length : 0,
    missingCheckpointCount: Array.isArray(record.missingCheckpoints) ? record.missingCheckpoints.length : 0,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
    finishedAt: typeof record.finishedAt === 'string' ? record.finishedAt : null,
    recordFile
  }
}

export function listProjects(projectsDir = resolveProjectsDir()) {
  if (!existsSync(projectsDir)) {
    return { projectsDir, projects: [] }
  }
  const dirs = readdirSync(projectsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && isValidProjectName(d.name))
    .map(d => d.name)
    .sort((a, b) => a.localeCompare(b))

  const projects = dirs.map(name => {
    const { projectDir, records, corruptFiles } = readProjectRecords(name, projectsDir)
    let latestRecordedAt = null
    for (const entry of records) {
      const ts = typeof entry.record.finishedAt === 'string'
        ? entry.record.finishedAt
        : (typeof entry.record.startedAt === 'string' ? entry.record.startedAt : null)
      if (ts && (!latestRecordedAt || ts > latestRecordedAt)) latestRecordedAt = ts
    }
    if (!latestRecordedAt && records.length > 0) {
      let latestMs = -1
      for (const entry of records) {
        try {
          const mtime = statSync(entry.recordFile).mtimeMs
          if (mtime > latestMs) latestMs = mtime
        } catch {
          // Ignore disappearing file during listing
        }
      }
      if (latestMs >= 0) latestRecordedAt = new Date(latestMs).toISOString()
    }
    return {
      name,
      dir: projectDir,
      recordingCount: records.length,
      corruptCount: corruptFiles.length,
      latestRecordedAt
    }
  })

  return { projectsDir, projects }
}
