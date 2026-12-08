# Agent Note: Fence JSONL mutations against the durable head

Status: implemented

English | [中文](2026-12-08-jsonl-durable-writer-fencing.zh.md)

## Problem

Independent persistence coordinators can each validate an append against the same stale in-memory cursor. Sequential file appends then commit overlapping event sequences. A caught write failure can also truncate bytes committed by another writer, and a repair's revision check can race another append before truncation. The [storage identity decision](2026-07-20-jsonl-storage-identity.md) prevents mutation of the wrong artifact, but its deferred writer exclusion does not prevent these races.

## Decision

Each JSONL mutation holds a nonblocking kernel-owned exclusive lock on a persistent, private per-id sidecar. POSIX uses `flock`; Windows uses `LockFileEx` on a handle that denies delete sharing. The sidecar is never unlinked during operation. Handle close and process death release ownership without PID namespaces, heartbeat expiry or stale-file reclamation. The backend uses its existing Koffi dependency. Active lease callbacks remain strongly rooted until successful handle close; a pending promise alone does not establish ownership.

Append validates the batch against the complete raw committed prefix owned by its coordinator while holding the lock. A coordinator's first append decodes the durable history and compares JSON values, not just event count or stat identity, and so does any append made after the stored revision moved. SQLite performs the same comparison within `BEGIN IMMEDIATE`. The coordinator passes one history array for the session's life and extends it in place after each commit; the backend remembers, by that array's identity and length, the storage revision at which it equalled the stored history (file device, inode, size and timestamps for JSONL, the row's revision counter for SQLite). While the revision is still the one it recorded under the lock, no one else has written, and the log is not read again. Comparing in full on every append cost a read, decode and deep comparison of the whole log about five times a second while a turn streamed: 3 ms per append became 90 ms at 50,000 events. Coordinators retain raw history separately from normalized legacy seed events and extend it only after successful commit. This permits retry after an own failed append rolls back despite timestamp changes, while rejecting same-count replacement branches even when two coordinators share one backend. A stale sequence fails with `JsonlWriterConflictError` and `SESSION_WRITER_CONFLICT`, without renumbering, rewriting or dropping events. Materialization checks global id absence under the same lock. Append, rollback and fsync stay in one locked operation.

Repair receives the exact prepared source revision from the coordinator and compares it again after acquiring the mutation lock. A mismatch rejects before truncation. The lock covers truncation, recovered-record encoding, synthetic closers and fsync. Committed-history corruption remains a validation refusal; fencing does not repair an already corrupted log.

## Alternatives considered

**Instance promise chains.** They serialize one coordinator, not independent coordinators or processes, and cannot establish an authoritative durable head.

**Coordinator lifetime leases.** They need new retirement and ownership semantics across providers and could unnecessarily prohibit read-only inspection or sequential legitimate writers. Per-operation locking plus durable-head validation prevents stale commits without changing session lifecycle.

**The existing atomic-write lockfile.** Its exclusive-create lock deliberately requires operator orphan recovery after a crash. Automatically reclaiming by age or PID cannot prove a paused or namespaced writer is dead. Native locks release on process death and require no new dependency.

**Silent sequence reassignment or validator relaxation.** Reordering events can invent causal history; accepting corrupt history conceals damage. Stale writers must reload explicitly.

## Consequences

Independent stale writers fail closed and failed appends cannot roll back another cooperating writer's commit. One legitimate writer retains batching, packed chunks, both physical encodings and fsync semantics. Lock contention rejects immediately instead of blocking the event loop. The lock directory and sidecars accumulate with session ids; deleting or replacing a live lock sidecar is unsupported. Filesystems must implement kernel lock semantics, and older or external writers that ignore this protocol are not protected. The JSONL backend loads the native lock functions when it starts and fails there, naming the library, if they cannot be loaded, since every save needs them. A SQLite row whose events are rewritten without advancing its revision counter is not noticed by a writer that has already compared its history. The JSONL revision can read as unchanged only after a change that kept the file's size and landed inside one timestamp tick of this backend's own write, which an appending writer cannot produce; on a filesystem with coarse timestamps a same-size rewrite by a non-cooperating writer could pass. The hive runner reports a turn whose final save fails with the turn's text and the store's code instead of exiting without a report; the report says some or all of the turn may be missing from the stored conversation, since earlier batches may already be written and the store retries once as the process ends. A resident runner then stops so the next turn starts from the stored conversation.

Verification covers stale independent coordinators and actual processes, lock contention and crash release, forced garbage collection with a live holder and unchanged inode, revision-raced repair, rollback exclusion, and a keyless assembled application refusal. Existing damaged artifacts require separate conservative offline recovery; no production log is a test fixture or an automatic recovery target.
