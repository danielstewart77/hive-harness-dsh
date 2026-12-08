import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/schema.ts'
import { runExpectedHistoryContract } from '../../session-persistence/tests/expected-history-contract.ts'

runExpectedHistoryContract('sqlite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-prefix-'))
  const path = join(root, 'sessions.db')
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SqliteSessionPersistence, { path })
  const backend = ctx.sessionPersistence as SqliteSessionPersistence
  const db = openDatabase(path, 'wal')
  return {
    backend,
    replace: async (header, events) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const update = db.prepare('UPDATE events SET data = ? WHERE session_id = ? AND seq = ?')
        for (const event of events) update.run(JSON.stringify(event.data), header.id, event.seq)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    bytes: async id => Buffer.from(JSON.stringify(
      db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq').all(id),
    )),
    dispose: async () => {
      db.close()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
})
