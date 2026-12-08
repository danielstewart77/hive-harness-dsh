/** One-shot invocation ownership through the real SessionStore and runner. */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GoalDriving } from '../src/index.ts'
import { bench, stdoutSoFar, view } from './support.ts'

function progress() {
  return stdoutSoFar.out.trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => 'tool' in line || 'tool_done' in line)
}
function call(session: Session, turn: number, step: number, id: string) {
  session.append('tool/call', { turn, step, callId: id as never, name: 'bash', arguments: '{}' })
}
function done(session: Session, turn: number, step: number, id: string) {
  return session.append('tool/result', { turn, step, message: {
    role: 'tool', content: [], source: { kind: 'tool', callId: id },
  } as never }, { surfaceOp: 'append' })
}
const replacements = new WeakMap<Session, Map<number, number>>()
function rewrite(session: Session, seq: number) {
  const old = session.events.find(event => event.seq === seq)
  if (old?.type !== 'tool/result') throw new Error('missing original tool result')
  // A lawful persisted surface replacement retains its execution identity.
  const current = replacements.get(session) ?? new Map<number, number>()
  replacements.set(session, current)
  const target = current.get(seq) ?? seq
  const replacement = session.append('tool/result', old.data, {
    surfaceOp: { op: 'replace', start: target, end: target }, sourceEventSeqs: [...new Set([old.seq, target])],
  })
  current.set(seq, replacement.seq)
}
const startLine = (id: string) => ({ tool: { id, name: 'bash' } })
const doneLine = (id: string) => ({ tool_done: { id } })

describe('one-shot call ownership', () => {
  it('creates c1 then resumes c2 without emitting lawful old-result rewrites as current activity', async () => {
    let oldSeq = -1
    const test = await bench((session, message, turn) => {
      session.append('turn/start', { turn })
      session.append('step/start', { turn, step: 1 })
      session.append('user/message', message, { surfaceOp: 'append' })
      if (turn === 2) {
        rewrite(session, oldSeq)
        expect(progress()).toEqual([]) // Gate before the current call exists.
      }
      call(session, turn, 1, `c${turn}`)
      expect(progress()).toEqual([startLine(`c${turn}`)])
      const result = done(session, turn, 1, `c${turn}`)
      if (turn === 1) oldSeq = result.seq
      if (turn === 2) rewrite(session, oldSeq)
      expect(progress()).toEqual([startLine(`c${turn}`), doneLine(`c${turn}`)])
      session.append('step/end', { turn, step: 1 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    })
    try {
      expect((await test.run({ task: 'first', sessionId: 'one-shot-rewrite', mode: 'create' })).code).toBe(0)
      expect((await test.run({ task: 'second', sessionId: 'one-shot-rewrite', mode: 'resume' })).code).toBe(0)
      expect(progress()).toEqual([startLine('c2'), doneLine('c2')])
    } finally { await test.ctx.fiber.dispose() }
  })

  it('rejects unknown, duplicate and wrong-step rewrites while permitting later-step stable ID reuse', async () => {
    const test = await bench((session, message, turn) => {
      session.append('turn/start', { turn })
      session.append('user/message', message, { surfaceOp: 'append' })
      session.append('step/start', { turn, step: 1 })
      // Surface writes are intentionally not execution appends: their original
      // identities may be stale or unrecognized without breaking native execution.
      const unknown = done(session, turn, 1, 'unknown')
      rewrite(session, unknown.seq)
      expect(progress()).toEqual([])
      call(session, turn, 1, 'stable')
      call(session, turn, 1, 'stable')
      const first = done(session, turn, 1, 'stable')
      rewrite(session, first.seq)
      expect(progress()).toEqual([startLine('stable'), doneLine('stable')])
      session.append('step/end', { turn, step: 1 })
      session.append('step/start', { turn, step: 2 })
      call(session, turn, 2, 'stable')
      rewrite(session, first.seq)
      done(session, turn, 3, 'stable')
      expect(progress()).toEqual([startLine('stable'), doneLine('stable'), startLine('stable')])
      const second = done(session, turn, 2, 'stable')
      rewrite(session, second.seq)
      call(session, turn, 2, 'stable')
      session.append('step/end', { turn, step: 2 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      rewrite(session, second.seq)
    })
    try {
      expect((await test.run({ task: 'two steps', sessionId: 'one-shot-stable', mode: 'create' })).code).toBe(0)
      expect(progress()).toEqual([startLine('stable'), doneLine('stable'), startLine('stable'), doneLine('stable')])
    } finally { await test.ctx.fiber.dispose() }
  })

  it('preserves every admitted goal round and stable ID reuse while suppressing prior-round rewrites', async () => {
    let previousSeq = -1
    const expected: Record<string, unknown>[] = []
    const test = await bench((session, message, turn) => {
      session.append('turn/start', { turn })
      session.append('user/message', message, { surfaceOp: 'append' })
      session.append('step/start', { turn, step: 1 })
      if (previousSeq !== -1) rewrite(session, previousSeq)
      expect(progress()).toEqual(expected)
      call(session, turn, 1, 'round-stable')
      expected.push(startLine('round-stable'))
      if (previousSeq !== -1) rewrite(session, previousSeq)
      expect(progress()).toEqual(expected) // Old done cannot finish the reused ID.
      previousSeq = done(session, turn, 1, 'round-stable').seq
      expected.push(doneLine('round-stable'))
      rewrite(session, previousSeq)
      expect(progress()).toEqual(expected)
      session.append('step/end', { turn, step: 1 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    })
    let goal = view({ objective: 'continue tools', maxGoalRounds: 10 })
    const goals: GoalDriving = {
      get: input => {
        const live = input as unknown as Agent
        const ended = live.session.events.filter(event => event.type === 'turn/end').length
        const started = live.session.events.filter(event => event.type === 'turn/start').length
        if (ended === started && ended > goal.roundsStarted) {
          goal = { ...goal, roundsStarted: ended, phase: ended >= 3 ? 'complete' : 'active' }
          if (goal.phase === 'active') live.followup(createUserMessage({
            content: [{ type: 'text', text: 'next round' }], source: { kind: 'user' },
          }))
        }
        return goal
      },
      create: () => goal as never, resume: () => goal as never,
      edit: (_agent, ref) => ref, disarm: () => goal,
    }
    test.ctx.provide('goals', goals as never)
    try {
      const { code, report } = await test.run({
        task: 'continue tools', sessionId: 'one-shot-goal-owners', mode: 'create', goalRounds: 10,
      })
      expect(code).toBe(0)
      expect(report.goalPhase).toBe('complete')
      expect(report.turns).toBeGreaterThan(1)
      expect(progress()).toEqual(expected)
      expect(expected).toHaveLength(report.turns * 2)
    } finally { await test.ctx.fiber.dispose() }
  })
})
