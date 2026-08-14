# Desktop Distribution Design

English | [中文](DESIGN.zh.md)

> **Status: design plus early implementation.** This document is the design record for a desktop shell around the existing Harness runtime. Phases 0-3 — the runtime staging scripts (`scripts/desktop/`), the verification harness, the Electron shell (`apps/desktop/`), and electron-builder packaging (NSIS installer + portable ZIP) — are implemented and validated on Windows 11; clean-machine testing and release (Phase 4+) remain roadmap. See [development.md](development.md) for the implementation guide.

## Goals

The upstream Harness runs in the browser: a developer starts `dsh web`, and a React SPA is served from `http://127.0.0.1:3080`. This proposal targets a **normal user who has no Node.js, no pnpm, and no terminal comfort**, and who should get to the same chat UI by double-clicking an executable:

```text
download / install
  ↓
unzip / install
  ↓
double-click the EXE
  ↓
Runtime starts + WebView opens
  ↓
use the UI directly
```

The guiding constraint is **maximum reuse**: do not rewrite the Harness. Layer a thin desktop shell on top of the existing boot chain, and keep the HTTP transport the browser UI already speaks.

Decisions recorded with the user:

- **Runtime distribution**: bundle a portable Node.js alongside the application (no system Node dependency).
- **Shell**: Electron.
- **UI hosting**: keep the local HTTP server and point an in-app WebView at `http://127.0.0.1:<port>` (the existing client transport is reused unchanged).
- **Plugins**: ship the built-in bundle set only; expose enable/disable in the UI rather than the `dsh plugin` / pnpm workflow.

## How the runtime boots today

The relevant upstream chain, so the shell knows exactly which seams it reuses:

1. `dsh --profile web` dispatches into `runProfile` ([`apps/cli/src/bin.ts`](../../apps/cli/src/bin.ts), [`apps/cli/src/profile-boot.ts`](../../apps/cli/src/profile-boot.ts)).
2. [`loadLayeredEnv`](../../packages/boot/app-boot/src/index.ts) snapshots the inherited environment plus `cwd/.env` and `$DSH_HOME/.env`.
3. [`loadProfile`](../../packages/boot/app-boot/src/profile.ts) resolves `$DSH_HOME` ([`resolveDshHome`](../../packages/util/home-paths/src/index.ts), default `~/.dsh`), auto-initializes `$DSH_HOME/profiles/web` on first run, and maintains a flat module fallback `$DSH_HOME/profiles/node_modules` by symlinking (Windows: junction) the installation's whole dependency closure (`healProfilesModuleFallback`).
4. `boot()` mounts a Cordis plugin tree composed as patch layers: `dsh-base` → `dsh-web-app` → the profile's `cordis.patch.yml` → the home-level patch → `--patch` overlays → the telemetry switch.
5. The web rows bind a `node:http` server on `127.0.0.1:3080` ([`dsh-host-webserver`](../../packages/host/webserver/src/index.ts); `--port 0` asks the OS for a free port), serve the built SPA dist through the frontend-static fallback seat ([`dsh-host-frontend-static`](../../packages/host/frontend-static/src/index.ts)), mount the `/api` bridge and WebSocket downlinks ([`dsh-client-connection`](../../packages/client/connection/src/index.ts)), and print a readiness URL line `dsh web: http://127.0.0.1:<port>` ([`dsh-web-app`](../../packages/bundle/web-app/src/index.ts)).

Facts that make the desktop shell cheap:

- The runtime is pure Node ESM (engines `^22.19 || >=24`, `node:sqlite`, `process.loadEnvFile`); there are no native addons on Windows (the Windows ACL sandbox is FFI/JS, landlock is Linux-only Rust).
- The published npm package `@deepseek-ai/dsh` is self-contained: its dependency closure includes `@deepseek-ai/dsh-web-app` → `@deepseek-ai/dsh-web-frontend`, which ships the built `dist/`. `npm install @deepseek-ai/dsh` yields the exact closure `npx @deepseek-ai/dsh web` runs.
- Windows shell execution falls back to the built-in Windows PowerShell 5.1 (`powershell.exe`) when `pwsh` 7 is absent ([`dsh-pwsh-local`](../../packages/shell/pwsh-local/src/index.ts)); the bash tool is disabled on win32 by the base bundle. A clean Windows 11 has what the runtime needs.
- The profile system heals itself on first boot (init + module fallback), so a desktop app only needs Node + the staged closure + a `$DSH_HOME`.

