// Integration fixture only. Runs under an isolated DSH_HOME with headless-runner disabled.
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { samePath } from './snapshots.mjs'
export const name = 'replay-fixture'
export const inject = ['sessionData', 'sessionPersistence', 'sessions']
export function apply(ctx) {
  const exit = ctx.get('appExit')
  void seed(ctx).then(() => exit(0), err => { console.error(err); exit(1) })
}
async function seed(ctx) {
  if (!process.env.DSH_HOME || !samePath(resolve(process.cwd(), '../home'), process.env.DSH_HOME) ||
      !process.cwd().includes('dsh-replay-test-')) throw new Error('Run via smoke.test.mjs')
  const d = await ctx.sessionData.create('session-replay-test', { cwd: process.cwd() })
  const s = ctx.sessions.prepare(d, { mode: 'create' })
  const detach = ctx.sessions.enter(s)
  ctx.sessions.announce(s)
  s.append('turn/start', { turn: 1 })
  s.append('step/start', { turn: 1, step: 1 })
  s.append('user/message', { id: 'msg-replay-test', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'Check the first version' }] }, { surfaceOp: 'append' })
  writeFileSync('example.txt', 'first')
  s.append('step/end', { turn: 1, step: 1 })
  s.append('step/start', { turn: 1, step: 2 })
  writeFileSync('example.txt', 'second')
  s.append('step/end', { turn: 1, step: 2 })
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await ctx.sessions.flush(s)
  detach()
  await d.close()
}
