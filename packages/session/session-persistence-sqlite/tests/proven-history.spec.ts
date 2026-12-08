/** A writer that has stopped rereading its rows still sees another writer's change. */
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const turn = (n: number): SessionEvent[] => [
  { type: 'turn/start', seq: (n - 1) * 2, time: n * 2, data: { turn: n } },
  { type: 'turn/end', seq: (n - 1) * 2 + 1, time: n * 2 + 1, data: { turn: n, reason: { kind: 'completed' } } },
]

async function mount(path: string): Promise<{ backend: SqliteSessionPersistence; ctx: Context }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SqliteSessionPersistence, { path })
  return { backend: ctx.sessionPersistence as SqliteSessionPersistence, ctx }
}

describe('a writer whose history was already compared', () => {
  it('is refused when a second backend on the same database appended between two of its appends', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-proven-'))
    const first = await mount(join(root, 'sessions.db'))
    const second = await mount(join(root, 'sessions.db'))
    const id = SessionId('proven-history-second-backend')
    const meta = { version: SESSION_FORMAT_VERSION, id, createdAt: 1 }
    try {
      await first.backend.create(meta)
      await first.backend.append(id, turn(1))
      await first.backend.append(id, turn(2))
      await second.backend.load(id)
      await second.backend.append(id, turn(3))

      await expect(first.backend.append(id, turn(3).map(event => ({ ...event, time: 99 }))))
        .rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      // The winner's turn is what is stored, and the winner carries on.
      expect((await second.backend.loadStored(id))?.events).toEqual([...turn(1), ...turn(2), ...turn(3)])
      await expect(second.backend.append(id, turn(4))).resolves.toBeUndefined()
    } finally {
      await first.ctx.fiber.dispose()
      await second.ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses a caller whose history array was not extended with what it appended', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-proven-'))
    const { backend, ctx } = await mount(join(root, 'sessions.db'))
    const meta = { version: SESSION_FORMAT_VERSION, id: SessionId('proven-history-short-array'), createdAt: 1 }
    const history: SessionEvent[] = []
    try {
      await backend.appendBatch(meta, turn(1), false, history)
      // The same array, still empty: it is not the stored history.
      await expect(backend.appendBatch(meta, turn(2), true, history))
        .rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect((await backend.loadStored(meta.id))?.events).toEqual(turn(1))
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
