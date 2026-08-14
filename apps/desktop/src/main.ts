/**
 * Electron main: the desktop shell's launcher. Acquires the single-instance
 * lock, spawns and supervises the dsh runtime child, opens the WebView once the
 * runtime prints its readiness URL, and routes crashes to an error dialog with
 * bounded restart. The window chrome is plain Chromium loading the runtime's
 * own SPA — no Harness code runs in this process.
 *
 * Smoke mode (`--smoke`) writes a result file and quits, so CI can prove the
 * whole chain (spawn → readiness → window load) without a human watching.
 * @module dsh-desktop/main
 */

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Runtime } from './runtime.js'
import { resolvePackagedRuntimePaths, resolveRuntimePaths } from './paths.js'

const isSmoke = process.argv.includes('--smoke')
const smokeFile = process.env.DSH_DESKTOP_SMOKE_FILE ?? join(app.getPath('temp'), 'dsh-desktop-smoke.json')

/** Test seam: point userData (and therefore logs/DSH_HOME) at a temp dir. */
if (process.env.DSH_DESKTOP_USERDATA !== undefined) app.setPath('userData', process.env.DSH_DESKTOP_USERDATA)
const userData = app.getPath('userData')
const logDir = join(userData, 'logs')
const runtimeLogPath = join(logDir, 'runtime.log')
const home = process.env.DSH_DESKTOP_HOME ?? join(userData, 'dsh')

const MAX_RESTARTS = 3
let mainWindow: BrowserWindow | undefined
let runtime: Runtime | undefined
let crashCount = 0
let stopping = false

/** The workspace the runtime boots in: last-used, else the user Documents. */
function persistedWorkspace(): string {
  try {
    const state = JSON.parse(readFileSync(join(userData, 'desktop-state.json'), 'utf8')) as { workspace?: unknown }
    if (typeof state.workspace === 'string' && existsSync(state.workspace)) return state.workspace
  } catch {
    // First run — fall through to the default.
  }
  return join(homedir(), 'Documents')
}

/** Open the runtime window pointed at the readiness URL. */
async function createWindow(url: string): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'DSH Desktop',
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.js', import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  await mainWindow.loadURL(url)
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && input.control && input.key.toLowerCase() === 'i') {
      mainWindow?.webContents.openDevTools()
    }
  })
  mainWindow.on('closed', () => {
    mainWindow = undefined
  })
}

/** Persist a smoke result and quit. */
function finishSmoke(success: boolean, url?: string, error?: string): void {
  writeFileSync(smokeFile, JSON.stringify({ success, url, error, userData, home }, null, 2))
  process.stdout.write(`DSH_DESKTOP_SMOKE_${success ? 'OK' : 'FAIL'} ${url ?? error ?? ''}\n`)
  app.quit()
}

/** Spawn (or restart) the runtime and wire the crash dialog. */
function startRuntime(): void {
  const { node, bin } = app.isPackaged ? resolvePackagedRuntimePaths() : resolveRuntimePaths()
  if (!existsSync(bin)) {
    const message = `Runtime not found at ${bin}.\nRun scripts/desktop/stage-runtime.mjs first, or set DSH_DESKTOP_RUNTIME_SOURCE=repo for development.`
    if (isSmoke) {
      finishSmoke(false, undefined, message)
      return
    }
    dialog.showErrorBox('DSH Desktop', message)
    app.quit()
    return
  }
  runtime = new Runtime(
    { nodePath: node, binPath: bin, home, cwd: persistedWorkspace(), logPath: runtimeLogPath },
    {
      onReady: () => {
        crashCount = 0
      },
      onExit: (code, signal, requested) => {
        if (requested) return
        crashCount += 1
        if (isSmoke) {
          finishSmoke(false, undefined, `runtime exited (code ${code}, signal ${signal})`)
          return
        }
        if (crashCount > MAX_RESTARTS) {
          dialog.showErrorBox('DSH Desktop crashed', `The runtime exited (code ${code}).\nLog: ${runtimeLogPath}`)
          app.quit()
          return
        }
        void dialog.showMessageBox({
          type: 'error',
          title: 'DSH Desktop',
          message: `The runtime exited (code ${code}). Restarting (${crashCount}/${MAX_RESTARTS})…`,
          buttons: ['Restart now', 'Quit'],
          defaultId: 0,
        }).then(({ response }) => {
          if (response === 0) startRuntime()
          else app.quit()
        })
      },
    },
  )
  void runtime.start().then(async (url) => {
    crashCount = 0
    await createWindow(url)
    if (isSmoke) {
      const ok = mainWindow !== undefined && !mainWindow.isDestroyed()
      setTimeout(() => finishSmoke(ok, url), 1_500)
    }
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    if (isSmoke) {
      finishSmoke(false, undefined, message)
      return
    }
    dialog.showErrorBox('DSH Desktop', `Failed to start the runtime: ${message}\nLog: ${runtimeLogPath}`)
    app.quit()
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow === undefined) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
  app.on('before-quit', (event) => {
    if (stopping || runtime === undefined || !runtime.running) return
    event.preventDefault()
    stopping = true
    void runtime.stop().finally(() => app.quit())
  })
  app.on('window-all-closed', () => app.quit())
  app.whenReady().then(() => {
    ipcMain.on('desktop:open-logs', () => void shell.openPath(logDir))
    startRuntime()
  })
}
