/** Loader process host for the real Hive one-shot runner; no environment file loading. */
import { boot, installFailLoud } from '@deepseek-ai/dsh-app-boot'
const uninstall = installFailLoud('hive-oneshot-owner-snapshot')
let finish!: (code: number) => void
const ended = new Promise<number>(resolve => { finish = resolve })
const configPath = process.argv[2]
if (configPath === undefined) throw new Error('Expected a Loader config path')
const ctx = await boot('hive-oneshot-owner-snapshot', configPath, undefined, host => {
  host.provide('appExit', finish)
})
try {
  process.exitCode = await ended
} finally {
  await ctx.fiber.dispose()
  uninstall()
}