## Target architecture

```text
+------------------------------------------------------------------+
| Electron Shell (main process = the launcher, ~2-3k new LOC)      |
| single-instance lock · spawn/restart Runtime · URL-line parse    |
| log rotation · error dialog · DevTools · tray/updater (v1.1)     |
+------------------------------------------------------------------+
| BrowserWindow WebView --> http://127.0.0.1:<OS-assigned port>    |
|          ^ points at the Runtime's printed readiness URL         |
+------------------------------------------------------------------+
          | spawns (child process; cwd = workspace,
          v  DSH_HOME = <userData>/dsh)
+------------------------------------------------------------------+
| dsh Runtime child process (zero Harness changes)                 |
|   staged npm closure: node_modules/@deepseek-ai/dsh              |
|   --profile web --port 0  ->  HTTP server + /api + WebSocket     |
+------------------------------------------------------------------+
```

The shell is the only new code. The Runtime child is the exact process `npx @deepseek-ai/dsh web` starts today, with two launcher-owned environment facts: the working directory and `$DSH_HOME`.

## Why a child process, not an in-process boot

Electron's main process is itself Node, so the tree could be booted in-process via `runProfile` from `@deepseek-ai/dsh-app-boot`, which would drop the bundled Node entirely. Rejected for two reasons:

- **Engine mismatch risk.** Electron lags upstream Node; the runtime requires `^22.19 || >=24`. The embedded Node version is a moving target the shell cannot pin.
- **`process.execPath` coupling.** Runtime plugins spawn `node` subprocesses and workers via `process.execPath`. In Electron that resolves to the Electron binary, which is not a drop-in `node` — a classic embedding trap. A child process keeps the Runtime on the exact Node it is tested against, isolates crashes, and keeps the shell's failure model simple.

## Approach comparison

| Option | Shell size | Total size (shell + Node + closure) | Dev cost | Windows | Node/pnpm | Reuse | Maintenance |
|---|---|---|---|---|---|---|---|
| Electron (chosen) | ~230MB | 406MB runtime; 177-243MB artifact | lowest | excellent | bundled | 100% | mature ecosystem |
| Tauri | ~5MB | ~equal to Electron (Node is unavoidable) | high (Rust) | needs WebView2 | bundled | 100% | Rust side on contributors |
| Thin EXE + system browser | ~2MB | smallest | low | good | bundled | 100% | feature ceiling (no tray/single-instance) |
| WebView2 wrapper | ~10MB | ~small | medium | Windows-only | bundled | 100% | dead end for cross-platform |

Tauri's selling point is a small shell; it cannot remove the Node runtime or the dsh closure, so it only saves the ~230MB shell at the cost of a Rust toolchain and reimplemented tray/dialogs/updater — not worth it. The thin launcher is kept as a Phase 1 validation vehicle. The WebView2 wrapper is Windows-only and rejected for an open-source, cross-platform product.

## Final architecture

### Runtime distribution

The runtime ships as **bundled portable Node + an npm production closure**, never as a copy of the monorepo:

- **Closure**: a build step runs `npm install --omit=dev --prefix <stage> @deepseek-ai/dsh@<version>`, producing `<stage>/node_modules/@deepseek-ai/dsh/{lib/bin.js, config/, ...}` plus the full dependency closure, including `@deepseek-ai/dsh-web-frontend` and its built `dist/`. This is byte-for-byte the closure `npx @deepseek-ai/dsh web` uses, so a headless boot test at build time proves the shipped artifact works.
- **Portable Node**: download the official Node 24 win-x64 zip (~31MB compressed / ~90MB extracted) and copy `node.exe` (plus its LICENSE) into `resources/runtime/node/`. The npm/corepack wrappers are omitted — the closure carries every runtime dependency. Node is MIT; its notice is added to `THIRD_PARTY_NOTICES.md`.
- **Outside the asar**: Electron's `asar` is a binary blob to an external Node child, so the runtime directory must ship via `electron-builder` `extraResources` (real files on disk), not inside `app.asar`. Only the shell's own JS lives in the asar.
- **Version manifest**: `resources/runtime/runtime.json` records the dsh and Node versions for startup validation and future update prompts.

