# `@hive/dsh-headless-resumable`

English | [中文](README.zh.md)

A one-shot `dsh` surface that runs a turn in a conversation **it did not mint**.

The hive's one invariant is that hive-comms mints the conversation id when it
writes the session row, and hands that id to every spawn: `--session-id` for the
conversation's first process, `--resume` for every process after it. A mind
handed no id raises rather than inventing one. That is what makes a Telegram
turn and a browser-terminal turn the same conversation.

`@deepseek-ai/dsh-headless` mints `session-${randomUUID()}` and exposes no way
to continue anything, so a mind built on it could answer exactly one turn and
never the turn after — and every feature downstream of that (rotation,
cross-surface pickup, late turns, carry-forward) is a statement about a
conversation persisting across processes.

Both halves it needs already exist in `@deepseek-ai/dsh-agent`: `create` takes
the session id it is given, and `resume` loads a persisted one. What was missing
was a surface exposing them. This is that surface, and nothing else.

## What it adds beyond resuming

- **The turn comes back as data.** One line of JSON on stdout: the session it
  ran in, how it stopped, the final assistant text, the error code if there was
  one, and the tool traffic. A process exit status can carry none of that, and
  the tool traffic is the only measurement the training loop's first phase has.
- **Every refusal is a refusal.** No id, both ids, no task, no model, or a
  session that cannot be loaded — each reported as itself. Asked to continue a
  conversation that is not there, it refuses instead of creating one: creating
  one would answer in a conversation with no history and leave the one that was
  meant untouched and unfindable.
- **No compaction.** The hive rotates a conversation that has outgrown its
  model onto a fresh one carrying a summary, deciding when from the size each
  turn reports, so the harness never shrinks a conversation underneath it. A
  turn that hits the ceiling anyway reports `CONTEXT_WINDOW_EXCEEDED`.
- **A turn that could not be saved still reports.** When the final save is
  refused, most often because another process wrote to the same conversation
  first, the report carries the turn's text with `outcome: error` and the
  store's own code (`SESSION_WRITER_CONFLICT`, or `TURN_NOT_SAVED` when it
  gave none). The words were streamed; some or all of the turn may be missing
  from the stored conversation. A turn that ended in an error of its own keeps
  that code and names the failed save beside it. A resident process then
  exits, since what it holds may no longer be what is stored, and the next
  turn starts a fresh one on the stored conversation.
- **A goal run stops when the hive says rotate.** Every goal round ends at the
  Stop hook like any other turn. A Stop hook printing `{"rotate": true}` ends
  the run after that round with `outcome: rotation_needed` and
  `goal: {objective, roundsLeft}`, and the hive carries the goal onto the fresh
  conversation. The harness never rotates by itself.

## Tool progress ownership

Both drivers emit whole tool start/completion lines for the owning session and for its delegates. The shared `toolLine`/`toolDoneLine` serializers preserve call ids, tool names and the call's caption (the model's narration, cut to 160 characters) and omit commands, the other arguments and results. Shell `limitMs` uses the installed executor's effective defaults/caps; unknown limits and background starts do not claim deadline protection. Identity fields are not a universal secret scrub.

Resident tool starts capture the request id that admitted their native turn. Matching completions carry that saved outer `id`, separate from the nested call id. A delegate's lines carry the request it was first heard under while that request is still being answered. Genuine idle native-turn tools, and a delegate that has outlived its request, carry `unsolicited: true`. The ready line's `reports` includes `tool_owner`. Retired turns, unknown calls, wrong-turn completions and duplicate events are suppressed rather than assigned to the next request. Correlation state is retired at native-turn end or request settlement. The paired Hive adapter must preserve request ids and reject stale/unsolicited tool events; this package does not change that receiver.

One-shot correlation belongs to one invocation, including all of its admitted goal rounds. Only calls from newly admitted native turns and their matching turn/step completions emit progress. Resuming a session does not admit old result-content rewrites, unknown completions or duplicate notifications. Native-turn retirement prevents these events from resetting the next invocation's silence clock while preserving legitimate call-id reuse in later steps or rounds.

This output-only policy adds no model prompt, schemas, history tokens or KV Cache overhead. Tool results remain in the original session log.

