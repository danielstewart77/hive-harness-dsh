/** Independent coordinators must not commit overlapping sequences to one durable head. */
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { scanLog } from '../src/format.ts'

const repo = fileURLToPath(new URL('../../../..', import.meta.url))
const childBin = fileURLToPath(new URL('./durable-writer-child.ts', import.meta.url))
const id = SessionId('independent-durable-writers')
const header = { version: SESSION_FORMAT_VERSION, id, createdAt: 1000 }
const nextEvents: SessionEvent[] = [
  { type: 'turn/start', seq: 2, time: 3, data: { turn: 2 } },
  { type: 'turn/end', seq: 3, time: 4, data: { turn: 2, reason: { kind: 'completed' } } },
]
const events: SessionEvent[] = [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
]

function rawSeqs(bytes: Buffer): number[] {
  return bytes.toString('utf8').trimEnd().split('\n').slice(1)
    .map(line => (JSON.parse(line) as { seq: number }).seq)
}

async function mount(root: string) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return { persistence: ctx.sessionPersistence, dispose: () => fiber.dispose() }
}

interface ChildMessage {
  kind: 'ready' | 'result'
  seqs?: number[]
  pid?: number
  ok?: boolean
  error?: string
  code?: string
}

function writer(root: string) {
  // The shared launcher selects source workspace resolution locally and published exports in lib lanes.
  const launch = resolveExampleLaunch({
    srcBin: childBin, libBin: childBin, tsconfigPath: join(repo, 'tsconfig.base.json'),
    configArgs: [root, id],
  })
  const child = spawn(launch.command, launch.args, {
    cwd: root,
    env: { ...launch.env, PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, 'home') },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let stderr = ''
  child.stderr!.on('data', (data) => { stderr += String(data) })
  const messages: ChildMessage[] = []
  const waiting: ((message: ChildMessage) => void)[] = []
  child.on('message', (message) => {
    const next = waiting.shift()
    if (next) next(message as ChildMessage)
    else messages.push(message as ChildMessage)
  })
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`writer exit ${code}/${signal}: ${stderr}`))
    })
  })
  // Install rejection handling immediately; cleanup still awaits the original result.
  void done.catch(() => undefined)
  return {
    child, done,
    next: () => new Promise<ChildMessage>((resolve, reject) => {
      const message = messages.shift()
      if (message) resolve(message)
      else {
        waiting.push(resolve)
        void done.then(() =>{  reject(new Error(`writer exited before IPC message: ${stderr}`)) }, reject)
      }
    }),
  }
}

describe('JSONL independent durable writers', () => {
  it.each([false, true])('fences concurrent first materialization (different cwd: %s)', async (differentCwd) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-first-materialization-'))
    const mounts = [await mount(root), await mount(root)]
    const headers = [
      { ...header, cwd: join(root, 'workspace-a') },
      { ...header, cwd: join(root, differentCwd ? 'workspace-b' : 'workspace-a') },
    ]
    try {
      // Both coordinators record lazy creation before either materializes the identity.
      await Promise.all(mounts.map((backend, index) => backend.persistence.create(headers[index]!)))
      const results = await Promise.allSettled(mounts.map(backend => backend.persistence.append(id, events)))
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      const loser = results.find(result => result.status === 'rejected')
      if (loser?.status !== 'rejected') throw new Error('expected one rejected competing materialization')
      expect(loser.reason).toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      const winnerIndex = results.findIndex(result => result.status === 'fulfilled')
      const winner = mounts[winnerIndex]!
      const location = winner.persistence.locate(headers[winnerIndex]!)
      if (location?.kind !== 'jsonl') throw new Error('expected JSONL location')
      const bytes = await readFile(location.path)
      expect(scanLog(bytes).events.map(event => event.seq)).toEqual([0, 1])
      expect((await winner.persistence.load(id)).meta.cwd).toBe(headers[winnerIndex]!.cwd)
      if (differentCwd) {
        const otherIndex = 1 - winnerIndex
        const other = mounts[otherIndex]!.persistence.locate(headers[otherIndex]!)
        if (other?.kind !== 'jsonl') throw new Error('expected JSONL location')
        await expect(stat(other.path)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      expect(await readFile(location.path)).toEqual(bytes)
    } finally {
      await Promise.all(mounts.map(backend => backend.dispose()))
      await rm(root, { recursive: true, force: true })
    }
  })
  it('rejects a stale independent context without changing durable bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-writer-contexts-'))
    const first = await mount(root)
    const second = await mount(root)
    try {
      await first.persistence.create(header)
      await first.persistence.append(id, events)
      const path = first.persistence.locate(header)
      if (path?.kind !== 'jsonl') throw new Error('expected JSONL location')
      expect((await first.persistence.load(id)).events).toEqual(events)
      expect((await second.persistence.load(id)).events).toEqual(events)
      await first.persistence.append(id, nextEvents)
      const committed = await readFile(path.path)
      const loser = await second.persistence.append(id, nextEvents).then(
        () => ({ ok: true, error: '', code: undefined }),
        (error: unknown) => ({ ok: false, error: String(error), code: (error as NodeJS.ErrnoException).code }),
      )
      const after = await readFile(path.path)
      console.info('independent-context evidence', JSON.stringify({ loser, beforeSeqs: rawSeqs(committed), afterSeqs: rawSeqs(after), bytesUnchanged: committed.equals(after) }))
      expect(loser.ok).toBe(false)
      expect(loser.code).toBe('SESSION_WRITER_CONFLICT')
      expect(loser.error).toMatch(/stale|conflict|concurrent|revision|head|seq/i)
      expect(after).toEqual(committed)
      expect(scanLog(after).events.map(event => event.seq)).toEqual([0, 1, 2, 3])
    } finally {
      await Promise.all([first.dispose(), second.dispose()])
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects the stale head in an actual second process after both processes load it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-writer-processes-'))
    const seed = await mount(root)
    const children: ReturnType<typeof writer>[] = []
    try {
      await seed.persistence.create(header)
      await seed.persistence.append(id, events)
      const location = seed.persistence.locate(header)
      if (location?.kind !== 'jsonl') throw new Error('expected JSONL location')
      children.push(writer(root), writer(root))
      const [first, second] = children as [ReturnType<typeof writer>, ReturnType<typeof writer>]
      const ready = await Promise.all(children.map(child => child.next()))
      expect(ready.map(message => message.kind)).toEqual(['ready', 'ready'])
      expect(ready.map(message => message.seqs)).toEqual([[0, 1], [0, 1]])
      expect(new Set(ready.map(message => message.pid)).size).toBe(2)
      first.child.send('append')
      expect(await first.next()).toMatchObject({ kind: 'result', ok: true })
      const committed = await readFile(location.path)
      second.child.send('append')
      const loser = await second.next()
      const after = await readFile(location.path)
      console.info('two-process evidence', JSON.stringify({ ready, loser, beforeSeqs: rawSeqs(committed), afterSeqs: rawSeqs(after), bytesUnchanged: committed.equals(after) }))
      expect(loser.ok).toBe(false)
      expect(loser.code).toBe('SESSION_WRITER_CONFLICT')
      expect(loser.error).toMatch(/stale|conflict|concurrent|revision|head|seq/i)
      expect(after).toEqual(committed)
      expect(scanLog(after).events.map(event => event.seq)).toEqual([0, 1, 2, 3])
      await Promise.all(children.map(child => child.done))
    } finally {
      for (const child of children) if (child.child.exitCode === null) child.child.kill('SIGKILL')
      await Promise.allSettled(children.map(child => child.done))
      await seed.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 45_000)
})