### Web UI startup

1. The shell spawns `node.exe <stage>/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --port 0`.
2. `--port 0` makes the OS assign a free port; `dsh-web-app` prints the actual port as a readiness URL line `dsh web: http://127.0.0.1:<port>` (the line is explicitly documented upstream as a supervisor readiness signal).
3. The shell parses that line from the child's stdout, then opens `BrowserWindow.loadURL(...)`.

The client transport (fetch + WebSocket over `/api`) is reused unchanged; nothing in `packages/client/**` is touched.

### Plugin loading

- All plugins come from the staged closure. On first boot the profile system auto-initializes `$DSH_HOME/profiles/web` and heals `$DSH_HOME/profiles/node_modules` with junctions to the closure — self-healing is upstream behavior, so the shell does nothing.
- Enable/disable surfaces reuse the existing settings UI (`ui-settings-plugin-inventory`, `ui-settings-plugins`). A future curated toggle panel is a thin client plugin, still not a Harness core change.
- Power users can still run `dsh plugin add <pkg>` against the same `$DSH_HOME`; out-of-tree plugins then appear in the desktop app too.

### `.env`, config, and data

- `loadLayeredEnv` reads `cwd/.env` and `$DSH_HOME/.env`; the shell controls both `cwd` and `$DSH_HOME` at spawn time, so the env layers land where the app wants.
- `DSH_HOME` defaults to `<userData>/dsh` (isolated under the OS app-data dir, cleanly removed on uninstall). A settings toggle points it back at the conventional `~/.dsh` for dsh CLI veterans. All state — profiles, `storages/` (API-key/credentials/settings), plugin config — lives under this root, so isolation is one environment variable.
- The workspace the agent operates on (its `cwd`) defaults to the last-used workspace persisted by the shell, falling back to the user Documents directory; the in-app workspace picker remains available.

### Port conflicts

`--port 0` lets the OS assign a free port on every launch, so conflicts are structurally impossible — no probing, no retry, no lock file. The actual port is read back from the readiness URL line.

### Logging and error handling

- The child's stdout/stderr are piped to `<userData>/logs/runtime.log` with size-based rotation (truncate on launch, keep the last few MB).
- **Shutdown**: POSIX delivers a catchable SIGTERM and the profile-boot handler disposes the tree and exits 0. Windows cannot deliver a catchable SIGTERM to a spawned node child — `child.kill('SIGTERM')` terminates it by signal (verified: exit code null, signal SIGTERM), so the shell must treat any non-requested child stop as a crash, not assume graceful teardown.
- **Unexpected exit**: a dialog shows the exit code and the tail of the log with three actions — restart, open the logs folder, quit. Auto-restart is attempted up to three times with backoff.
- **Boot timeout**: no readiness URL line within 60s is reported as a hung boot.
- **Single instance**: `app.requestSingleInstanceLock()` focuses the existing window on a second launch and prevents two runtimes racing on the same profile root config.
- **DevTools**: `Ctrl+Shift+I` opens `webContents.openDevTools()`.

### Double-click UX

On a clean Windows 11 with nothing installed, the flow is: install or unzip, double-click, first-boot profile initialization plus module-fallback healing run automatically (the one-time junction heal of the full closure takes up to a minute; later launches boot in ~1-2s), the WebView opens, and the only user input is a model API key in the settings UI — a product step, not a technical gate.

## Distribution

| Form | Ordinary-user friendliness | Start speed | Clean uninstall | Auto-update | Note |
|---|---|---|---|---|---|
| NSIS installer (.exe wizard) | best (Start menu, icon) | same as portable | best (uninstaller) | differential via electron-updater | primary |
| Portable ZIP (unzip and run) | good (needs a manual shortcut) | same | best (delete the folder) | manual replace | secondary |
| Single-file green EXE | good | worst (extracts to temp each run) | leaves temp cache | poor | rejected |

**Recommendation: ship both the NSIS installer (primary) and a portable ZIP (secondary) from one `electron-builder` config; skip the single-file EXE.** Signing (e.g. Azure Trusted Signing, free for open source) removes the SmartScreen "unknown publisher" warning; until signed, document it.

## Implementation roadmap

