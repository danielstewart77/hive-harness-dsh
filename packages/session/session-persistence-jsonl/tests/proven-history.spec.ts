/** A writer that has stopped rereading the log still sees another writer's change. */
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const turn = (n: number): SessionEvent[] => [
  { type: 'turn/start', seq: (n - 1) * 2, time: n * 2, data: { turn: n } },
  { type: 'turn/end', seq: (n - 1) * 2 + 1, time: n * 2 + 1, data: { turn: n, reason: { kind: 'completed' } } },
]

async function mount(root: string): Promise<{ backend: JsonlSessionPersistence; ctx: Context }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return { backend: ctx.sessionPersistence as JsonlSessionPersistence, ctx }
}

describe('a writer whose history was already compared', () => {
  it('is refused once another writer has appended, however many of its own appends went through first', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-proven-history-'))
    const { backend, ctx } = await mount(root)
    const id = SessionId('proven-history-outside-writer')
    const meta = { version: SESSION_FORMAT_VERSION, id, createdAt: 1 }
    try {
      await backend.create(meta)
      // Three appends of its own: after the first, the backend has compared
      // this writer's history and goes on the log's revision alone.
      await backend.append(id, turn(1))
      await backend.append(id, turn(2))
      await backend.append(id, turn(3))
      const path = backend.locate(meta).path
      // A writer that takes no lock and asks nobody: one more turn on the end.
      await appendFile(path, turn(4).map(event => JSON.stringify(event) + '\n').join(''))
      const outside = await readFile(path)

      await expect(backend.append(id, turn(4).map(event => ({ ...event, time: 99 }))))
        .rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect((await readFile(path)).equals(outside)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses a caller whose history array was not extended with what it appended', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-proven-history-'))
    const { backend, ctx } = await mount(root)
    const meta = { version: SESSION_FORMAT_VERSION, id: SessionId('proven-history-short-array'), createdAt: 1 }
    const history: SessionEvent[] = []
    try {
      await backend.appendBatch(meta, turn(1), false, history)
      const stored = await readFile(backend.locate(meta).path)
      // The same array, still empty: it is not the stored history.
      await expect(backend.appendBatch(meta, turn(2), true, history))
        .rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect((await readFile(backend.locate(meta).path)).equals(stored)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('is refused when a second backend on the same folder appended between two of its appends', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-proven-history-'))
    const first = await mount(root)
    const second = await mount(root)
    const id = SessionId('proven-history-second-backend')
    const meta = { version: SESSION_FORMAT_VERSION, id, createdAt: 1 }
    try {
      await first.backend.create(meta)
      await first.backend.append(id, turn(1))
      await first.backend.append(id, turn(2))
      await second.backend.load(id)
      await second.backend.append(id, turn(3))
      const path = first.backend.locate(meta).path
      const winner = await readFile(path)

      await expect(first.backend.append(id, turn(3).map(event => ({ ...event, time: 99 }))))
        .rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect((await readFile(path)).equals(winner)).toBe(true)
      // And the one that was not stale carries on.
      await expect(second.backend.append(id, turn(4))).resolves.toBeUndefined()
    } finally {
      await first.ctx.fiber.dispose()
      await second.ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
