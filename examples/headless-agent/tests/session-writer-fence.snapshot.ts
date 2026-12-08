/** Assembled headless JSONL regression: a stale writer refuses without changing history. */
import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { describe, expect, it } from 'vitest'

const configPath = fileURLToPath(new URL('../session-writer-fence.cordis.snapshot.yml', import.meta.url))
const binScript = fileURLToPath(new URL('./fixtures/session-writer-fence/driver.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const replayFixture = fileURLToPath(new URL('./workspace-context-resume-snapshots/offline-edit/replay.jsonl', import.meta.url))

describe('session writer fence through the assembled headless app', () => {
  it('shows SESSION_WRITER_CONFLICT and preserves the winning durable transcript byte-for-byte', async () => {
    const result = await runLoaderSmoke({
      label: 'assembled stale JSONL writer refusal',
      tempDirPrefix: 'dsh-assembled-writer-fence-',
      binScript,
      libBinScript: binScript,
      configPath,
      tsconfigPath,
      env: { DSH_SNAPSHOT_FILE: replayFixture, DEEPSEEK_API_KEY: '' },
      expectedExitCode: 1,
      inspect: async (cwd) => {
        const before = await readFile(join(cwd, 'winning-history.jsonl'))
        const after = await readFile(join(cwd, 'after-stale-history.jsonl'))
        const path = await readFile(join(cwd, 'history-path.txt'), 'utf8')
        expect(after).toEqual(before)
        expect(await readFile(path)).toEqual(before)
        const rows = before.toString('utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
        // Temp cwd belongs to the header, not the stable transcript assertion.
        const [header, ...events] = rows
        expect(header).toEqual({
          type: 'session', version: 0, id: 'assembled-stale-writer', createdAt: 1,
          cwd: await realpath(cwd), delegationDepth: 0,
        })
        expect(events).toEqual([
          { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
          { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
          { type: 'turn/start', seq: 2, time: 3, data: { turn: 2 } },
          { type: 'turn/end', seq: 3, time: 4, data: { turn: 2, reason: { kind: 'completed' } } },
        ])
      },
    })
    expect(result.stderr).toContain('SESSION_WRITER_CONFLICT')
    expect(result.stdout.trim()).toBe('{"type":"writer_fence","persistedHistoryUnchanged":true}')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