Estimated 1-1.5 person-weeks. Each phase ends with something runnable, so closure-integrity and Electron-compatibility unknowns surface early, never at the end.

### Phase 0 — measure and prove the closure (0.5 day)

```bash
npm install --omit=dev --prefix /tmp/dsh-stage @deepseek-ai/dsh@<version>
du -sh /tmp/dsh-stage
node /tmp/dsh-stage/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --port 0 &
# parse the readiness URL line, curl /api, SIGTERM
```

Exit gate: closure size recorded; `dsh-web-frontend/dist` resolves via `createRequire`; `/api` answers 200; the URL line prints.

### Phase 1 — Runtime staging scripts (1-2 days)

- `scripts/desktop/stage-runtime.mjs`: download portable Node 24 win-x64, extract to `resources/runtime/node`; npm-stage the closure to `resources/runtime/dsh`; write `runtime.json`.
- `scripts/desktop/verify-runtime.mjs`: spawn the staged runtime, assert the URL line, curl, kill; reused by CI.
- A ~20-line thin-launcher validation (spawn + print URL + open the system browser) proves the end-to-end path the same day.
- Decide the `DSH_HOME` default and the persisted-workspace contract here.

### Phase 2 — Electron shell (2-4 days)

New directory `apps/desktop/` (a pure addition; no existing package changes):

```text
apps/desktop/
  package.json          # deps: electron, electron-builder, electron-updater
  src/main.ts           # app lifecycle, single-instance lock, window, tray (v1.1), DevTools
  src/runtime.ts        # spawn, URL-line parse, restart backoff, log rotation
  src/preload.ts        # minimal contextBridge: app version, open-logs-folder
  assets/icon.ico
  electron-builder.yml  # extraResources: resources/runtime/**
```

Dev mode flag `--runtime-source=repo` spawns `node apps/cli/lib/bin.js` from the monorepo so desktop development iterates against the checkout without staging.

### Phase 3 — packaging (1 day)

`electron-builder` emits NSIS + portable ZIP; `extraResources` carries `resources/runtime/**`; icon; unsigned CI output.

### Phase 4 — clean-machine testing (1-2 days)

On a real Windows 11 with no Node/pnpm: first-boot profile init and junction healing; the PowerShell 5.1 fallback runs a command; workspace picker; two instances open one window; kill the child to exercise the restart dialog; uninstall removes userData; log folder opens and stays size-bounded. If any npm devDependency turns out to be required at runtime, move it into `dependencies` or patch it.

### Phase 5 — open-source release (1 day plus ongoing)

Independent branding (avoid the DeepSeek trademark in the product name), `THIRD_PARTY_NOTICES.md` entries for Node/Electron/electron-builder, a GitHub Actions `windows-latest` job that stages the runtime, runs `electron-builder`, and uploads to Releases on a `vX.Y.Z-desktop` tag, plus `docs/desktop/` guides and a consumer README. v1.1 items: tray, launch-at-startup, auto-update, a curated plugin-toggle panel.

## Risk register

| Risk | Severity | Mitigation |
|---|---|---|
| npm closure misses a runtime-required devDependency (e.g. `dsh-agent`) | medium | Phase 0 headless boot must pass; move missing packages into `dependencies` or patch |
| asar hides the runtime from the external Node child | high, but controllable | `extraResources` keeps the runtime on real files outside the asar |
| Unsigned Windows build triggers SmartScreen | medium | Azure Trusted Signing (free for OSS); document it until signed |
| `pwsh` 5.1 vs 7 behavior differences | low | the tool already resolves the fallback; covered by the test matrix |
| Electron's embedded Node lags the runtime's engine | low | only the shell runs on Electron's Node; the Runtime pins bundled Node |
| Large closure (317MB, measured) | medium | prune bundle layers later if needed |

## Out of scope for v1

- macOS/Linux builds (the design is cross-platform by construction; package per-OS portable Node and `electron-builder` targets later).
- In-process runtime boot via `@deepseek-ai/dsh-app-boot` (revisit only after `process.execPath` coupling in the Runtime is understood).
- A plugin marketplace or an out-of-tree plugin installer UI; `dsh plugin` remains available to power users through the shared `$DSH_HOME`.
- A native tray menu, launch-at-startup, and auto-update mechanics (scheduled for v1.1; the seams are already in the shell layout).
