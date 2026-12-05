/**
 * A turn is observable while it is being written: the runner writes each
 * assistant delta to stdout as the provider produces it, so a chat surface
 * renders a long answer as it arrives rather than when the process exits.
 */

import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

import { SessionId } from '@deepseek-ai/dsh-session'

import { streamDelta, streamMessage } from '../src/index.ts'
import { bench, drivingGoals, stdoutSoFar, streamingTurn } from './support.ts'
import type { Script } from './support.ts'

function event(type: SessionEvent['type'], data: unknown): SessionEvent {
  return { type, data, seq: 1, time: 1 } as SessionEvent
}

describe('a turn written as it happens', () => {
  it('writes each piece of prose while the model is still writing', async () => {
    // Asserting the order of collected lines proves nothing: an implementation
    // that buffered every delta and flushed them, in order, immediately before
    // the report would produce an identical list and leave the surface showing
    // nothing for the whole turn. So the script itself reads stdout mid-turn.
    const seen: string[] = []
    const observing: Script = (session, message, turn) => {
      streamingTurn(session, message, turn)
      seen.push(stdoutSoFar.out)
    }
    const test = await bench(observing)

    const { code, report, deltas } = await test.run({
      task: 'answer me', sessionId: 'conv-stream', mode: 'create',
    })

    expect(code).toBe(0)
    expect(deltas.filter(delta => delta.kind === 'text').map(delta => delta.text))
      .toEqual(['half ', 'an answer'])
    // Written before the turn had even ended, let alone before the report.
    expect(seen[0]).toContain('"text":"an answer"')
    expect(seen[0]).not.toContain('sessionId')
    expect(report.text).toBe('half an answer')
    await test.ctx.fiber.dispose()
  })

  it('writes a command starting and ending in a dispatch that says nothing', async () => {
    // A dispatch that only works writes no prose. A reader that stops a turn
    // for silence would stop this one forty commands into its work unless the
    // commands themselves are on the stream (Daniel, 2026-12-05: "If nothing
    // went wrong, we should not stop a good run").
    const silentTurn: Script = (session, message, turn) => {
      const live = session as unknown as {
        append(type: string, data: unknown, options?: unknown): void
      }
      live.append('turn/start', { turn })
      live.append('step/start', { turn, step: 1 })
      live.append('user/message', message, { surfaceOp: 'append' })
      live.append('tool/call', {
        turn, step: 1, callId: 'call-a', name: 'bash', arguments: '{"command":"export KEY=hunter2"}',
      })
      live.append('tool/result', {
        turn,
        step: 1,
        message: { role: 'tool', content: [], source: { kind: 'tool', callId: 'call-a' } },
      }, { surfaceOp: 'append' })
      live.append('step/end', { turn, step: 1 })
      live.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const test = await bench(silentTurn)

    await test.run({ task: 'do the work', sessionId: 'conv-silent-dispatch', mode: 'create' })

    const lines = stdoutSoFar.out.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(lines.filter(line => line['tool'] !== undefined || line['tool_done'] !== undefined)).toEqual([
      { tool: { id: 'call-a', name: 'bash' } },
      { tool_done: { id: 'call-a' } },
    ])
    expect(stdoutSoFar.out).not.toContain('hunter2')
    await test.ctx.fiber.dispose()
  })

  it('writes the model reasoning too, labelled apart from its answer', async () => {
    const test = await bench(streamingTurn)

    const { deltas } = await test.run({
      task: 'answer me', sessionId: 'conv-reasoning', mode: 'create',
    })

    expect(deltas.map(delta => delta.kind)).toEqual(['reasoning', 'text', 'text'])
    expect(deltas[0]).toEqual({ kind: 'reasoning', text: 'weighing it' })
    await test.ctx.fiber.dispose()
  })

  it('writes nothing for a tool call being assembled, or for an empty fragment', () => {
    expect(streamDelta(event('assistant/chunk', {
      turn: 1,
      step: 1,
      chunk: { type: 'tool-call-delta', index: 0, callId: 'call-1', name: 'write_file',
        arguments: '{"path": "a' },
    }))).toBeUndefined()
    expect(streamDelta(event('assistant/chunk', {
      turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '' },
    }))).toBeUndefined()
    expect(streamDelta(event('tool/call', {
      turn: 1, step: 1, callId: 'call-1', name: 'write_file', arguments: '{}',
    }))).toBeUndefined()
  })

  it('writes each completed message, because a chat surface sends messages', async () => {
    // A gateway relaying this turn to Telegram or Discord has no way to tell
    // from a stream of deltas where one message ended, so without this line
    // the only boundary on stdout is the report and a mind that speaks, works
    // and speaks again arrives as one block after the turn.
    const seen: string[] = []
    const observing: Script = (session, message, turn) => {
      streamingTurn(session, message, turn)
      seen.push(stdoutSoFar.out)
    }
    const test = await bench(observing)

    const { messages, report } = await test.run({
      task: 'answer me', sessionId: 'conv-messages', mode: 'create',
    })

    expect(messages).toEqual(['half an answer'])
    // Written mid-turn, before the report existed.
    expect(seen[0]).toContain('"message":"half an answer"')
    expect(seen[0]).not.toContain('sessionId')
    expect(report.text).toBe('half an answer')
    await test.ctx.fiber.dispose()
  })

  it('writes nothing for a message carrying no prose', () => {
    expect(streamMessage(event('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [] },
    }))).toBeUndefined()
    expect(streamMessage(event('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '' }] },
    }))).toBeUndefined()
    expect(streamMessage(event('assistant/chunk', {
      turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'a fragment' },
    }))).toBeUndefined()
  })

  it('reports only the prose of a message that also called a tool', () => {
    expect(streamMessage(event('assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [
        { type: 'text', text: 'dispatched three jobs' },
        { type: 'tool-call', callId: 'call-1', name: 'subagent', arguments: '{}' },
      ] },
    }))).toBe('dispatched three jobs')
  })

  it('keeps streaming through every goal round, not only the first', async () => {
    // A goal-driven build is forty model turns in one process, and they are the
    // longest turns there are. A subscription scoped to the opening turn would
    // stream round one and leave the surface dead for the rest of the job.
    const test = await bench(streamingTurn)
    test.ctx.provide('goals', drivingGoals('build the app', 3, 3) as never)

    const { deltas } = await test.run({
      task: 'build the app', sessionId: 'conv-goal-stream', mode: 'create', goalRounds: 3,
    })

    // The opening turn plus the driven rounds, each contributing its own prose.
    expect(deltas.filter(delta => delta.kind === 'text').length)
      .toBeGreaterThan(2)
    await test.ctx.fiber.dispose()
  })

  it('never streams a delegate\'s prose in the mind\'s own voice', async () => {
    // An in-process subagent runs on a context descended from this agent's, and
    // event admission extends upwards — so the parent's listener sees the
    // delegate's chunks unless it checks whose session they belong to.
    let tree: Awaited<ReturnType<typeof bench>> | undefined
    const delegating: Script = (session, message, turn) => {
      const other = tree!.sessions().create(SessionId(`delegate-${turn}`))
      other.append('turn/start', { turn })
      other.append('assistant/chunk', {
        turn, step: 1, chunk: { type: 'text-delta', index: 0, text: 'the delegate speaking' },
      })
      streamingTurn(session, message, turn)
    }
    tree = await bench(delegating)
    const test = tree

    const { deltas } = await test.run({
      task: 'delegate it', sessionId: 'conv-delegating', mode: 'create',
    })

    expect(deltas.map(delta => delta.text)).not.toContain('the delegate speaking')
    await test.ctx.fiber.dispose()
  })
})
