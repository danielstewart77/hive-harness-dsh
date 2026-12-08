/**
 * A resident dsh surface: one agent, many turns, output that outlives a turn.
 *
 * The one-shot runner answers exactly one turn and exits, which is why a
 * background child dies the moment the turn that sent it closes. Inside one
 * turn that is survivable — the child works while the turn stays open — but a
 * child cannot report *after* the turn ends, and nothing can speak into a
 * conversation no process is currently driving. A chief of staff that
 * dispatches three delegates therefore has to sit on the reply until the
 * slowest one lands.
 *
 * So this driver holds one agent for the life of the session. Turn requests
 * arrive as JSON lines on stdin, output leaves as JSON lines on stdout, and
 * the event subscription is taken once and never dropped — which is the whole
 * point: when `tool-jobs` opens a turn on the idle owner because a background
 * job settled, this process is still here to host it and still listening, so
 * the mind's unprompted words reach the adapter instead of being written into
 * a dead event loop.
 *
 * Why not reuse `runInteractive`: it is the same residency, driven by a person
 * through readline with prose on stdout and a `mind>` prompt. A machine on the
 * other end needs framed turns, a correlation id per turn so a report can be
 * matched to the request that asked for it, and a marker on anything the mind
 * says that nobody asked for. Those are different wire formats over the same
 * lifecycle, and conflating them would put terminal chrome in the adapter's
 * parser.
 *
 * @module @hive/dsh-headless-resumable/resident
 */

import { createInterface } from 'node:readline'

import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/cordis-plugin-loader'

import type { SessionMode } from './startup.ts'
import { toolTraffic, NO_TRAFFIC, watchForFailedCall } from './traffic.ts'
import { summarize, unsavedTurn, withUnsaved } from './turn.ts'
import type { TurnReport } from './turn.ts'

/** Identity for a resident process. The task is not here: turns arrive later. */
export interface ResidentConfig {
  sessionId: string
  mode: SessionMode
  /**
   * End a turn at its first failed tool call rather than letting the model
   * drive on past it. Per turn here, not per process: it is a mind under
   * test's whole dispatch shape, and a resident process that ignored it would
   * silently exempt every chat turn from the measurement the one-shot makes.
   */
  stopOnFailedCall?: boolean
}

/** Process-facing effects, separated from stdio so the lifecycle is testable. */
export interface ResidentIo {
  /** Turn requests, one JSON object per line, until end of stream. */
  readonly lines: AsyncIterable<string>
  /** One line of JSON out. The newline is this function's business. */
  write(value: unknown): void
  error(text: string): void
  exit(code: number): void
}

/** One turn the adapter asked for. */
export interface TurnRequest {
  /** The adapter's own handle for this turn, echoed back on its report. */
  id: string
  /** The prompt text. */
  turn: string
}

/**
 * Build the real stdio-backed resident IO.
 *
 * `terminal: false` unconditionally. readline in terminal mode echoes input
 * and emits control sequences, and the far end of this pipe is a parser.
 * @param exit - the launcher's bounded exit request.
 * @returns the IO.
 */
export function stdioIo(exit: (code: number) => void): ResidentIo {
  const rl = createInterface({ input: process.stdin, terminal: false })
  return {
    lines: rl,
    write: (value) => { process.stdout.write(JSON.stringify(value) + '\n') },
    error: (text) => { process.stderr.write(text) },
    // The launcher's exit lets the process end by itself once nothing is left
    // to do, and an open stdin is something left to do. A runner that stops
    // while the adapter still holds the pipe open would otherwise stay alive
    // for ever, answering nothing, with the adapter still writing turns to it.
    exit: (code) => {
      rl.close()
      process.stdin.pause()
      exit(code)
    },
  }
}

/**
 * The turn a line asked for, or a reason it asked for none.
 *
 * A resident process must not die on one bad line. It is the only thing
 * driving the conversation, so a parse failure that took the process down
 * would cost every later turn as well as the malformed one — and the adapter
 * would see the session vanish rather than a request refused.
 * @param line - one line of stdin.
 * @returns the request, or the complaint to write back.
 */
