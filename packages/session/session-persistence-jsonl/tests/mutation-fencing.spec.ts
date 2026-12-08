/** Repair and failed-append cleanup cannot erase another coordinator's commit. */
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { appendFile, mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { scanLog } from '../src/format.ts'

const id = SessionId('mutation-fence')
const meta = { version: SESSION_FORMAT_VERSION, id, createdAt: 1 }
const baseline: SessionEvent[] = [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
  { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
]
const continuation: SessionEvent[] = [
  { type: 'turn/start', seq: 2, time: 3, data: { turn: 2 } },
  { type: 'turn/end', seq: 3, time: 4, data: { turn: 2, reason: { kind: 'completed' } } },
]

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mutation-fencing-'))
  const contexts: Context[] = []
  async function mount() {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    return ctx.sessionPersistence as JsonlSessionPersistence
  }
  const first = await mount()
  const second = await mount()
  await first.create(meta)
  await first.append(id, baseline)
  const path = first.locate(meta).path
  return { first, second, path, dispose: async () => {
    await Promise.all(contexts.map(ctx => ctx.fiber.dispose()))
    await rm(root, { recursive: true, force: true })
  } }
}

describe('JSONL mutation fencing', () => {
  it('rejects stale synthetic closers after another writer finishes the real turn', async () => {
    const f = await fixture()
    let committed: Buffer | undefined
    try {
      await f.first.append(id, continuation.slice(0, 1))
      const repair = f.second.commitRepair.bind(f.second)
      vi.spyOn(f.second, 'commitRepair').mockImplementation(async (...args) => {
        await f.first.append(id, continuation.slice(1))
        committed = await readFile(f.path)
        return repair(...args)
      })
      await expect(f.second.load(id)).rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect(await readFile(f.path)).toEqual(committed)
      expect(scanLog(await readFile(f.path)).events).toEqual([...baseline, ...continuation])
    } finally { await f.dispose() }
  })

  it('rejects a stale torn-tail truncation after a competing repair and commit', async () => {
    const f = await fixture()
    let committed: Buffer | undefined
    try {
      await appendFile(f.path, '{"torn":')
      const repair = f.second.commitRepair.bind(f.second)
      vi.spyOn(f.second, 'commitRepair').mockImplementation(async (...args) => {
        await f.first.load(id)
        await f.first.append(id, continuation)
        committed = await readFile(f.path)
        return repair(...args)
      })
      await expect(f.second.load(id)).rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect(await readFile(f.path)).toEqual(committed)
      expect(scanLog(await readFile(f.path)).events).toEqual([...baseline, ...continuation])
    } finally { await f.dispose() }
  })

  it('holds exclusion through failed fsync and rollback, then admits the competing writer', async () => {
    const f = await fixture()
    let spy: { mockRestore: () => void } | undefined
    try {
      await f.second.load(id)
      const before = await readFile(f.path)
      const handle = await open(f.path, 'r')
      const proto = Object.getPrototypeOf(handle) as { sync: () => Promise<void> }
      await handle.close()
      const sync = proto.sync
      let failed = false
      let conflict: unknown
      spy = vi.spyOn(proto, 'sync').mockImplementation(async function (this: unknown) {
        if (!failed) {
          failed = true
          try { await f.second.append(id, continuation) } catch (error) { conflict = error }
          throw new Error('simulated append fsync failure')
        }
        return sync.call(this)
      })
      await expect(f.first.append(id, continuation)).rejects.toThrow('simulated append fsync failure')
      expect(conflict).toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect(await readFile(f.path)).toEqual(before)
      spy.mockRestore()
      await f.second.append(id, continuation)
      const committed = await readFile(f.path)
      await expect(f.first.append(id, continuation)).rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect(await readFile(f.path)).toEqual(committed)
      expect(scanLog(committed).events).toEqual([...baseline, ...continuation])
    } finally { spy?.mockRestore(); await f.dispose() }
  })
})
