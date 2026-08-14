# Desktop Development Guide

English | [中文](development.zh.md)

This page is the implementation guide for the desktop shell designed in [DESIGN.md](DESIGN.md). It records the verified runtime-staging workflow, the measured numbers, and the concrete steps for the Electron shell, packaging, and testing. **Status: in progress — Phase 0-3 are implemented and validated on Windows 11: the staging + verification scripts, the Electron shell (`apps/desktop/`), and electron-builder packaging (NSIS installer + portable ZIP, both smoke-validated end to end). Phase 4 (clean-machine testing) and Phase 5 (release) remain.**

## Prerequisites

- Windows 11 x64 (Windows-first; the same scripts drive POSIX once a portable Node per OS is staged).
- Node.js 24 to run the scripts and boot the runtime (the packaged app bundles its own Node; the runtime engine is `^22.19 || >=24`).
- npm, curl, and PowerShell `Expand-Archive` on PATH (npm arrives with Node; curl and PowerShell ship on Windows 10+).
- Git Bash is convenient for development, but the scripts avoid shell-specific behavior except `cmd /c` for npm on win32.

## Staged runtime layout

The scripts materialize one self-contained runtime under `resources/runtime/` (gitignored — it is build output, never committed):

```text
resources/runtime/
  dsh/                 @deepseek-ai/dsh production closure (317MB, 530 packages)
    node_modules/@deepseek-ai/dsh/lib/bin.js   runtime entry
  node/                portable Node.js win-x64 (89MB, node.exe)
  runtime.json         version manifest
```

Measured on 2026-08-14 (Windows 11, `registry.npmmirror.com`, `@deepseek-ai/dsh@0.1.0-rc.6`): the closure is **317MB**, portable Node **89MB** (only `node.exe` plus its LICENSE — the npm/corepack wrappers are omitted, see `stage-runtime.mjs`), so the staged runtime is **406MB**. The unpacked app is **724MB** (Electron 37 itself is ~230MB); the download artifacts compress to **177MB** (NSIS) / **243MB** (portable ZIP).

## Staging the runtime — `scripts/desktop/stage-runtime.mjs`

```bash
node scripts/desktop/stage-runtime.mjs              # resolves the latest dsh, downloads portable Node
node scripts/desktop/stage-runtime.mjs --version 0.1.0-rc.6
node scripts/desktop/stage-runtime.mjs --skip-node  # reuse the system node for iteration
```

What it does, in order:

