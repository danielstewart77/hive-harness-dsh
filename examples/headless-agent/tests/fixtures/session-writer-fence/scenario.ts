/** Competing coordinators loaded independently against a private JSONL history. */
import type { Context } from '@deepseek-ai/cordis'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { SESSION_FORMAT_VERSION, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** Fixture plugin name. */
export const name = 'session-writer-fence-scenario'
/** Require the assembled application's session and persistence services. */
export const inject = ['sessions', 'sessionPersistence', 'agents']

function closedTurn(seq: number, turn: number): SessionEvent[] {
  return [
    { type: 'turn/start', seq, time: seq + 1, data: { turn } },
    { type: 'turn/end', seq: seq + 1, time: seq + 2, data: { turn, reason: { kind: 'completed' } } },
  ]
}

/**
 * Load both coordinators at the same durable head, commit the winner, and expose the stale refusal.
 * @param ctx - services supplied by the headless application's Loader tree.
 * @returns after both the attempted write and independent evidence files are durable.
 */
export async function apply(ctx: Context): Promise<void> {
  const id = SessionId('assembled-stale-writer')
  const meta = { version: SESSION_FORMAT_VERSION, id, createdAt: 1, cwd: process.cwd() }
  await ctx.sessionPersistence.create(meta)
  await ctx.sessionPersistence.append(id, closedTurn(0, 1))
  const stale = await boot('independent-session-writer', fileURLToPath(new URL('./independent.cordis.yml', import.meta.url)))
  try {
    await ctx.sessionPersistence.load(id)
    await stale.sessionPersistence.load(id)
    await ctx.sessionPersistence.append(id, closedTurn(2, 2))
    const location = ctx.sessionPersistence.locate(meta)
    if (location === undefined || location.kind !== 'jsonl') throw new Error('expected JSONL history location')
    const winning = await readFile(location.path)
    await writeFile('winning-history.jsonl', winning)
    await writeFile('history-path.txt', location.path)
    let refusal: unknown
    try {
      await stale.sessionPersistence.append(id, closedTurn(2, 3))
    } catch (error: unknown) {
      refusal = error
    }
    const after = await readFile(location.path)
    await writeFile('after-stale-history.jsonl', after)
    process.stdout.write(`${JSON.stringify({ type: 'writer_fence', persistedHistoryUnchanged: winning.equals(after) })}\n`)
    if (refusal === undefined) throw new Error('stale writer unexpectedly succeeded')
    if (!(refusal instanceof Error)) throw refusal
    process.stderr.write(`${refusal.message}\n`)
    process.exitCode = 1
  } finally {
    await stale.fiber.dispose()
  }
}
