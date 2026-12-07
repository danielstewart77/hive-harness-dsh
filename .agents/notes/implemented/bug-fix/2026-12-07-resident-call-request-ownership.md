# Agent Note: Resident call request ownership

Status: implemented

English | [中文](2026-12-07-resident-call-request-ownership.zh.md)

## Problem

Session identity alone cannot determine which resident request owns a tool completion. A delayed result from a retired native turn can arrive while another request is waiting and incorrectly reset its watchdog. Child tools and model-authored captions can also cross into parent progress without the intended attribution or confidentiality.

## Decision

The resident driver captures the request id at admission of each new native turn, then stores that owner with every announced call. Matching results reuse that saved outer id rather than the current waiting request. Genuine idle native-turn tools are explicitly unsolicited. Unknown calls, wrong-turn results, duplicate events and retired native-turn starts/results are suppressed. Correlation entries retire at native-turn end or request settlement, bounding their lifetime to the admitted turn.

The one-shot driver applies the same native turn/step and known-call correlation within one invocation, admitting its legitimate goal rounds. Resume does not authorize prior-call result rewrites, unknown completions or duplicate notifications as activity. Correlation state retires at native-turn end and listener disposal; call ids remain stable when reused in later steps or rounds.

Both drivers filter tools to the owning session. Shared start/done serializers retain existing stable call ids and names, omit raw model captions and data-bearing fields, and preserve the mounted shell executor's effective timeout defaults/caps. This changes progress output only, not model history or execution.

## Alternatives considered

Stamping the current request at completion confuses session identity with request ownership. Omitting outer ids lets the receiver repeat that mistake. Retaining retired calls indefinitely permits unbounded correlation state; suppressing retired results prevents them from moving a later request's silence clock. Forwarding child tools or model captions is not a substitute for correctly attributed, data-minimal progress.

## Consequences

Late and duplicate completions cannot become activity for a subsequent request. Genuine unsolicited tool activity remains distinct from requested progress. A paired Hive receiver must preserve request ids and refuse stale/unsolicited tool events. This patch does not rewrite that receiver or activate a mounted runtime. Identity fields remain protocol identities, not a universal secret sanitizer.

## Verification

Gated one-shot create/resume regressions reject prior result rewrites and validate current calls, duplicates, step/id reuse and goal rounds. Assembled source and plain-Node built one-shot acceptance use a lawful prior-result content rewrite across invocations. Real SessionStore resident regressions append an old result during a second request, exercise old idle starts/results, unknown ids, wrong native turns, duplicates, child isolation and genuine unsolicited calls. Both drivers retain executor defaults/caps, background omission and data exclusion. A keyless assembled resident snapshot legally rewrites old tool-result content during the next native turn, preserving the old turn/call identity under the real session invariant. It exercises real Loader/process output and real local tools. Plain-Node built-export acceptance uses the published entry and private compiled artifacts without provider calls. Interval traffic counting of result rewrites is outside this progress fix.
