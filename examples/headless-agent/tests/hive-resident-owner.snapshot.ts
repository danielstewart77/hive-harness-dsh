/** Real Loader resident stdin/stdout ownership replay; only model input is scripted. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import { execa } from 'execa'
import { expect, it } from 'vitest'

it('does not frame a retired first-call result as belonging to resident request r2', async () => {
  const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
  const cwd = await mkdtemp(join(tmpdir(), 'hive-resident-owner-'))
  const launch = resolveExampleLaunch({
    srcBin: fixture('hive-resident-owner-driver.ts'),
    libBin: fixture('hive-resident-owner-driver.ts'),
    configArgs: [fixture('hive-resident-owner.cordis.yml')],
    tsconfigPath: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
    env: {
      DSH_HOME: join(cwd, '.dsh'), DSH_SNAPSHOT: 'replay',
      DSH_PERMISSION_MODE: 'danger-full-access', DSH_TELEMETRY_DISABLED: '1',
    },
  })
  const child = execa(launch.command, launch.args, {
    cwd, env: launch.env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', timeout: 30000, reject: false,
  })
  if (child.stdout === null || child.stdin === null) throw new Error('Expected resident pipes')
  const lines = createInterface({ input: child.stdout, terminal: false })
  try {
    for await (const line of lines) {
      const row = JSON.parse(line) as Record<string, unknown>
      if ('ready' in row) child.stdin.write(JSON.stringify({ id: 'r1', turn: 'Run the first replayed command.' }) + '\n')
      if ('outcome' in row && row.id === 'r1') child.stdin.write(JSON.stringify({ id: 'r2', turn: 'Run the second replayed command.' }) + '\n')
      if ('outcome' in row && row.id === 'r2') child.stdin.end()
    }
    const result = await child
    expect(result.exitCode, result.stderr).toBe(0)
    const expected = await readFile(fileURLToPath(new URL('./snapshots/hive-resident-owner/stream.expected.jsonl', import.meta.url)), 'utf8')
    expect(result.stdout + '\n').toBe(expected)
    expect(result.stdout).not.toContain('PRIVATE_')
    for (const label of ['first', 'second']) {
      expect(await readFile(join(cwd, `${label}-proof.txt`), 'utf8')).toBe('PRIVATE_ARGUMENT_SENTINEL')
    }
    const proof = JSON.parse(await readFile(join(cwd, 'late-result-proof.json'), 'utf8')) as { oldTurn: number; activeTurn: number }
    expect(proof.activeTurn).toBeGreaterThan(proof.oldTurn)
  } finally {
    lines.close()
    child.kill('SIGTERM')
    await child
    await rm(cwd, { recursive: true, force: true })
  }
}, 45000)