export function parseTurnRequest(line: string): TurnRequest | { error: string } {
  const text = line.trim()
  if (text === '') return { error: 'empty line' }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { error: `not JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof parsed !== 'object' || parsed === null) return { error: 'not a JSON object' }
  const row = parsed as Record<string, unknown>
  const turn = row.turn
  const id = row.id
  if (typeof turn !== 'string' || turn === '') return { error: 'no `turn` text' }
  if (typeof id !== 'string' || id === '') return { error: 'no `turn` id' }
  return { id, turn }
}

/** Whether a parse produced a request. */
export function isTurnRequest(result: TurnRequest | { error: string }): result is TurnRequest {
  return (result as { error?: string }).error === undefined
}

/** One assistant message as a line, framed by whether a turn asked for it. */
export function messageLine(text: string, turnId: string | undefined): Record<string, unknown> {
  // `unsolicited` rather than a missing id, because absence is ambiguous on a
  // wire: a sender that forgot the id and a mind that spoke of its own accord
  // would look identical, and only one of them is something to hand Daniel.
  return turnId === undefined
    ? { message: text, unsolicited: true }
    : { message: text, id: turnId }
}

/** The text of a completed assistant message event, or undefined. */
export function completedMessage(event: SessionEvent): string | undefined {
  if (event.type !== 'assistant/message') return undefined
  const text = event.data.message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  return text === '' ? undefined : text
}

/** How much of a call's caption goes on its line. */
const CAPTION_LIMIT = 160

/** The tools whose commands the mounted shell executor runs. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh'])

/** What a tool line may say about a call's own time limit. */
export interface CallLimits {
  /**
   * The time limit the shell will actually hold this command to, in
   * milliseconds, or undefined when it cannot be known. Asked of the mounted
   * executor, because the limit that matters is the effective one: a command
   * that names none still runs under the executor's default and cap.
   */
  shellLimitMs?(request: { command: string, timeoutMs?: number }): number | undefined
}

/**
 * The line announcing a tool call, or undefined for any other event.
 *
 * A mind that works without speaking - forty steps of commands and not a word
 * of prose - writes no delta and no message, so everything listening on this
 * stream hears a silence indistinguishable from a hung turn (Daniel,
 * 2026-11-22: a working build was read as dead and killed). One line per call
 * is the evidence that the turn is moving. It names the call and the tool,
 * and never the arguments: they are where a command carries a credential.
 *
 * Two things ride beside the name when the call has them, because a turn
 * stopped for stalling has to say what it was stalled on (Daniel, 2026-12-05:
 * "ran for 900 seconds and was stopped" is "the most useless non-informative
 * message"). `description` is the call's own caption - narration the model
 * wrote for a surface to show, cut short. `limitMs` is the mounted executor's
 * effective foreground timeout, including its default and cap, so a reader
 * can tell a long command from a stuck one. A background start carries no
 * limit. The command, the other arguments and the result never leave.
 * @param event - the owning session's whole event.
 * @param limits - the installed executor's effective timeout resolver.
 * @returns a tool-start line, or undefined for non-call events.
 */
export function toolLine(event: SessionEvent, limits: CallLimits = {}): Record<string, unknown> | undefined {
  if (event.type !== 'tool/call') return undefined
  const call: Record<string, unknown> = { id: event.data.callId, name: event.data.name }
  let args: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(event.data.arguments)
    if (typeof parsed === 'object' && parsed !== null) args = parsed as Record<string, unknown>
  } catch {
    // A call whose arguments do not parse is still a call that started.
  }
  const caption = typeof args.description === 'string' ? args.description.trim() : ''
  // Cut by character, not by code unit: half an emoji is a lone surrogate, and
  // the first strict encoder it meets refuses it on the path reporting a stall.
  if (caption !== '') call.description = Array.from(caption).slice(0, CAPTION_LIMIT).join('')
  // Only the tools the shell executor runs. Another tool with a `command`
  // argument is not held to the shell's limit, and saying it is would hold a
  // reader's stall check open for a limit nothing enforces.
  if (SHELL_TOOLS.has(event.data.name) && typeof args.command === 'string' && args.run_in_background !== true) {
    let limitMs: number | undefined
    try {
      limitMs = limits.shellLimitMs?.({
        command: args.command,
        ...typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {},
      })
    } catch {
      // The executor refuses a request the tool is about to refuse too; the
      // call then ends at once and its line needs no limit.
    }
    if (typeof limitMs === 'number' && Number.isFinite(limitMs) && limitMs > 0) call.limitMs = limitMs
  }
  return { tool: call }
}

/**
 * The shell's own answer to how long it will let a command run.
 *
 * Asked per call rather than read once: the executor is a service, and one
 * remounted with another configuration answers with the limit it now holds.
 * @param ctx - the agent's context, where the executor is mounted if any is.
 * @returns a per-call resolver, supplying undefined when no executor resolves it.
 */
export function shellLimits(ctx: Context): CallLimits {
  return {
    shellLimitMs: request => {
      const shell = (ctx as unknown as { get(name: string): unknown }).get('shell') as
        { resolve?(request: { command: string, timeoutMs?: number }): { timeoutMs?: number } } | undefined
      return shell?.resolve?.(request).timeoutMs
    },
  }
}

/**
 * The line saying a tool call has ended, or undefined for any other event.
 *
 * The other half of {@link toolLine}. Without it a reader that saw a call
 * start cannot tell a command still running from a model thinking about its
 * result, and so cannot say which of the two a silent turn was waiting on.
 * It carries the call's id and nothing of what the call returned.
 * @param event - the owning session's whole event.
 * @returns a completion line, or undefined without a tool-result identity.
 */
export function toolDoneLine(event: SessionEvent): Record<string, unknown> | undefined {
  if (event.type !== 'tool/result') return undefined
  const source = event.data.message.source as { kind?: string, callId?: string } | undefined
  if (source?.kind !== 'tool' || typeof source.callId !== 'string') return undefined
  return { tool_done: { id: source.callId } }
}

/**
 * Hold one conversation open and answer turns until stdin ends.
 * @param ctx - plugin context carrying the agent registry, default model and sessions.
 * @param config - the conversation identity and whether to create or continue it.
 * @param io - process-facing effects.
 */
export async function runResident(
  ctx: Context, config: ResidentConfig, io: ResidentIo,
): Promise<void> {
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  if (agents === undefined || defaultModel === undefined || sessions === undefined) return

  const selection = defaultModel.currentSelection()
  if (selection.model === undefined || selection.model === '') {
    // Never substituted, for the reason the one-shot gives: a mind quietly
    // running a house favourite is how a wrong model goes unnoticed for weeks.
    io.write({
      sessionId: config.sessionId,
      mode: config.mode,
      outcome: 'refused',
      text: '',
      traffic: NO_TRAFFIC,
      turns: 0,
      error: { code: 'NO_MODEL', message: 'no model was named and none is defaulted here' },
    } satisfies TurnReport)
    io.exit(1)
    return
  }

  const setup = (agentCtx: Context): void => {
    const selected: ModelSelectionRef = { current: selection, assembled: undefined }
    installModelSelection(agentCtx, selected)
  }
  const agentOptions = { provider: selection.provider, model: selection.model }
  let handle
  try {
    handle = config.mode === 'resume'
      ? await agents.resume({ resumeSessionId: SessionId(config.sessionId), agentOptions, setup })
      : await agents.create({
        sessionId: SessionId(config.sessionId),
        meta: { cwd: process.cwd() },
        agentOptions,
        setup,
      })
  } catch (error) {
    // No fallback to the other mode, exactly as the one-shot refuses: creating
    // where told to continue is how a week of context disappears unlogged.
    io.write({
      sessionId: config.sessionId,
      mode: config.mode,
      outcome: 'refused',
      text: '',
      traffic: NO_TRAFFIC,
      turns: 0,
      error: {
        code: config.mode === 'resume' ? 'NO_SUCH_SESSION' : 'SESSION_NOT_CREATED',
        message: error instanceof Error ? error.message : String(error),
      },
    } satisfies TurnReport)
    io.exit(1)
    return
  }

  const { agent } = handle
  await agent.whenIdle()

  // Which turn is in flight, read by the subscription below to frame what the
  // mind says. `undefined` between turns is not an idle curiosity: it is the
  // state a settled background job speaks into, and the only thing that tells
  // those words apart from an answer somebody is waiting for.
  const state: { current: string | undefined } = { current: undefined }
  // A call retains the request that admitted its native turn, never whichever
  // request happens to be waiting when its result is published.
  let activeTurn: { turn: number; step: number; id: string | undefined } | undefined
  let lastTurn = 0
  for (const event of agent.session.events) {
    if (event.type === 'turn/start') lastTurn = Math.max(lastTurn, event.data.turn)
  }
  const callOwners = new Map<string, { turn: number; step: number; id: string | undefined; done: boolean }>()
  // A delegate belongs to the request that was being answered when it was
  // first heard from, for as long as it runs.
  const delegateOwners = new Map<string, string | undefined>()

  // Taken once, before any turn, and never dropped. A per-turn subscription
  // would be deaf in exactly the window this driver exists to cover.
  const limits = shellLimits(agent.ctx)

  const stopStreaming = agent.ctx.on('session/event', (session, event) => {
    // This conversation's own events only. Scope containment admits a listener
    // tagged with an ancestor to events dispatched to a descendant key, and an
    // in-process subagent is created from this agent's context — so without
    // this a delegate's prose streams out in the mind's own voice.
    if (session.id !== agent.session.id) {
      // Its tool calls are announced all the same. They are the only sign
      // that a mind waiting on a delegate is working: Daniel, 2026-11-25, a
      // builder forty-five calls into a story while its conversation read
      // as idle to the gateway, the chief of staff and the chart, because
      // nothing of a delegate's left this process. And a reader stopping
      // turns for silence would stop the mind while its delegate works.
      //
      // They carry the request the delegate was started under, and only
      // while that request is still the one being answered. A delegate
      // outliving its request is nobody's progress: it must not hold the
      // next request's silence clock open.
      const delegated = toolLine(event, limits) ?? toolDoneLine(event)
      if (delegated === undefined) return
      if (!delegateOwners.has(session.id)) delegateOwners.set(session.id, state.current)
      const owner = delegateOwners.get(session.id)
      io.write({
        ...delegated,
        ...(owner !== undefined && owner === state.current ? { id: owner } : { unsolicited: true }),
      })
      return
    }
    if (event.type === 'turn/start') {
      if (event.data.turn <= lastTurn) return
      lastTurn = event.data.turn
      activeTurn = { turn: event.data.turn, step: 0, id: state.current }
      callOwners.clear()
      return
    }
    if (event.type === 'step/start') {
      if (activeTurn?.turn === event.data.turn) activeTurn.step = Math.max(activeTurn.step, event.data.step)
      return
    }
    if (event.type === 'turn/end') {
      if (activeTurn?.turn === event.data.turn) {
        activeTurn = undefined
        callOwners.clear()
      }
      return
    }
    if (event.type === 'assistant/chunk' && event.data.chunk.type === 'text-delta') {
      io.write({ delta: { kind: 'text', text: event.data.chunk.text } })
      return
    }
    if (event.type === 'tool/call') {
      if (activeTurn?.turn !== event.data.turn || event.data.step < activeTurn.step
          || callOwners.get(event.data.callId)?.step === event.data.step) return
      activeTurn.step = event.data.step
      const owner = { ...activeTurn, done: false }
      callOwners.set(event.data.callId, owner)
      const call = toolLine(event, limits)
      io.write({ ...call, ...(owner.id === undefined ? { unsolicited: true } : { id: owner.id }) })
      return
    }
    if (event.type === 'tool/result') {
      const callId = event.data.message.source.callId
      const owner = callOwners.get(callId)
      if (owner === undefined || owner.done || owner.turn !== event.data.turn || owner.step !== event.data.step) return
      owner.done = true
      const done = toolDoneLine(event)
      io.write({ ...done, ...(owner.id === undefined ? { unsolicited: true } : { id: owner.id }) })
      return
    }
    const text = completedMessage(event)
    if (text !== undefined) io.write(messageLine(text, state.current))
  })

  // `reports` is what a reader may rely on this process to write. A reader
  // that sees no `tool_done` here must not wait for one: an older runner
  // announces a call starting and never its end.
  io.write({
    ready: {
      sessionId: config.sessionId, mode: config.mode, model: selection.model, reports: ['tool_done', 'tool_owner'],
    },
  })

  // Taken before the first turn rather than at the loop head, for the reason
  // the interactive driver gives: the iterator attaches its line listener when
  // it is created, and a request written before that is dropped.
  const lines = io.lines[Symbol.asyncIterator]()
  let stoppedUnsaved = false
  try {
    for (let next = await lines.next(); next.done !== true; next = await lines.next()) {
      const parsed = parseTurnRequest(next.value)
      if (!isTurnRequest(parsed)) {
        io.write({ refused: parsed.error })
        continue
      }
      const firstSeq = agent.session.seq
      state.current = parsed.id
      // Armed before the turn is sent, so a failure in its first call stops it
      // as readily as one in its last.
      const watch = config.stopOnFailedCall === true
        ? watchForFailedCall(agent as never, firstSeq)
        : undefined
      try {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: parsed.turn }],
          source: { kind: 'user' },
        }))
        await (watch === undefined
          ? agent.whenIdle()
          : Promise.race([agent.whenIdle(), watch.settled]))
        watch?.stop()
        // A save that fails is reported as this turn's outcome, with the
        // words the turn produced, and then the process stops: what it holds
        // in memory may no longer be the stored conversation, and every later
        // turn would be built on it and could be refused the same way. The adapter
        // starts a fresh process on the stored conversation for the next one.
        let unsaved: ReturnType<typeof unsavedTurn> | undefined
        try {
          await sessions.flush(agent.session)
        } catch (cause) {
          unsaved = unsavedTurn(cause)
          io.error(`dsh-hive: ${unsaved.code}: ${unsaved.message}\n`)
        }
        const sofar = summarize(agent.session.events, firstSeq)
        const refusal = watch?.check()
        io.write({
          sessionId: config.sessionId,
          mode: config.mode,
          outcome: unsaved !== undefined ? 'error' : sofar.reason?.kind ?? 'unknown',
          text: sofar.text,
          traffic: toolTraffic(agent.session.events, firstSeq),
          turns: sofar.turns,
          id: parsed.id,
          ...withUnsaved(refusal === undefined
            ? sofar.reason?.kind === 'error'
              ? { code: sofar.reason.error.code, message: sofar.reason.error.message }
              : undefined
            : {
              code: 'STOPPED_ON_FAILED_CALL',
              // The call as the model spelled it, which side turned it away,
              // and what it said. That is the whole input to the fix, so none
              // of it is dropped.
              message: `${refusal.name}(${refusal.parameters.join(', ')}) failed at the `
                + `${refusal.origin} with ${refusal.code} (${refusal.errorName}): ${refusal.message}`,
            }, unsaved),
        } satisfies TurnReport)
        if (unsaved !== undefined) {
          stoppedUnsaved = true
          break
        }
      } finally {
        watch?.stop()
        // Cleared after the report, so a job settling during the turn is
        // framed as part of it, and one settling after is not.
        state.current = undefined
        if (activeTurn?.id === parsed.id) {
          activeTurn = undefined
          callOwners.clear()
        }
      }
    }
  } finally {
    stopStreaming()
    // Let go of the request stream. It has already ended unless the loop was
    // left early, and then it has not: the adapter still holds it open.
    await lines.return?.()
  }
  io.exit(stoppedUnsaved ? 1 : 0)
}
