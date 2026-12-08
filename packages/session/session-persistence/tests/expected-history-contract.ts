import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { PersistenceCoordinator } from '../src/coordinator.ts'
import type { PersistenceBackend } from '../src/coordinator.ts'
import { meta, oneTurnLog } from './contract.ts'

/** Real storage mutations required by the expected-history regression suite. */
export interface ExpectedHistoryFixture {
  backend: PersistenceBackend
  replace: (header: SessionHeader, events: readonly SessionEvent[]) => Promise<void>
  bytes: (id: SessionId) => Promise<Buffer>
  touch?: (id: SessionId) => Promise<void>
  dispose: () => Promise<void>
}

/** Run append-prefix checks with independently owned cursors over one backend instance. */
export function runExpectedHistoryContract(
  name: string, make: () => Promise<ExpectedHistoryFixture>,
): void {
  describe(`expected-history prefix: ${name}`, () => {
    async function coordinator(backend: PersistenceBackend): Promise<{
      value: PersistenceCoordinator
      dispose: () => Promise<void>
    }> {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      let value!: PersistenceCoordinator
      await ctx.plugin(Object.assign((inner: Context) => {
        value = new PersistenceCoordinator(inner, backend)
      }, { inject: ['sessions'] }))
      return { value, dispose: () => ctx.fiber.dispose() }
    }

    it('rejects A after B loads a same-count, same-byte-length replacement on the same backend', async () => {
      const fix = await make()
      const a = await coordinator(fix.backend)
      const b = await coordinator(fix.backend)
      const header = meta('same-backend-branch', '/work')
      const original = oneTurnLog()
      const winner = JSON.parse(JSON.stringify(original).replace('hello', 'world')) as SessionEvent[]
      try {
        await fix.backend.appendBatch(header, original, false, [])
        await a.value.load(header.id)
        const oldBytes = await fix.bytes(header.id)
        await fix.replace(header, winner)
        const winnerBytes = await fix.bytes(header.id)
        expect(winnerBytes.length).toBe(oldBytes.length)
        expect(winnerBytes.equals(oldBytes)).toBe(false)
        expect((await b.value.load(header.id)).events).toEqual(winner)
        await expect(a.value.append(header.id, [{
          type: 'turn/start', seq: original.length, time: 20, data: { turn: 2 },
        }])).rejects.toThrow(/prefix|history|changed|stale/i)
        expect(await fix.bytes(header.id)).toEqual(winnerBytes)
        expect((await fix.backend.loadStored(header.id))?.events).toEqual(winner)
      } finally {
        await a.dispose()
        await b.dispose()
        await fix.dispose()
      }
    })

    it('accepts a semantically equal expected prefix with reordered nested JSON keys', async () => {
      const fix = await make()
      const header = meta('semantic-prefix', '/work')
      const original = oneTurnLog()
      const expected = original.map((event) => {
        if (event.type !== 'assistant/message') return { ...event }
        return {
          ...event,
          data: {
            message: {
              ...event.data.message,
              source: Object.fromEntries(Object.entries(event.data.message.source).reverse()),
            },
            step: event.data.step,
            turn: event.data.turn,
          },
        }
      }) as SessionEvent[]
      try {
        expect(expected).toEqual(original)
        expect(JSON.stringify(expected)).not.toBe(JSON.stringify(original))
        await fix.backend.appendBatch(header, original, false, [])
        const next: SessionEvent = {
          type: 'turn/start', seq: original.length, time: 20, data: { turn: 2 },
        }
        await fix.backend.appendBatch(header, [next], true, expected)
        expect((await fix.backend.loadStored(header.id))?.events).toEqual([...original, next])
      } finally {
        await fix.dispose()
      }
    })

    it('compares the raw legacy seed rather than the normalized loaded events', async () => {
      const fix = await make()
      const a = await coordinator(fix.backend)
      const header = meta('legacy-prefix', '/work')
      const legacy = oneTurnLog().slice(0, 2)
      legacy[1] = {
        type: 'user/message', seq: 1, time: 2,
        data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } },
        surfaceOp: 'append',
      } as unknown as SessionEvent
      legacy.push({ type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } })
      try {
        await fix.backend.appendBatch(header, legacy, false, [])
        const loaded = await a.value.load(header.id)
        expect(loaded.events[1]).not.toEqual(legacy[1])
        const next: SessionEvent = { type: 'turn/start', seq: 3, time: 20, data: { turn: 2 } }
        await a.value.append(header.id, [next])
        expect((await fix.backend.loadStored(header.id))?.events).toEqual([...legacy, next])
      } finally {
        await a.dispose()
        await fix.dispose()
      }
    })

    if (name === 'jsonl') {
      it('allows an unchanged expected prefix after an mtime-only change', async () => {
        const fix = await make()
        const a = await coordinator(fix.backend)
        const header = meta('mtime-prefix', '/work')
        const original = oneTurnLog()
        try {
          await fix.backend.appendBatch(header, original, false, [])
          await a.value.load(header.id)
          const bytes = await fix.bytes(header.id)
          await fix.touch!(header.id)
          expect(await fix.bytes(header.id)).toEqual(bytes)
          const next: SessionEvent = { type: 'turn/start', seq: original.length, time: 20, data: { turn: 2 } }
          await a.value.append(header.id, [next])
          expect((await fix.backend.loadStored(header.id))?.events).toEqual([...original, next])
        } finally {
          await a.dispose()
          await fix.dispose()
        }
      })
    }
  })
}
