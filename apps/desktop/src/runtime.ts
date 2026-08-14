/**
 * Runtime supervisor: owns the `dsh --profile web` child process and turns its
 * stdout into the desktop shell's readiness/exit contract. Pure Node — no
 * Electron imports — so the same code is exercised headlessly by
 * `scripts/desktop/verify-runtime.mjs` and by the Electron main process.
 *
 * Contract (verified on Windows 11, 2026-08-14):
 * - The child prints `dsh web: http://127.0.0.1:<port>` once the server binds;
 *   `--port 0` makes the OS assign a free port, so conflicts are impossible.
 * - Windows cannot deliver a catchable SIGTERM to a spawned node child (it is
 *   terminated by signal, exit code null) — `stop()` therefore uses a grace
 *   period then SIGKILL rather than assuming graceful teardown.
 * @module dsh-desktop/runtime
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** Readiness URL line the web profile prints once the server has bound. */
const URL_RE = /dsh web: (http:\/\/127\.0\.0\.1:\d+)/

/** Options for {@link Runtime}. */
export interface RuntimeOptions {
  /** Node executable (bundled portable `node.exe`, or `node` from PATH). */
  nodePath: string
  /** Absolute path to the dsh bin (`.../@deepseek-ai/dsh/lib/bin.js`). */
  binPath: string
  /** `$DSH_HOME` for the child — every profile/storage path lands under this root. */
  home: string
  /** Child working directory — the workspace the agent operates on. */
  cwd: string
  /** Log file the child's stdout/stderr are appended to (truncated on start). */
  logPath: string
  /** Port argument; `0` (default) lets the OS assign a free one. */
  port?: string
  /** Milliseconds to wait for the readiness line before failing. */
  readyTimeoutMs?: number
}

/** Supervisor callbacks. */
export interface RuntimeEvents {
  /** Fired with the canonical URL once the runtime is ready to serve. */
  onReady(url: string): void
  /** Fired when the child exits; `requested` distinguishes shell-initiated stops from crashes. */
  onExit(code: number | null, signal: NodeJS.Signals | null, requested: boolean): void
  /** Streamed child output (already written to the log file). */
  onLog?(line: string): void
}

/** Owns the dsh web child process for the desktop shell. */
export class Runtime {
  private child: ChildProcess | undefined
  private readonly options: RuntimeOptions
  private readonly events: RuntimeEvents
  private stopRequested = false

  constructor(options: RuntimeOptions, events: RuntimeEvents) {
    this.options = options
    this.events = events
  }

  /** Whether the child is currently alive. */
  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null
  }

  /**
   * Spawn the runtime and wait for the readiness line.
   * @returns the canonical local URL.
   * @throws when the child exits early, fails to spawn, or no readiness line
   * arrives within {@link RuntimeOptions.readyTimeoutMs}.
   */
  async start(): Promise<string> {
    if (this.child !== undefined) throw new Error('runtime: already started')
    mkdirSync(dirname(this.options.logPath), { recursive: true })
    const log = createWriteStream(this.options.logPath, { flags: 'w' })
    const child = spawn(this.options.nodePath, [
      this.options.binPath, '--profile', 'web', '--port', this.options.port ?? '0',
    ], {
      env: { ...process.env, DSH_HOME: this.options.home },
      cwd: this.options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child

    const write = (text: string): void => {
      log.write(text)
      this.events.onLog?.(text)
    }
    let stdout = ''
    let resolveReady: (url: string) => void
    let rejectReady: (err: Error) => void
    const ready = new Promise<string>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stdout += text
      write(text)
      if (URL_RE.test(stdout) === false) return
      if (timer !== undefined) clearTimeout(timer)
      resolveReady(stdout.match(URL_RE)?.[1] ?? '')
    })
    child.stderr?.on('data', (chunk: Buffer) => write(chunk.toString()))
    child.on('error', error => rejectReady(new Error(`runtime: spawn failed: ${error.message}`)))
    child.on('exit', (code, signal) => {
      log.end()
      rejectReady(new Error(`runtime exited (code ${code}, signal ${signal}) before the readiness line`))
      this.events.onExit(code, signal, this.stopRequested)
    })
    const timer: NodeJS.Timeout | undefined = setTimeout(() => {
      rejectReady(new Error(`runtime: no readiness line within ${String(this.options.readyTimeoutMs ?? 120_000)}ms`))
      this.killNow()
    }, this.options.readyTimeoutMs ?? 120_000)

    return ready
  }

  /**
   * Stop the child: SIGTERM first, then SIGKILL after a 10s grace period.
   * Idempotent; safe to call whether or not the child is alive.
   */
  async stop(): Promise<void> {
    this.stopRequested = true
    const child = this.child
    if (child === undefined || child.exitCode !== null) return
    child.kill('SIGTERM')
    const stopped = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 10_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    if (!stopped && child.exitCode === null) this.killNow()
  }

  /** Force-terminate the child if it is still alive. */
  private killNow(): void {
    const child = this.child
    if (child !== undefined && child.exitCode === null) child.kill('SIGKILL')
  }
}