1. Resolves the dsh version (`--version` or the registry `latest`).
2. Installs the closure: `npm install --omit=dev --prefix resources/runtime/dsh @deepseek-ai/dsh@<version>`. The `--prefix` layout is exactly the dependency set `npx @deepseek-ai/dsh web` runs.
3. Proves the closure landed (asserts `node_modules/@deepseek-ai/dsh/lib/bin.js` exists) — a silent `cmd /c` npm failure could otherwise exit 0.
4. Downloads the portable Node win-x64 zip (official nodejs.org first, npmmirror mirror on failure) and extracts it with PowerShell `Expand-Archive` (Git Bash's GNU tar cannot read zip).
5. Writes `runtime.json` (`{ dsh, node, nodePath, createdAt }`).

## Verifying the staged runtime — `scripts/desktop/verify-runtime.mjs`

```bash
node scripts/desktop/verify-runtime.mjs             # fresh DSH_HOME, portable node, 180s timeout
node scripts/desktop/verify-runtime.mjs --home <dir>            # reuse a healed home for fast iteration
node scripts/desktop/verify-runtime.mjs --runtime-dir <dir>     # point at a manual stage
```

The script asserts exactly the contract the Electron shell's supervisor relies on:

1. **Readiness**: spawn `node lib/bin.js --profile web --port 0` under an isolated `$DSH_HOME`, expect the `dsh web: http://127.0.0.1:<port>` line within the timeout.
2. **SPA serving**: `GET /` returns 200 `text/html` with the `__DSH_BOOT__` boot manifest injected.
3. **API ownership**: `GET /api` is answered by the bridge (never the SPA fallback — that would be a 200 HTML and a hard failure).
4. **Shutdown**: SIGTERM must stop the child within 10s. On POSIX the graceful handler exits 0; on Windows the child is terminated by signal (exit code null, signal SIGTERM) — see Gotchas.

## Verified results

A full run on 2026-08-14 proves the staged artifact works end to end:

```text
verify-runtime: readiness URL http://127.0.0.1:9310
verify-runtime: GET / 200 text/html, boot manifest injected
verify-runtime: GET /api owned by the bridge (status 404)
verify-runtime: stopped on SIGTERM (code null, signal SIGTERM)
verify-runtime: PASSED
```

Also confirmed manually on the same machine:

- First boot into a fresh `$DSH_HOME` performs profile init (`profiles/web/{package.json,cordis.patch.yml,cordis.yml,pnpm-workspace.yaml}`) and junction-heals the full closure into `profiles/node_modules` automatically.
- The web profile binds loopback on an OS-assigned port; `--port 0` removes port conflicts structurally.
- `$DSH_HOME` isolation works: every profile and storage path lands under the single root the launcher sets.

## Building the Electron shell (Phase 2)

Add `apps/desktop/` as a pure new directory; no existing package changes. The main process is the supervisor:

```text
apps/desktop/
  package.json          # deps: electron, electron-builder, electron-updater
  src/main.ts           # app lifecycle, single-instance lock, window, tray (v1.1), DevTools
  src/runtime.ts        # spawn, URL-line parse, restart backoff, log rotation
  src/preload.ts        # minimal contextBridge: app version, open-logs-folder
  assets/icon.ico
  electron-builder.yml  # extraResources: resources/runtime/**
```

`src/runtime.ts` responsibilities, mapped to the verified contract:

1. `spawn(nodePath, [binPath, '--profile', 'web', '--port', '0'])` with `env.DSH_HOME = <userData>/dsh` and `cwd` = the persisted workspace (falling back to Documents).
2. Pipe child stdout/stderr to `<userData>/logs/runtime.log` (truncate on launch, keep the last few MB).
3. Parse the `dsh web: http://127.0.0.1:<port>` line for readiness; on it, `BrowserWindow.loadURL(url)`.
4. On child exit that was not requested: show a dialog (exit code + log tail) with restart / open-logs-folder / quit; auto-restart up to three times with backoff.
5. On quit: kill the child (SIGTERM is best-effort on Windows — hard-stop after a grace period), then `app.quit()`.

`electron-builder.yml` must ship the runtime via `extraResources` (real files on disk): an external Node child cannot read `app.asar`. The shell's own JS may live in the asar.

Dev mode flag `--runtime-source=repo` spawns `node apps/cli/lib/bin.js` from the monorepo (after `pnpm run build:lib:host`) so desktop development iterates against the checkout without staging.

The shell is implemented in `apps/desktop/src/` (`main.ts` wires Electron; `runtime.ts` is the pure-Node supervisor; `paths.ts` resolves the two runtime paths). Smoke-verified on 2026-08-14: `npm run smoke` launches Electron, spawns the runtime, parses the readiness URL, loads the window, and writes a result file (`DSH_DESKTOP_SMOKE_OK http://127.0.0.1:<port>`). Both runtime sources pass — the staged closure and `DSH_DESKTOP_RUNTIME_SOURCE=repo`.

## Packaging (Phase 3, implemented)

- `electron-builder` emits NSIS (primary) + portable ZIP (secondary) from one config; `files` covers `apps/desktop` output and `extraResources` carries `../../resources/runtime/**`.
- `resources/runtime/` and `apps/desktop/{out,dist}/` stay out of git (`.gitignore`); CI regenerates the runtime per build by running `stage-runtime.mjs` then `verify-runtime.mjs` before packaging.
- Sign (Azure Trusted Signing is free for open source) to clear SmartScreen; until signed, document the "unknown publisher" prompt.

Measured artifacts (2026-08-14, electron-builder + NSIS, `electron` v37.10.3):

```text
DSH Desktop-0.1.0-x64.exe            177MB   NSIS installer (LZMA-solid)
DSH Desktop-0.1.0-x64.exe.blockmap    182KB  differential-update manifest
DSH Desktop-0.1.0-x64.zip            243MB   portable ZIP (deflate of win-unpacked)
dist/win-unpacked/                   724MB   unpacked app (Electron ~230MB + runtime 405MB)
```

End-to-end proof: silent-install the NSIS artifact (`/S /D=<dir>`), then run the installed `DSH Desktop.exe --smoke` — it resolves its bundled `resources/runtime` via `process.resourcesPath` (see `resolvePackagedRuntimePaths`), spawns the runtime, and reports `DSH_DESKTOP_SMOKE_OK`. The packaged runtime path is separate from the dev path because `import.meta.url` points inside `app.asar` when packaged.

## Testing checklist (Phase 4)

On a real Windows 11 with no Node/pnpm installed:

1. First boot: profile init + junction healing succeed; the WebView opens after the readiness line.
2. PowerShell 5.1 fallback: the agent runs a `tool-pwsh` command.
3. Workspace picker selects a working directory and it becomes the child's `cwd`.
4. Second launch focuses the existing window (single-instance lock).
5. Kill the child: the restart dialog appears with the log tail; restart succeeds.
6. Uninstall removes `userData`; logs open and stay size-bounded.
7. If any npm devDependency turns out to be runtime-required, move it into `dependencies` and re-stage.

## Gotchas discovered

- **Windows cannot spawn `npm` directly.** `npm` is `npm.cmd`; `spawnSync('npm', ...)` without a shell fails. Wrap in `cmd /d /s /c npm ...`, quoting only arguments containing whitespace.
- **`cmd /c` can swallow npm's exit code.** A failed `npm install` may still return 0 through `cmd /c`; always assert the staged entry file exists afterwards.
- **Windows SIGTERM is not graceful.** `child.kill('SIGTERM')` terminates a spawned node child by signal (exit null); the profile-boot `process.on('SIGTERM')` handler does not run there. The shell must not assume graceful teardown on Windows.
- **Promise-resolve omission hangs forever.** A readiness promise resolved only on child `exit` never settles for a server process that stays alive; resolve as soon as the readiness line is parsed.
- **Git Bash `tar` is GNU and cannot read zip.** Extract archives with PowerShell `Expand-Archive` on win32.
- **First-boot junction healing is slow** (up to ~1 minute for the full closure into a fresh `$DSH_HOME`); later launches boot in ~1-2s. The shell should show an early "starting…" state rather than a blank window.
- **Use the npmmirror registry in China** (`registry.npmmirror.com`); the default npm registry may be slow or filtered. Portable Node download falls back from nodejs.org to the mirror automatically.
- **npm reads the root `package.json` `workspaces`, not `pnpm-workspace.yaml`.** Excluding `apps/desktop` from pnpm alone is not enough — add `!apps/desktop` to the root `package.json` workspaces too, or `npm install` inside the app resolves the whole workspace and chokes on the `workspace:` protocol.
- **Electron's binary downloads from GitHub.** In China set `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` before `npm install`, or the postinstall TLS fails.
- **The repo root from `apps/desktop/out/paths.js` is three levels up** (`out` → `desktop` → `apps` → repo), not two.
