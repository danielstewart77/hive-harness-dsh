/** Keyless Loader driver for a durable writer refusal, without invoking a model. */
import type { Context } from '@deepseek-ai/cordis'
import { boot, installFailLoud } from '@deepseek-ai/dsh-app-boot'

const uninstall = installFailLoud('session-writer-fence')
let ctx: Context | undefined
try {
  const configPath = process.argv[2]
  if (configPath === undefined) throw new Error('expected a Loader config path')
  ctx = await boot('session-writer-fence', configPath)
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  await ctx?.fiber.dispose()
  uninstall()
}
