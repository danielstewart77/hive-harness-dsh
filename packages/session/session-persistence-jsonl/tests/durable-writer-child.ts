/** IPC-controlled writer: preparation finishes before the parent releases any append. */
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

const root = process.argv[2]!
const id = SessionId(process.argv[3]!)
const ctx = new Context()
await ctx.plugin(SessionStore)
const fiber = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
try {
  const loaded = await ctx.sessionPersistence.load(id)
  process.send!({ kind: 'ready', seqs: loaded.events.map(event => event.seq), pid: process.pid })
  await new Promise<void>(resolve => process.once('message', () =>{  resolve() }))
  try {
    await ctx.sessionPersistence.append(id, [
      { type: 'turn/start', seq: 2, time: process.pid, data: { turn: 2 } },
      { type: 'turn/end', seq: 3, time: process.pid, data: { turn: 2, reason: { kind: 'completed' } } },
    ])
    process.send!({ kind: 'result', ok: true })
  } catch (error) {
    process.send!({ kind: 'result', ok: false, error: String(error), code: (error as NodeJS.ErrnoException).code })
  }
} finally {
  await fiber.dispose()
  process.disconnect()
}
