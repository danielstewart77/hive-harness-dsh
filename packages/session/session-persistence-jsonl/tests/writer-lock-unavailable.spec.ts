/** A build that cannot load the lock library says so when the store starts. */
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

// The native library is where this process stops being ours: here it is a
// build that shipped without the binary for this platform.
vi.mock('koffi', () => { throw new Error('no native build was found for this platform') })

it('fails the session store at start, naming the lock library, when the library cannot be loaded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-no-writer-lock-'))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  try {
    await expect(ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' }))
      .rejects.toThrow(/session writer lock is unavailable.*koffi/s)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
