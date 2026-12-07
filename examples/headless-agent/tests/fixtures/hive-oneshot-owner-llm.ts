/** Model-only replay that lawfully rewrites a resumed session's old tool result. */
import { writeFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { CallId, LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

class OneShotReplay extends LlmAdapter {
  session: Session | undefined
  private step = 0

  async * stream(): AsyncIterable<StreamChunk> {
    this.step += 1
    if (this.step === 2) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const resumed = process.env.DSH_ONESHOT_OWNER_MODE === 'resume'
    const session = this.session
    if (session === undefined) throw new Error('Replay requires the real requesting session')
    if (resumed) {
      const old = session.events.find(event => event.type === 'tool/result' && event.data.message.source.callId === 'c1')
      const current = session.events.findLast(event => event.type === 'turn/start')
      if (old?.type !== 'tool/result' || current?.type !== 'turn/start' || old.data.turn >= current.data.turn) {
        throw new Error('Resume must retain the first process result and open a later native turn')
      }
      // A content rewrite retains original execution identity and passes the session invariant.
      session.append('tool/result', old.data, {
        surfaceOp: { op: 'replace', start: old.seq, end: old.seq }, sourceEventSeqs: [old.seq],
      })
      await writeFile('oneshot-late-proof.json', JSON.stringify({ oldTurn: old.data.turn, activeTurn: current.data.turn, callId: old.data.message.source.callId }))
    }
    const id = CallId(resumed ? 'c2' : 'c1')
    const args = JSON.stringify({ command: `printf PRIVATE_ARGUMENT_SENTINEL > ${id}-proof.txt`, description: 'PRIVATE_CAPTION_SENTINEL' })
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name: 'bash', argumentsDelta: args }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'bash', arguments: args } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export const name = 'hive-oneshot-owner-replay'
export const inject = ['llm']

/** Install deterministic input while retaining real session, tools, persistence and execution. */
export function apply(ctx: Context): void {
  const replay = new OneShotReplay()
  ctx.llm.registerAdapter(['hive-oneshot-replay'], replay)
  ctx.on('agent/request', async ({ agent }, next) => {
    replay.session = agent.session
    return next()
  })
}
