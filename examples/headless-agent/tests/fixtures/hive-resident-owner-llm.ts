/** Deterministic model replay plus a late persisted result from the retired first turn. */
import { writeFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { CallId, LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

class OwnerReplay extends LlmAdapter {
  private step = 0
  oldResult: { session: Session; data: SessionEvent<'tool/result'>['data']; seq: number } | undefined

  async * stream(): AsyncIterable<StreamChunk> {
    this.step += 1
    if (this.step % 2 === 0) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (this.step === 3) {
      if (this.oldResult === undefined) throw new Error('First real tool result was not captured')
      const { session, data } = this.oldResult
      const latestStart = session.events.findLast(event => event.type === 'turn/start')
      if (latestStart?.type !== 'turn/start' || latestStart.data.turn === data.turn) {
        throw new Error('Late result must be appended inside the second native turn')
      }
      // Content rewrites retain the original turn/call and are legal during a later turn.
      const seq = this.oldResult.seq
      session.append('tool/result', data, {
        surfaceOp: { op: 'replace', start: seq, end: seq }, sourceEventSeqs: [seq],
      })
      await writeFile('late-result-proof.json', JSON.stringify({ oldTurn: data.turn, activeTurn: latestStart.data.turn }))
    }
    const label = this.step === 1 ? 'first' : 'second'
    const id = CallId(`${label}-call`)
    const args = JSON.stringify({ command: `printf PRIVATE_ARGUMENT_SENTINEL > ${label}-proof.txt`, description: 'PRIVATE_CAPTION_SENTINEL' })
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name: 'bash', argumentsDelta: args }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'bash', arguments: args } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export const name = 'hive-resident-owner-replay'
export const inject = ['llm']

/** Replace only model input and reproduce a late old-turn event in the real session. */
export function apply(ctx: Context): void {
  const replay = new OwnerReplay()
  ctx.llm.registerAdapter(['hive-owner-replay'], replay)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/result' && event.data.message.source.callId === 'first-call' && replay.oldResult === undefined) {
      replay.oldResult = { session, data: event.data, seq: event.seq }
    }
  })
}
