import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import { logPath, toHeaderLine } from '../src/format.ts'
import { runExpectedHistoryContract } from '../../session-persistence/tests/expected-history-contract.ts'

runExpectedHistoryContract('jsonl', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-prefix-'))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  const backend = ctx.sessionPersistence as JsonlSessionPersistence
  const path = (id: Parameters<typeof logPath>[2]) => logPath(root, '/work', id, 'none')
  return {
    backend,
    replace: async (header, events) => {
      await writeFile(path(header.id), [
        JSON.stringify(toHeaderLine(header)), ...events.map(event => JSON.stringify(event)), '',
      ].join('\n'))
    },
    bytes: id => readFile(path(id)),
    touch: async (id) => {
      const before = await stat(path(id))
      await utimes(path(id), before.atime, new Date(before.mtimeMs + 10_000))
      expect((await stat(path(id))).mtimeMs).not.toBe(before.mtimeMs)
    },
    dispose: async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
})
