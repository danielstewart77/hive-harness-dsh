/** Two real one-shot Loader processes prove create/resume invocation tool ownership. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import { execa } from 'execa'
import { expect, it } from 'vitest'

it('keeps a lawful old-result rewrite out of the resumed one-shot tool stream', async () => {
  const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
  const cwd = await mkdtemp(join(tmpdir(), 'hive-oneshot-owner-'))
  try {
    for (const mode of ['create', 'resume']) {
      const launch = resolveExampleLaunch({
        srcBin: fixture('hive-oneshot-owner-driver.ts'),
        libBin: fixture('hive-oneshot-owner-driver.ts'),
        configArgs: [fixture('hive-oneshot-owner.cordis.yml')],
        tsconfigPath: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
        env: {
          DSH_HOME: join(cwd, '.dsh'), DSH_SNAPSHOT: 'replay', DSH_ONESHOT_OWNER_MODE: mode,
          DSH_PERMISSION_MODE: 'danger-full-access', DSH_TELEMETRY_DISABLED: '1',
        },
      })
      const result = await execa(launch.command, launch.args, { cwd, env: launch.env, timeout: 30000, reject: false })
      expect(result.exitCode, result.stderr).toBe(0)
      const expected = await readFile(fileURLToPath(new URL(`./snapshots/hive-oneshot-owner/${mode}.expected.jsonl`, import.meta.url)), 'utf8')
      expect(result.stdout + '\n').toBe(expected)
      expect(result.stdout).not.toContain('PRIVATE_')
      if (mode === 'resume') expect(result.stdout).not.toContain('"id":"c1"')
    }
    for (const call of ['c1', 'c2']) {
      expect(await readFile(join(cwd, `${call}-proof.txt`), 'utf8')).toBe('PRIVATE_ARGUMENT_SENTINEL')
    }
    const proof = JSON.parse(await readFile(join(cwd, 'oneshot-late-proof.json'), 'utf8')) as { oldTurn: number; activeTurn: number; callId: string }
    expect(proof.callId).toBe('c1')
    expect(proof.activeTurn).toBeGreaterThan(proof.oldTurn)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}, 75000)
