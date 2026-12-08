/** Kernel-owned, nonblocking JSONL writer locks; the sidecar is never removed.
 * @module dsh-session-persistence-jsonl/writer-lock
 */
import { open } from 'node:fs/promises'
import { toNamespacedPath } from 'node:path'
import { getSystemErrorName } from 'node:util'

/** Failure to acquire a contended writer lock or to continue the durable head. */
export class JsonlWriterConflictError extends Error {
  /** Stable diagnostic code, also retained by message-only CLI renderers. */
  readonly code = 'SESSION_WRITER_CONFLICT'
  constructor(path: string, detail: string) {
    super(`SESSION_WRITER_CONFLICT: refusing stale or concurrent session writer at "${path}": ${detail}; stop the competing writer and reload the session`)
    this.name = 'JsonlWriterConflictError'
  }
}

type Release = () => void | Promise<void>
type Acquire = (path: string) => Release | Promise<Release>
let bindings: Promise<Acquire> | undefined
// A suspended callback can lose its promise chain to GC. Keep the native
// handle rooted until explicit release succeeds, including failed-close cases.
const activeLeases = new Set<Release>()

/** Bind native functions once; no lock acquisition blocks the event loop. */
async function bindNative(): Promise<Acquire> {
  const koffi = (await import('koffi')).default
  if (process.platform === 'win32') {
    const dll = koffi.load('kernel32.dll')
    const create = dll.func('__stdcall', 'CreateFileW', 'void *', ['str16', 'uint32', 'uint32', 'void *', 'uint32', 'uint32', 'void *'])
    const lock = dll.func('__stdcall', 'LockFileEx', 'int', ['void *', 'uint32', 'uint32', 'uint32', 'uint32', 'void *'])
    const close = dll.func('__stdcall', 'CloseHandle', 'int', ['void *'])
    const lastError = dll.func('__stdcall', 'GetLastError', 'uint32', [])
    const pointerBits = koffi.sizeof('void *') * 8
    const failure = (path: string, syscall: string, win32Code: number): Error =>
      Object.assign(new Error(`${syscall} failed for writer lock "${path}" (Win32 ${win32Code})`),
        { code: 'EIO', syscall, path, win32Code })
    return (path) => {
      // OPEN_ALWAYS, read/write sharing but not delete sharing; the inode must stay fixed.
      const handle: unknown = create(toNamespacedPath(path), 0xc0000000, 3, null, 4, 0, null)
      if (handle === null || BigInt.asIntN(pointerBits, koffi.address(handle)) === -1n) {
        throw failure(path, 'CreateFileW', lastError() as number)
      }
      const release = (): void => {
        if (close(handle) === 0) throw failure(path, 'CloseHandle', lastError() as number)
      }
      // Exclusive + fail immediately, one byte at offset zero, synchronous handle.
      if (lock(handle, 3, 0, 1, 0, Buffer.alloc(pointerBits === 64 ? 32 : 20)) === 0) {
        const code = lastError() as number
        const error = code === 33
          ? new JsonlWriterConflictError(path, 'another writer holds the mutation lock')
          : failure(path, 'LockFileEx', code)
        try { release() } catch (closeError) {
          throw new AggregateError([error, closeError], 'writer lock acquisition and handle close failed')
        }
        throw error
      }
      return release
    }
  }
  // Resolve from the process image, supporting both glibc and musl as well as macOS.
  const libc = koffi.load(null)
  const flock = libc.func('flock', 'int', ['int', 'int'])
  return async (path) => {
    const handle = await open(path, 'a+', 0o600)
    // LOCK_EX | LOCK_NB. Separate opens conflict even inside one process.
    if (flock(handle.fd, 6) !== 0) {
      const errno = koffi.errno()
      const error = errno === koffi.os.errno.EWOULDBLOCK || errno === koffi.os.errno.EAGAIN
        ? new JsonlWriterConflictError(path, 'another writer holds the mutation lock')
        : Object.assign(new Error(`flock failed for writer lock "${path}" (errno ${errno})`),
          { code: getSystemErrorName(-errno), syscall: 'flock', path, errno })
      try { await handle.close() } catch (closeError) {
        throw new AggregateError([error, closeError], 'writer lock acquisition and handle close failed')
      }
      throw error
    }
    return () => handle.close()
  }
}

/** The native lock functions, loaded once. A failed load is not remembered:
 * the next caller tries again and is told the same thing in its own words.
 */
function nativeLock(): Promise<Acquire> {
  bindings ??= bindNative().catch((cause: unknown) => {
    bindings = undefined
    throw new Error(
      'session writer lock is unavailable: the native lock library (koffi) could not be loaded on '
      + `${process.platform}/${process.arch}, so no session can be saved: `
      + (cause instanceof Error ? cause.message : String(cause)),
      { cause },
    )
  })
  return bindings
}

/** Load the native lock functions, or say why they cannot be loaded.
 *
 * Every save takes the lock, so a build that cannot load it cannot save
 * anything. Called when the backend starts, so that is found out before a
 * turn is spent rather than at the first save inside one. Touches no file.
 */
export async function writerLockReady(): Promise<void> {
  await nativeLock()
}

/** Run a mutation holding a kernel lock released even when the process dies.
 * @param path - persistent private sidecar, shared by all writers for this id.
 * @param action - mutation including validation, rollback and fsync.
 * @returns the mutation result; contention fails without changing log bytes.
 */
export async function withWriterLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const release = await (await nativeLock())(path)
  activeLeases.add(release)
  const relinquish = async (): Promise<void> => {
    await release()
    activeLeases.delete(release)
  }
  let result: T
  try {
    result = await action()
  } catch (error) {
    try { await relinquish() } catch (closeError) {
      throw new AggregateError([error, closeError], 'session mutation and writer lock release failed')
    }
    throw error
  }
  await relinquish()
  return result
}
