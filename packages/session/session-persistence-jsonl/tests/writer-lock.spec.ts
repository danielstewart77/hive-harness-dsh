/** Native writer ownership must conflict across opens and recover after holder death. */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'
import { JsonlWriterConflictError, withWriterLock } from '../src/writer-lock.ts'

const childBin = fileURLToPath(new URL('./writer-lock-child.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../../tsconfig.base.json', import.meta.url))

describe('native JSONL writer locks', () => {
  it('rejects a second independent open in the same process while the owner awaits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-lock-'))
    const path = join(root, 'session.writer.lock')
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let acquired!: () => void
    const ready = new Promise<void>((resolve) => { acquired = resolve })
    const owner = withWriterLock(path, async () => {
      acquired()
      await released
      return 'owner committed'
    })
    try {
      await ready
      let ran = false
      await expect(withWriterLock(path, async () => { ran = true })).rejects.toMatchObject({
        name: 'JsonlWriterConflictError', code: 'SESSION_WRITER_CONFLICT',
      })
      expect(ran).toBe(false)
      release()
      expect(await owner).toBe('owner committed')
      expect(await withWriterLock(path, async () => 'next owner')).toBe('next owner')
      expect((await stat(path)).isFile()).toBe(true)
    } finally {
      release()
      await owner
      await rm(root, { recursive: true, force: true })
    }
  })

  it('releases on callback failure while preserving the sidecar', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-lock-error-'))
    const path = join(root, 'session.writer.lock')
    const failure = new Error('mutation failed')
    try {
      await expect(withWriterLock(path, async () => { throw failure })).rejects.toBe(failure)
      expect(await withWriterLock(path, async () => 42)).toBe(42)
      expect(await readFile(path)).toEqual(Buffer.alloc(0))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('releases a real child-held lock after abrupt process death without deleting its sidecar', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-lock-crash-'))
    const path = join(root, 'session.writer.lock')
    // This fixture tests the source lock module itself, not Cordis artifact resolution.
    const launch = resolveExampleLaunch({ srcBin: childBin, libBin: childBin, tsconfigPath, configArgs: [path] })
    const child = spawn(launch.command, launch.args, {
      cwd: root,
      env: { ...launch.env, PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, 'home') },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let stderr = ''
    child.stderr!.on('data', (data) => { stderr += String(data) })
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) =>{  resolve({ code, signal }) })
    })
    void done.catch(() => undefined)
    try {
      const ready = await new Promise<{ kind: string; pid: number }>((resolve, reject) => {
        child.once('message', (message) =>{  resolve(message as { kind: string; pid: number }) })
        void done.then((result) =>{  reject(new Error(`holder exited before acquiring: ${JSON.stringify(result)} ${stderr}`)) }, reject)
      })
      expect(ready).toMatchObject({ kind: 'locked', pid: child.pid })
      const before = await stat(path)
      let contenderRan = false
      const conflict = await withWriterLock(path, async () => { contenderRan = true }).catch((error: unknown) => error)
      expect(conflict).toBeInstanceOf(JsonlWriterConflictError)
      expect(conflict).toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
      expect(contenderRan).toBe(false)
      expect(child.kill('SIGKILL')).toBe(true)
      const exit = await done
      expect(exit.signal === 'SIGKILL' || exit.code !== 0).toBe(true)
      expect(await withWriterLock(path, async () => 'recovered')).toBe('recovered')
      const after = await stat(path)
      expect(after.ino).toBe(before.ino)
      expect(after.dev).toBe(before.dev)
      expect(await readFile(path)).toEqual(Buffer.alloc(0))
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await done
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('keeps a live child lease through forced GC even when its callback has no reachable resolver', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-lock-gc-'))
    const path = join(root, 'session.writer.lock')
    const launch = resolveExampleLaunch({ srcBin: childBin, libBin: childBin, tsconfigPath, configArgs: [path, 'unrooted-gc'] })
    const child = spawn(launch.command, ['--expose-gc', ...launch.args], {
      cwd: root,
      env: { ...launch.env, PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, 'home') },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let stderr = ''
    child.stderr!.on('data', (data) => { stderr += String(data) })
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => { resolve({ code, signal }) })
    })
    void done.catch(() => undefined)
    type Notice = { kind: string; pid: number; dev?: string; ino?: string; heldDescriptors?: number }
    const notice = (): Promise<Notice> => new Promise((resolve, reject) => {
      child.once('message', (message) => { resolve(message as Notice) })
      void done.then((exit) => { reject(new Error(`holder exited before notice: ${JSON.stringify(exit)} ${stderr}`)) }, reject)
    })
    try {
      expect(await notice()).toMatchObject({ kind: 'locked', pid: child.pid })
      const identity = await stat(path, { bigint: true })
      for (let cycle = 0; cycle < 2; cycle++) {
        const collected = notice()
        child.send({ kind: 'collect' })
        const result = await collected
        expect(result).toMatchObject({ kind: 'collected', pid: child.pid, dev: String(identity.dev), ino: String(identity.ino) })
        expect(child.exitCode).toBeNull()
        expect(child.signalCode).toBeNull()
        if (process.platform === 'linux') expect(result.heldDescriptors).toBeGreaterThan(0)
        let ran = false
        await expect(withWriterLock(path, async () => { ran = true })).rejects.toMatchObject({ code: 'SESSION_WRITER_CONFLICT' })
        expect(ran).toBe(false)
      }
      expect(stderr).not.toContain('on garbage collection')
      expect(child.kill('SIGKILL')).toBe(true)
      await done
      expect(await withWriterLock(path, async () => 'after process exit')).toBe('after process exit')
      const after = await stat(path, { bigint: true })
      expect(after.ino).toBe(identity.ino)
      expect(after.dev).toBe(identity.dev)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await done
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)
})
