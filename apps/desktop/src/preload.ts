/**
 * Minimal preload bridge for the dsh SPA. The Web UI does not need any desktop
 * API for v1; this exposes just enough for future chrome actions (open the log
 * folder from a menu, read the app version) while keeping context isolation on.
 * @module dsh-desktop/preload
 */

import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('dshDesktop', {
  /** The shell's own version, independent of the bundled runtime's. */
  version: '0.1.0',
  /** Ask the main process to reveal the runtime log directory. */
  openLogsFolder: (): void => {
    ipcRenderer.send('desktop:open-logs')
  },
})