## Where it lives

In the tree, at `hive/dsh-headless-resumable`, a workspace member named in
`pnpm-workspace.yaml`. This harness is maintained independently of the
DeepSeek developer preview it was forked from, so there is no upstream to stay
out of the way of and nothing is gained by keeping the surface at arm's length.

A published copy of this one package lives at
`github.com/danielstewart77/dsh-headless-resumable`, MIT, for anyone running
the preview itself. The tree here is the working copy.

## Tests

```sh
../../node_modules/.bin/vitest run
```

Tests run over the real `SessionStore` and `AgentRegistry` with a scripted agent factory. Focused ownership regressions include late old-call results during a second request, duplicate/unknown calls, idle unsolicited tools, delegate attribution and effective shell limits. Keyless assembled snapshots exercise the real Loader/process output.

## The command-line proof

The tests run the module in-process. This runs it the way a mind will: the real
`dsh` launcher, a profile directory, and a real model.

`profile/` is that profile — `package.json` naming the two bundle layers
(`@deepseek-ai/dsh-base`, then this package) and `cordis.patch.yml` pointing the
model seam at this host's inference proxy. Nothing in it is defaulted: the
model, its provider route, that route's endpoint and the model's context window
all come from the spawn's environment (`DSH_MODEL`, `DSH_PROVIDER`,
`DSH_PROXY_BASE_URL`, `DSH_MODEL_CONTEXT_WINDOW`), because the gateway resolves
the model per session and a profile holding a house favourite is how a wrong
model goes unnoticed for weeks. Copy it to
`$DSH_HOME/profiles/hive/`, symlink this package into the profile's
`node_modules/@hive/`, and export `HIVE_PROXY_KEY` with the mind's proxy
credential. `dsh` resolves every in-box bundle from its own installation, so
only this package needs the link.

This package is compiled by the host TypeScript project — it is a reference of
`tsconfig.host.json`, and its `exports` point at that emit (`lib/types/*.js`)
rather than at `src/*.ts`. Plain `node` cannot load a `.ts` entry, so a profile
symlinking the source tree would die at its first import with
`ERR_UNKNOWN_FILE_EXTENSION`. It is deliberately **not** in `tsdown`'s
workspace list: a bundled `lib/index.js` buys nothing for a plugin that is only
ever resolved from the tree it was built in.

The monorepo has to be built first, both faces:

```sh
./node_modules/.bin/tsc -b tsconfig.host.json
./node_modules/.bin/tsdown --env.DSH_BUILD_FACE host
./node_modules/.bin/tsc -b tsconfig.client.json
./node_modules/.bin/tsdown --env.DSH_BUILD_FACE client
```

Both faces are needed because `dsh-base` mounts `dsh-api-gateway`, whose
`lib/index.js` is emitted by the client face.

For a mind container, build the tree with the repository's `Dockerfile`
instead: it runs the install and both faces on the mind image's base, so the
native modules (sharp, node-pty, koffi) match the container's glibc, and it
writes the tree to a host folder owned by the user running the command:

```sh
docker build --target tree --output type=local,dest="$HIVE_HOME/dsh" .
```

Mount that folder read-only at `/opt/dsh`; the launcher is
`/opt/dsh/apps/cli/lib/bin.js`.

What it shows, on `qwen35-131k` through the proxy:

- `--task-file <path>` carries a turn argv cannot: a composed system prompt
  plus a user message runs past `MAX_ARG_STRLEN` (128 KiB), which is a limit on
  one argv entry regardless of total command-line room.
- `--session-id <id> "..."` answers in the id it was handed and reports
  `{"mode":"create","outcome":"completed"}`.
- `--resume <id> "..."` in a **separate process** answers from the first
  process's history — the turn that asked what word it had been told to use
  answered with that word.
- `--resume` against an id nothing ever created reports
  `outcome: refused`, `NO_SUCH_SESSION`, and creates nothing.
- No id at all is refused by the command line, before an agent exists.
- A turn that reads a file reports `traffic: {emitted: 1, answered: 1,
  succeeded: 1, callsByTool: {read: 1}}`.
