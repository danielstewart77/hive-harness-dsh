/**
 * The reply cap pi-ai sends is the model window minus its estimate of the
 * prompt. These specs drive real requests through the adapter and read the
 * cap off the wire, to guard that a replayed response's recorded usage is
 * what that estimate rests on — and only while the history before it is the
 * history that usage measured.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer } from './mock-server.ts'
import type { MockServer } from './mock-server.ts'

const PROVIDER = 'local-gpu'
const MODEL = 'qwen-local'
const CONTEXT_WINDOW = 131_072
const MAX_TOKENS = 32_768

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeMockServers()
})

beforeEach(() => {
  vi.stubEnv('PI_TEST_KEY', 'test-key')
})

/** One complete answer whose usage the provider reports as given. */
function answer(promptTokens: number, completionTokens: number): string[] {
  return [
    '{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
    '{"choices":[{"delta":{"content":"done"},"index":0,"finish_reason":null}]}',
    `{"choices":[{"delta":{},"index":0,"finish_reason":"stop"}],"usage":{"prompt_tokens":${promptTokens},"completion_tokens":${completionTokens}}}`,
    '[DONE]',
  ]
}

async function localModel(server: MockServer): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: {
      [PROVIDER]: {
        apiKeyEnv: 'PI_TEST_KEY',
        api: 'openai-completions',
        baseURL: server.url,
        models: [{ id: MODEL, contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS }],
      },
    },
  })
  return ctx
}

const user = (text: string): Message => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

/** A same-model step replayed from a transcript recorded before usage was kept. */
const pastStep = (reasoning: string): Message => createAssistantMessage({
  content: [{ type: 'reasoning', text: reasoning }, { type: 'text', text: 'ok' }],
  source: {
    provider: PROVIDER,
    model: MODEL,
    replayState: {
      kind: 'pi-ai', version: 1, api: 'openai-completions', provider: PROVIDER, model: MODEL,
      stopReason: 'stop', blocks: [{ type: 'reasoning' }, { type: 'text' }],
    },
  },
})

async function send(ctx: Context, messages: Message[]): Promise<Message> {
  const result = await assemble(ctx, { provider: PROVIDER, model: MODEL, messages })
  expect(result.finish).toEqual({ kind: 'stop' })
  return result.message
}

function capSent(server: MockServer, index: number): number {
  const body = server.requests[index] as Record<string, unknown>
  return (body['max_completion_tokens'] ?? body['max_tokens']) as number
}

describe('the reply cap after replaying recorded usage', () => {
  it('gives a long reasoning history the full cap when the real prompt is well inside the window', async () => {
    const server = await mockServer([{ events: answer(20_000, 500) }, { events: answer(21_000, 500) }])
    const ctx = await localModel(server)
    // Thirty earlier steps of 20,000 reasoning characters: 150,000 tokens by
    // the characters-over-four guess, past the window, though the server
    // dropped that reasoning and charged a 20,000 token prompt.
    const history: Message[] = [user('start')]
    for (let index = 0; index < 30; index++) history.push(pastStep('r'.repeat(20_000)), user('next'))
    const latest = await send(ctx, history)

    await send(ctx, [...history, latest, user('go on')])

    expect(capSent(server, 1)).toBe(MAX_TOKENS)
  })

  it('still caps a reply when the recorded prompt truly fills the window', async () => {
    const server = await mockServer([{ events: answer(125_000, 1_000) }, { events: answer(126_000, 500) }])
    const ctx = await localModel(server)
    // Short text by character count, but the provider charged 125,000 tokens
    // for it (system prompt, tool schemas, dense tokenisation).
    const history: Message[] = [user('start')]
    const latest = await send(ctx, history)

    await send(ctx, [...history, latest, user('go on')])

    expect(capSent(server, 1)).toBeLessThanOrEqual(CONTEXT_WINDOW - (125_000 + 1_000))
  })

  it('does not squeeze the first request after compaction replaces the history before a kept step', async () => {
    const server = await mockServer([{ events: answer(100_000, 1_000) }, { events: answer(3_000, 500) }])
    const ctx = await localModel(server)
    const kept = await send(ctx, [user('x'.repeat(400_000))])

    // Compaction summarised the head and kept the newest step verbatim; its
    // recorded usage measured the 100,000 token prompt that is gone.
    await send(ctx, [user('summary of the earlier conversation'), kept, user('continue')])

    expect(capSent(server, 1)).toBe(MAX_TOKENS)
  })

  it('does not squeeze the first request after a tool result before the newest step is pruned', async () => {
    const server = await mockServer([
      { events: answer(2_000, 500) },
      { events: answer(102_000, 500) },
      { events: answer(5_000, 500) },
    ])
    const ctx = await localModel(server)
    const first = await send(ctx, [user('start')])
    const second = await send(ctx, [user('start'), first, user('y'.repeat(400_000))])

    // The pruner cut the large result to its head and tail; the newest step's
    // usage counted it whole, the step before still measures its own history.
    await send(ctx, [user('start'), first, user('y'.repeat(2_000)), second, user('next')])

    expect(capSent(server, 2)).toBe(MAX_TOKENS)
  })
})
