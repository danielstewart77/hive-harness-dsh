# Agent Note: Resident call request ownership

Status: implemented

English | [中文](2026-12-07-resident-call-request-ownership.zh.md)

## Problem

Session identity alone cannot determine which resident request owns a tool completion. A delayed result from a retired native turn can arrive while another request is waiting and incorrectly reset its watchdog. A delegate's tool lines carried no owner either, so a delegate outliving its request could hold the next request's clock open.

## Decision

The resident driver captures the request id at admission of each new native turn, then stores that owner with every announced call. Matching results reuse that saved outer id rather than the current waiting request. Genuine idle native-turn tools are explicitly unsolicited. Unknown calls, wrong-turn results, duplicate events and retired native-turn starts/results are suppressed. Correlation entries retire at native-turn end or request settlement, bounding their lifetime to the admitted turn.

The one-shot driver applies the same native turn/step and known-call correlation within one invocation, admitting its legitimate goal rounds. Resume does not authorize prior-call result rewrites, unknown completions or duplicate notifications as activity. Correlation state retires at native-turn end and listener disposal; call ids remain stable when reused in later steps or rounds.

A delegate's tool starts and completions are still written: they are the only sign that a mind waiting on a delegate is working, and a reader stopping turns for silence relies on them. In the resident driver they carry the request the delegate was first heard under, and only while that request is still being answered; afterwards they are `unsolicited: true`. Shared start/done serializers retain existing stable call ids and names and the call's caption (the model's own narration, cut to 160 characters, which a stalled turn's message names), omit the command, other arguments and results, and preserve the mounted shell executor's effective timeout defaults/caps. The ready line's `reports` gains `tool_owner`, so a receiver can tell this runner from an older one that tags nothing. This changes progress output only, not model history or execution.

## Alternatives considered

Stamping the current request at completion confuses session identity with request ownership. Omitting outer ids lets the receiver repeat that mistake. Retaining retired calls indefinitely permits unbounded correlation state; suppressing retired results prevents them from moving a later request's silence clock. Suppressing a delegate's tools was tried and withdrawn: the mind's own delegating call carries no time limit, so a silent wait on a working delegate is stopped as stalled. Dropping the caption was withdrawn too: without it a stalled turn can only name the tool.

## Consequences

Late and duplicate completions cannot become activity for a subsequent request. Genuine unsolicited tool activity remains distinct from requested progress. A paired Hive receiver must preserve request ids and refuse stale/unsolicited tool events. This patch does not rewrite that receiver or activate a mounted runtime. Identity fields remain protocol identities, not a universal secret sanitizer.

## Verification

Gated one-shot create/resume regressions reject prior result rewrites and validate current calls, duplicates, step/id reuse and goal rounds. Assembled source and plain-Node built one-shot acceptance use a lawful prior-result content rewrite across invocations. Real SessionStore resident regressions append an old result during a second request, exercise old idle starts/results, unknown ids, wrong native turns, duplicates, delegate attribution (including a delegate outliving its request) and genuine unsolicited calls. Both drivers retain executor defaults/caps, background omission and data exclusion. A keyless assembled resident snapshot legally rewrites old tool-result content during the next native turn, preserving the old turn/call identity under the real session invariant. It exercises real Loader/process output and real local tools. Plain-Node built-export acceptance uses the published entry and private compiled artifacts without provider calls. Interval traffic counting of result rewrites is outside this progress fix.
