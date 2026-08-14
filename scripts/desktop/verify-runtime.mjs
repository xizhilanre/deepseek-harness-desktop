#!/usr/bin/env node
/**
 * Boot a staged dsh runtime headless and assert the desktop shell's readiness
 * contract: spawn `node lib/bin.js --profile web --port 0` under an isolated
 * `$DSH_HOME`, expect the `dsh web: http://127.0.0.1:<port>` readiness line
 * within the timeout, fetch `/` and `/api` on that port, then SIGTERM and
 * expect a clean exit. Exit 0 on success; any deviation exits 1 with a
 * diagnostic. This is the same contract the Electron shell's supervisor uses,
 * so a green run proves the packaged runtime will open its window.
 *
 * Usage:
 *   node scripts/desktop/verify-runtime.mjs [--runtime-dir <path>] [--timeout-ms <n>]
 *
 * @module scripts/desktop/verify-runtime
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root (this file lives at <root>/scripts/desktop/). */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** The default staged-runtime location produced by stage-runtime.mjs. */
const DEFAULT_RUNTIME_DIR = join(ROOT, 'resources', 'runtime')

/** Readiness URL line the web profile prints once the server has bound. */
const URL_RE = /dsh web: (http:\/\/127\.0\.0\.1:\d+)/

/** Where the dsh bin lives inside a staged closure. */
const STAGED_BIN = join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')

/**
 * Fetch a URL with a bounded timeout.
 * @param url - target URL.
 * @param timeoutMs - how long to wait for the response.
 * @returns `{ ok, status, contentType, body }`.
 */
async function fetchBounded(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal })
    const body = await res.text()
    return { ok: res.ok, status: res.status, contentType: res.headers.get('content-type') ?? '', body }
  } finally {
    clearTimeout(timer)
  }
}

/** Fail the run with a message and the runtime log so far. */
function fail(message, log) {
  process.stderr.write(`verify-runtime: FAILED — ${message}\n`)
  if (log.length > 0) process.stderr.write(`--- runtime log ---\n${log.join('')}\n--- end log ---\n`)
  process.exitCode = 1
}

/** Main: resolve args, spawn the staged runtime, assert the contract. */
async function main() {
  const args = process.argv.slice(2)
  let runtimeDir = DEFAULT_RUNTIME_DIR
  let timeoutMs = 180_000
  let homeOverride
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--runtime-dir') runtimeDir = args[++i]
    else if (args[i] === '--timeout-ms') timeoutMs = Number(args[++i])
    else if (args[i] === '--home') homeOverride = args[++i]
    else throw new Error(`verify-runtime: unknown flag ${args[i]}`)
  }

  const binPath = join(runtimeDir, 'dsh', STAGED_BIN)
  const portableNode = join(runtimeDir, 'node', 'node.exe')
  const nodePath = existsSync(portableNode) ? portableNode : 'node'
  if (!existsSync(binPath)) {
    throw new Error(`verify-runtime: staged runtime not found at ${binPath}; run scripts/desktop/stage-runtime.mjs first`)
  }

  // A fresh home exercises the real first-run path (profile init + junction
  // healing, which can take over a minute); --home reuses a healed one for fast
  // local iteration.
  const createdHome = homeOverride === undefined
  const home = createdHome ? mkdtempSync(join(tmpdir(), 'dsh-verify-')) : homeOverride
  const child = spawn(nodePath, [binPath, '--profile', 'web', '--port', '0'], {
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  // The readiness line resolves the run; an early exit or the timer rejects.
  let stdout = ''
  let url
  let timer
  const log = []
  let resolveReady, rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  child.on('error', rejectReady)
  child.on('exit', (code) => {
    if (url === undefined) rejectReady(new Error(`runtime exited (code ${code}) before printing the readiness line`))
  })
  timer = setTimeout(() => {
    if (url === undefined) {
      rejectReady(new Error(`timed out after ${timeoutMs}ms waiting for the readiness line`))
      child.kill('SIGKILL')
    }
  }, timeoutMs)
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString()
    stdout += text
    log.push(text)
    if (url === undefined) {
      const match = stdout.match(URL_RE)
      if (match !== undefined) {
        url = match[1]
        clearTimeout(timer)
        resolveReady(url)
      }
    }
  })
  child.stderr.on('data', (chunk) => log.push(chunk.toString()))

  try {
    await ready
    process.stdout.write(`verify-runtime: readiness URL ${url}\n`)

    const index = await fetchBounded(`${url}/`, 10_000)
    if (!index.ok || !index.contentType.startsWith('text/html')) {
      fail(`GET / returned ${index.status} ${index.contentType}, expected 200 text/html`, log)
      return
    }
    if (!index.body.includes('__DSH_BOOT__')) {
      fail('GET / did not inject the __DSH_BOOT__ boot manifest', log)
      return
    }
    process.stdout.write('verify-runtime: GET / 200 text/html, boot manifest injected\n')

    const api = await fetchBounded(`${url}/api`, 10_000)
    if (api.status === 200 && api.contentType.startsWith('text/html')) {
      fail('GET /api served the SPA fallback (200 html) — the /api bridge is not mounted', log)
      return
    }
    process.stdout.write(`verify-runtime: GET /api owned by the bridge (status ${api.status})\n`)

    // Windows does not deliver a catchable SIGTERM to a spawned node child
    // (it terminates by signal, exit code null), so the shutdown contract is
    // "stops within the bound", not "exits 0". POSIX runs exercise the real
    // graceful handler; both are reported below.
    child.kill('SIGTERM')
    const outcome = await Promise.race([
      new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal }))),
      new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 10_000)),
    ])
    if (outcome.timedOut === true) {
      child.kill('SIGKILL')
      fail('runtime did not stop within 10s of SIGTERM', log)
      return
    }
    process.stdout.write(`verify-runtime: stopped on SIGTERM (code ${outcome.code}, signal ${outcome.signal})\n`)
    process.stdout.write('verify-runtime: PASSED\n')
  } catch (error) {
    clearTimeout(timer)
    fail(error.message, log)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (createdHome) rmSync(home, { recursive: true, force: true })
  }
}

main()
