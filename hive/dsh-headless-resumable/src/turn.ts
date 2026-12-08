/**
 * What a turn was, independent of how the process was driven.
 *
 * The one-shot runner and the resident runner both answer turns and both owe
 * the adapter the same account of one, so the report shape and the walk that
 * builds it live here rather than in either driver. Extracted when the
 * resident driver arrived: leaving them in `index.ts` would have made the two
 * drivers import each other, and a cycle between the module that dispatches
 * and the module it dispatches to is a cycle nobody can read.
 *
 * @module @hive/dsh-headless-resumable/turn
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

import type { ToolTraffic } from './traffic.ts'
import type { SessionMode } from './startup.ts'

/** dsh's own reason for a turn ending, whatever kinds it currently carries. */
export type TurnEndReason = SessionEvent<'turn/end'>['data']['reason']

/** What the adapter reads off stdout: one line of JSON, whatever happened. */
export interface TurnReport {
  /** The conversation this turn ran in — the id we were handed, never a fresh one. */
  sessionId: string
  /** Whether this process opened the conversation or continued it. */
  mode: SessionMode
  /**
   * How the turn ended: dsh's own turn-end reason kind, or `refused` for an
   * invocation that never reached a model. Taken from their type rather than
   * spelled out here, because the set is theirs to extend -- and `max-tokens`
   * in particular is the context ceiling, which is a measurement this loop
   * wants recorded rather than a failure to explain away. `unknown` is an
   * interval holding no turn at all. `rotation_needed` is a goal run that a
   * Stop hook ended because the conversation has outgrown its model: the
   * rounds it did are done, and `goal` says what is left to carry onto a fresh
   * conversation.
   */
  outcome: TurnEndReason['kind'] | 'refused' | 'rotation_needed' | 'unknown'
  /** The last non-empty assistant text of this turn's interval. */
  text: string
  /** The tool traffic of this turn's interval. */
  traffic: ToolTraffic
  /**
   * How many model turns this process actually drove. One unless the dispatch
   * asked for goal rounds. Reported because a build that stopped at round two
   * of forty and one that burned all forty are different failures, and the
   * traffic tally alone cannot tell them apart.
   */
  turns: number
  /** The goal's durable phase when the process finished, when a goal was armed. */
  goalPhase?: string
  /**
   * What a run ended for rotation still owes: the objective to re-dispatch and
   * how many of the rounds it was paying for it never started. Present only
   * with `outcome: rotation_needed`.
   */
  goal?: { objective: string; roundsLeft: number }
  /** Present when something refused or failed: the code and message. */
  error?: { code: string; message: string }
  /**
   * Which turn request this report answers, in a resident process driving many.
   * Absent from a one-shot's report, where the process is the turn and there is
   * nothing to match it against.
   */
  id?: string
}

/**
 * One piece of assistant output as it is produced: prose, or the model's own
 * reasoning when the provider sends it as readable text.
 */
export interface StreamDelta {
  kind: 'text' | 'reasoning'
  text: string
}

const UNSAVED = 'This turn ran, and saving it to the conversation failed, so some or all of it may be '
  + 'missing from the stored conversation that the next turn continues from.'

/**
 * The error a report carries for a turn that ran and could not be saved.
 *
 * The turn happened: the model answered and its words were streamed. What
 * failed is the write that makes them part of the conversation, most often
 * because another process wrote to the same conversation first. Reported
 * under the store's own code when it gave one, so a reader can tell a
 * competing writer from a full disk, because "exited without reporting a
 * turn" tells them nothing.
 *
 * The message claims only what is known. Earlier parts of the turn may have
 * been written before the save that failed, and the store tries once more as
 * the process ends, so the turn may be stored whole, in part, or not at all.
 * @param cause - what the final save rejected with.
 * @returns the code and message for the report's `error`.
 */
export function unsavedTurn(cause: unknown): { code: string; message: string; detail: string } {
  const own = (cause as { code?: unknown } | null)?.code
  const inner = cause instanceof AggregateError
    ? cause.errors.map(error => (error instanceof Error ? error.message : String(error))).join('; ')
    : ''
  const detail = (cause instanceof Error ? cause.message : String(cause)) + (inner === '' ? '' : ` (${inner})`)
  return {
    code: typeof own === 'string' && own !== '' ? own : 'TURN_NOT_SAVED',
    message: `${UNSAVED} ${detail}`,
    detail,
  }
}

/**
 * The one error a report carries when the turn's save failed.
 *
 * A turn that already ended in an error of its own keeps that error's code,
 * since that is what stopped it, and gains the save failure in its message:
 * neither is dropped for the other. A turn stopped by the very fault that
 * then failed its save (a competing writer refuses the turn's first write
 * and its last alike) says so once, not twice.
 * @param own - the turn's own error, when it had one.
 * @param unsaved - the failed save, when there was one.
 * @returns the report's `error` field, or nothing.
 */
export function withUnsaved(
  own: { code: string; message: string } | undefined,
  unsaved: { code: string; message: string; detail: string } | undefined,
): { error?: { code: string; message: string } } {
  if (unsaved === undefined) return own === undefined ? {} : { error: own }
  if (own === undefined) return { error: { code: unsaved.code, message: unsaved.message } }
  const same = own.message.includes(unsaved.detail)
  return {
    error: {
      code: own.code,
      message: `${own.message} Also (${unsaved.code}): ${same ? UNSAVED : unsaved.message}`,
    },
  }
}

/** The last non-empty assistant text, the turn-end reason, and the turn count. */
export function summarize(events: readonly SessionEvent[], firstSeq: number): {
  text: string
  reason: TurnEndReason | undefined
  turns: number
} {
  let started = false
  let text = ''
  let turns = 0
  let reason: TurnEndReason | undefined
  for (const event of events) {
    if (event.seq < firstSeq) continue
    if (event.type === 'turn/start') {
      started = true
      turns += 1
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = event.data.message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('')
      if (joined !== '') text = joined
      continue
    }
    if (event.type === 'turn/end') reason = event.data.reason
  }
  return { text, reason, turns }
}
