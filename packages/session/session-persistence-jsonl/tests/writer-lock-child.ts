/** Hold the actual kernel lock until released or killed; readiness follows acquisition. */
import { readdir, readlink, stat } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { withWriterLock } from '../src/writer-lock.ts'

const path = process.argv[2]!
const unrooted = process.argv[3] === 'unrooted-gc'
let resume: (() => void) | undefined

async function handleMessage(message: unknown): Promise<void> {
  if (typeof message !== 'object' || message === null || !('kind' in message)) return
  if (message.kind === 'release') resume?.()
  if (message.kind !== 'collect') return
  const collect = (globalThis as typeof globalThis & { gc?: () => void }).gc
  if (collect === undefined) throw new Error('GC fixture requires --expose-gc')
  for (let index = 0; index < 20; index++) {
    collect()
    await setImmediate()
  }
  const identity = await stat(path, { bigint: true })
  let heldDescriptors: number | undefined
  if (process.platform === 'linux') {
    heldDescriptors = 0
    for (const fd of await readdir(`/proc/${process.pid}/fd`)) {
      try {
        if (await readlink(`/proc/${process.pid}/fd/${fd}`) === path) heldDescriptors++
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  process.send!({ kind: 'collected', pid: process.pid, dev: String(identity.dev), ino: String(identity.ino), heldDescriptors })
}

process.on('message', (message: unknown) => {
  void handleMessage(message).catch((error: unknown) => {
    process.stderr.write(`${String(error)}\n`)
    process.exit(1)
  })
})

await withWriterLock(path, async () => {
  process.send!({ kind: 'locked', pid: process.pid })
  if (unrooted) {
    // The lock itself must retain its lease when this promise has no reachable resolver.
    await new Promise<void>(() => {})
  } else {
    // Ordinary ownership retains a reachable completion through the IPC listener.
    await new Promise<void>((resolve) => { resume = resolve })
  }
})
