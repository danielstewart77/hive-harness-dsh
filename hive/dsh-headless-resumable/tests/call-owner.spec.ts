/** Tool progress ownership exercised through real SessionStore event delivery. */
import { describe, expect, it } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'
import { runResident } from '../src/resident.ts'
import { bench, stdoutSoFar } from './support.ts'

function start(session: Session, turn: number, callId: string, args = '{}'): void {
  session.append('tool/call', { turn, step: 1, callId: callId as never, name: 'bash', arguments: args })
}
function result(session: Session, turn: number, callId: string): void {
  session.append('tool/result', { turn, step: 1, message: {
    role: 'tool', content: [{ type: 'text', text: 'private-result' }],
    source: { kind: 'tool', callId },
  } as never }, { surfaceOp: 'append' })
}
function tools(lines: Record<string, unknown>[]): Record<string, unknown>[] {
  return lines.filter(line => 'tool' in line || 'tool_done' in line)
}

describe('resident call ownership', () => {
  it('reuses a call id in a later step without letting old or duplicate events complete it', async () => {
    const written: Record<string, unknown>[] = []
    const test = await bench((session, message, turn) => {
      const call = (step: number) => session.append('tool/call', {
        turn, step, callId: 'reused-call' as never, name: 'bash', arguments: '{}',
      })
      const done = (step: number) => session.append('tool/result', {
        turn, step, message: {
          role: 'tool', content: [], source: { kind: 'tool', callId: 'reused-call' },
        } as never,
      }, { surfaceOp: 'append' })
      session.append('turn/start', { turn })
      session.append('user/message', message, { surfaceOp: 'append' })
      session.append('step/start', { turn, step: 1 })
      call(1)
      call(1)
      done(1)
      done(1)
      session.append('step/end', { turn, step: 1 })
      session.append('step/start', { turn, step: 2 })
      call(2)
      call(2)
      // Replayed step-one traffic must neither replace nor finish step two's owner.
      session.append('step/start', { turn, step: 1 })
      call(1)
      done(1)
      done(1)
      done(3)
      expect(tools(written)).toEqual([
        { tool: { id: 'reused-call', name: 'bash' }, id: 'r1' },
        { tool_done: { id: 'reused-call' }, id: 'r1' },
        { tool: { id: 'reused-call', name: 'bash' }, id: 'r1' },
      ])
      done(2)
      done(2)
      call(2)
      done(2)
      session.append('step/end', { turn, step: 2 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    })
    try {
      await runResident(test.ctx, { sessionId: 'ownership-step-reuse', mode: 'create' }, {
        lines: (async function* () { yield '{"id":"r1","turn":"two steps"}' })(),
        write: value => { written.push(value as Record<string, unknown>) }, error: () => {}, exit: () => {},
      })
      expect(tools(written)).toEqual([
        { tool: { id: 'reused-call', name: 'bash' }, id: 'r1' },
        { tool_done: { id: 'reused-call' }, id: 'r1' },
        { tool: { id: 'reused-call', name: 'bash' }, id: 'r1' },
        { tool_done: { id: 'reused-call' }, id: 'r1' },
      ])
    } finally { await test.ctx.fiber.dispose() }
  })

  it('suppresses retired r1 results during r2, unknown and duplicate results, and old starts, and gives a delegate to the request it works under', async () => {
    const test = await bench((session, message, turn) => {
      session.append('turn/start', { turn })
      session.append('user/message', message, { surfaceOp: 'append' })
      if (turn === 1) start(session, turn, 'old-call')
      else {
        result(session, 1, 'old-call')
        start(session, 1, 'late-old-start')
        result(session, 1, 'late-old-start')
        result(session, turn, 'unknown-call')
        start(session, turn, 'second-call')
        result(session, 1, 'second-call') // A known id does not authenticate the wrong native turn.
        result(session, turn, 'second-call')
        result(session, turn, 'second-call')
        const child = test.sessions().create(SessionId('active-child'))
        child.append('turn/start', { turn })
        start(child, turn, 'child-call')
        result(child, turn, 'child-call')
      }
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    })
    const written: Record<string, unknown>[] = []
    try {
      await runResident(test.ctx, { sessionId: 'ownership-active', mode: 'create' }, {
        lines: (async function* () { yield '{"id":"r1","turn":"first"}'; yield '{"id":"r2","turn":"second"}' })(),
        write: value => { written.push(value as Record<string, unknown>) }, error: () => {}, exit: () => {},
      })
      expect(tools(written)).toEqual([
        { tool: { id: 'old-call', name: 'bash' }, id: 'r1' },
        { tool: { id: 'second-call', name: 'bash' }, id: 'r2' },
        { tool_done: { id: 'second-call' }, id: 'r2' },
        // The delegate started under r2: its work is r2's progress.
        { tool: { id: 'child-call', name: 'bash' }, id: 'r2' },
        { tool_done: { id: 'child-call' }, id: 'r2' },
      ])
      expect(written.filter(line => 'outcome' in line).map(line => line['id'])).toEqual(['r1', 'r2'])
      expect(JSON.stringify(written)).not.toContain('private-result')
    } finally { await test.ctx.fiber.dispose() }
  })

  it('suppresses old starts/results while idle but labels genuine new native tools unsolicited', async () => {
    const test = await bench((session, message, turn) => {
      session.append('turn/start', { turn })
      session.append('user/message', message, { surfaceOp: 'append' })
      start(session, turn, 'retired')
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    })
    const written: Record<string, unknown>[] = []
    try {
      await runResident(test.ctx, { sessionId: 'ownership-idle', mode: 'create' }, {
        lines: (async function* () {
          yield '{"id":"r1","turn":"first"}'
          // The next input is read only after the resident has reported and retired r1.
          const session = test.sessions().get(SessionId('ownership-idle'))!
          result(session, 1, 'retired')
          start(session, 1, 'late-start')
          result(session, 1, 'late-start')
          result(session, 1, 'unknown-idle')
          session.append('turn/start', { turn: 99 })
          start(session, 99, 'native-idle')
          result(session, 99, 'native-idle')
          result(session, 99, 'native-idle')
          session.append('turn/end', { turn: 99, reason: { kind: 'completed' } })
          start(session, 99, 'after-native-end')
          result(session, 99, 'after-native-end')
        })(),
        write: value => { written.push(value as Record<string, unknown>) }, error: () => {}, exit: () => {},
      })
      expect(tools(written)).toEqual([
        { tool: { id: 'retired', name: 'bash' }, id: 'r1' },
        { tool: { id: 'native-idle', name: 'bash' }, unsolicited: true },
        { tool_done: { id: 'native-idle' }, unsolicited: true },
      ])
    } finally { await test.ctx.fiber.dispose() }
  })
})

describe('a delegate that outlives the request it was started under', () => {
  it('is not the next request\'s progress', async () => {
    // Its lines would otherwise hold the second request's silence clock open
    // for work the second request never asked for.
    const test = await bench((session, message, turn) => {
      session.append('turn/start', { turn })
      session.append('user/message', message, { surfaceOp: 'append' })
      const child = test.sessions().get(SessionId('long-child')) ?? test.sessions().create(SessionId('long-child'))
      child.append('turn/start', { turn })
      start(child, turn, `child-call-${turn}`)
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    })
    const written: Record<string, unknown>[] = []
    try {
      await runResident(test.ctx, { sessionId: 'ownership-delegate', mode: 'create' }, {
        lines: (async function* () { yield '{"id":"r1","turn":"first"}'; yield '{"id":"r2","turn":"second"}' })(),
        write: value => { written.push(value as Record<string, unknown>) }, error: () => {}, exit: () => {},
      })
      expect(tools(written)).toEqual([
        { tool: { id: 'child-call-1', name: 'bash' }, id: 'r1' },
        { tool: { id: 'child-call-2', name: 'bash' }, unsolicited: true },
      ])
    } finally { await test.ctx.fiber.dispose() }
  })
})

describe('effective shell progress limits in both runners', () => {
  for (const resident of [false, true]) {
    for (const scenario of ['default', 'cap', 'background', 'missing', 'refused'] as const) {
      it(`${resident ? 'resident' : 'one-shot'} preserves ${scenario} resolution, with the caption and never the command`, async () => {
        const args = { command: 'private-command', description: 'what the model said it is doing',
          ...scenario === 'cap' ? { timeoutMs: 99_999 } : {},
          ...scenario === 'background' ? { run_in_background: true } : {},
        }
        const test = await bench((session, message, turn) => {
          session.append('turn/start', { turn })
          session.append('user/message', message, { surfaceOp: 'append' })
          const child = test.sessions().create(SessionId(`child-${scenario}-${resident}`))
          child.append('turn/start', { turn })
          start(child, turn, 'child-call', JSON.stringify(args))
          result(child, turn, 'child-call')
          start(session, turn, 'own-call', JSON.stringify(args))
          result(session, turn, 'own-call')
          session.append('turn/end', { turn, reason: { kind: 'completed' } })
        })
        const asked: unknown[] = []
        if (scenario !== 'missing') test.ctx.provide('shell', { resolve: (request: unknown) => {
          asked.push(request)
          if (scenario === 'refused') throw new Error('executor refusal')
          return { timeoutMs: scenario === 'cap' ? 2_000 : 120_000 }
        } } as never)
        const written: Record<string, unknown>[] = []
        try {
          if (resident) await runResident(test.ctx, { sessionId: `limits-${scenario}`, mode: 'create' }, {
            lines: (async function* () { yield '{"id":"r1","turn":"work"}' })(),
            write: value => { written.push(value as Record<string, unknown>) }, error: () => {}, exit: () => {},
          })
          else {
            await test.run({ task: 'work', sessionId: `limits-${scenario}`, mode: 'create' })
            written.push(...stdoutSoFar.out.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>))
          }
          const framing = resident ? { id: 'r1' } : {}
          const started = (id: string) => ({ tool: { id, name: 'bash',
            description: 'what the model said it is doing',
            ...scenario === 'default' ? { limitMs: 120_000 } : {},
            ...scenario === 'cap' ? { limitMs: 2_000 } : {},
          }, ...framing })
          // The delegate's call and the mind's own, both this request's.
          expect(tools(written)).toEqual([
            started('child-call'),
            { tool_done: { id: 'child-call' }, ...framing },
            started('own-call'),
            { tool_done: { id: 'own-call' }, ...framing },
          ])
          const asking = { command: 'private-command', ...scenario === 'cap' ? { timeoutMs: 99_999 } : {} }
          expect(asked).toEqual(scenario === 'missing' || scenario === 'background' ? [] : [asking, asking])
          expect(JSON.stringify(tools(written))).not.toContain('private-')
        } finally { await test.ctx.fiber.dispose() }
      })
    }
  }
})
