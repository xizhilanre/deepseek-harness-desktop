# 桌面端开发指南

[English](development.md) | 中文

本页是 [DESIGN.md](DESIGN.md) 所设计桌面壳的实现指南，记录已验证的 runtime staging 工作流、实测数据，以及 Electron 壳、打包与测试的具体步骤。**状态：进行中 —— 阶段 0-3 已实现并在 Windows 11 上验证：staging + 验证脚本、Electron 壳（`apps/desktop/`）、electron-builder 打包（NSIS 安装包 + 便携 ZIP，均已端到端 smoke 验证）。阶段 4（干净机器测试）与阶段 5（发布）仍在。**

## 前置条件

- Windows 11 x64（以 Windows 优先；为每个 OS staging 便携 Node 后，同一套脚本可驱动 POSIX）。
- Node.js 24 用于运行脚本与启动 runtime（打包后的应用自带 Node；runtime 的 engine 是 `^22.19 || >=24`）。
- PATH 上有 npm、curl 与 PowerShell `Expand-Archive`（npm 随 Node 一起；curl 与 PowerShell 在 Windows 10+ 自带）。
- 开发时用 Git Bash 方便，但脚本避免依赖特定 shell 行为，除 win32 上以 `cmd /c` 调用 npm 之外。

## Staged runtime 目录布局

脚本在 `resources/runtime/` 下物化一个自包含 runtime（已 gitignore —— 它是构建产物，永不入库）：

```text
resources/runtime/
  dsh/                 @deepseek-ai/dsh production closure (317MB, 530 packages)
    node_modules/@deepseek-ai/dsh/lib/bin.js   runtime entry
  node/                portable Node.js win-x64 (89MB, node.exe)
  runtime.json         version manifest
```

2026-08-14 实测（Windows 11，`registry.npmmirror.com`，`@deepseek-ai/dsh@0.1.0-rc.6`）：闭包 **317MB**，便携 Node **89MB**（只保留 `node.exe` 及其 LICENSE —— 省略了 npm/corepack 包装脚本，见 `stage-runtime.mjs`），因此 staged runtime 共 **406MB**。解包后的应用为 **724MB**（Electron 37 本体约 ~230MB）；下载产物压缩后为 **177MB**（NSIS）/ **243MB**（便携 ZIP）。

## Staging runtime —— `scripts/desktop/stage-runtime.mjs`

```bash
node scripts/desktop/stage-runtime.mjs              # resolves the latest dsh, downloads portable Node
node scripts/desktop/stage-runtime.mjs --version 0.1.0-rc.6
node scripts/desktop/stage-runtime.mjs --skip-node  # reuse the system node for iteration
```

它按顺序做的事：

1. 解析 dsh 版本（`--version` 或 registry 的 `latest`）。
2. 安装闭包：`npm install --omit=dev --prefix resources/runtime/dsh @deepseek-ai/dsh@<version>`。`--prefix` 布局与 `npx @deepseek-ai/dsh web` 运行的依赖集完全一致。
3. 证明闭包已落盘（断言 `node_modules/@deepseek-ai/dsh/lib/bin.js` 存在）—— 否则 `cmd /c` 的静默 npm 失败可能仍以 0 退出。
4. 下载便携 Node win-x64 zip（先官方 nodejs.org，失败回退 npmmirror 镜像），用 PowerShell `Expand-Archive` 解压（Git Bash 的 GNU tar 读不了 zip）。
5. 写 `runtime.json`（`{ dsh, node, nodePath, createdAt }`）。

## 验证 staged runtime —— `scripts/desktop/verify-runtime.mjs`

```bash
node scripts/desktop/verify-runtime.mjs             # fresh DSH_HOME, portable node, 180s timeout
node scripts/desktop/verify-runtime.mjs --home <dir>            # reuse a healed home for fast iteration
node scripts/desktop/verify-runtime.mjs --runtime-dir <dir>     # point at a manual stage
```

该脚本断言的正是 Electron 壳 supervisor 依赖的契约：

1. **就绪**：在隔离的 `$DSH_HOME` 下 spawn `node lib/bin.js --profile web --port 0`，在超时前收到 `dsh web: http://127.0.0.1:<port>` 行。
2. **SPA 服务**：`GET /` 返回 200 `text/html` 且注入了 `__DSH_BOOT__` boot manifest。
3. **API 归属**：`GET /api` 由 bridge 应答（绝不允许 SPA fallback 兜底 —— 那会是 200 HTML，直接判失败）。
4. **关闭**：SIGTERM 必须在 10 秒内停下子进程。POSIX 上优雅处理器以 0 退出；Windows 上子进程以信号终止（退出码 null、信号 SIGTERM）——见 Gotchas。

## 已验证结果

2026-08-14 的完整跑测证明 staged 产物端到端可用：

```text
verify-runtime: readiness URL http://127.0.0.1:9310
verify-runtime: GET / 200 text/html, boot manifest injected
verify-runtime: GET /api owned by the bridge (status 404)
verify-runtime: stopped on SIGTERM (code null, signal SIGTERM)
verify-runtime: PASSED
```

同一台机器上还手工确认了：

- 首次启动进入全新 `$DSH_HOME` 时自动完成 profile 初始化（`profiles/web/{package.json,cordis.patch.yml,cordis.yml,pnpm-workspace.yaml}`），并把完整闭包 junction 自愈到 `profiles/node_modules`。
- web profile 在 OS 分配的端口上绑定回环地址；`--port 0` 从结构上消除端口冲突。
- `$DSH_HOME` 隔离生效：所有 profile 与 storage 路径都落在 launcher 设置的那个单一根之下。

## 构建 Electron 壳（阶段 2）

新增 `apps/desktop/` 目录（纯新增；不改任何现有包）。主进程即 supervisor：

```text
apps/desktop/
  package.json          # deps: electron, electron-builder, electron-updater
  src/main.ts           # app lifecycle, single-instance lock, window, tray (v1.1), DevTools
  src/runtime.ts        # spawn, URL-line parse, restart backoff, log rotation
  src/preload.ts        # minimal contextBridge: app version, open-logs-folder
  assets/icon.ico
  electron-builder.yml  # extraResources: resources/runtime/**
```

`src/runtime.ts` 的职责，对应已验证的契约：

1. `spawn(nodePath, [binPath, '--profile', 'web', '--port', '0'])`，`env.DSH_HOME = <userData>/dsh`，`cwd` = 持久化的工作区（回退到 Documents）。
2. 把子进程 stdout/stderr 管道写入 `<userData>/logs/runtime.log`（启动时截断，保留最近几 MB）。
3. 解析 `dsh web: http://127.0.0.1:<port>` 行作为就绪信号；一旦出现即 `BrowserWindow.loadURL(url)`。
4. 子进程非主动退出时：弹窗（退出码 + 日志尾部）提供 重启 / 打开日志目录 / 退出；自动重启最多三次，带退避。
5. 退出时：kill 子进程（Windows 上 SIGTERM 只是尽力而为 —— 宽限期后强制终止），然后 `app.quit()`。

`electron-builder.yml` 必须经 `extraResources` 以真实文件携带 runtime（外部 Node 子进程读不了 `app.asar`）。shell 自己的 JS 可以住在 asar 里。

开发模式标志 `--runtime-source=repo` 直接 spawn monorepo 里的 `node apps/cli/lib/bin.js`（先 `pnpm run build:lib:host`），让桌面开发对着 checkout 迭代，无需 staging。

壳已实现在 `apps/desktop/src/`（`main.ts` 接线 Electron；`runtime.ts` 是纯 Node supervisor；`paths.ts` 解析两个 runtime 路径）。2026-08-14 smoke 验证通过：`npm run smoke` 启动 Electron、spawn runtime、解析就绪 URL、加载窗口、写结果文件（`DSH_DESKTOP_SMOKE_OK http://127.0.0.1:<port>`）。两种 runtime 源都通过 —— staged 闭包与 `DSH_DESKTOP_RUNTIME_SOURCE=repo`。

## 打包（阶段 3，已实现）

- `electron-builder` 用一份配置产出 NSIS（主）+ 便携 ZIP（次）；`files` 覆盖 `apps/desktop` 输出，`extraResources` 携带 `../../resources/runtime/**`。
- `resources/runtime/` 与 `apps/desktop/{out,dist}/` 不入 git（`.gitignore`）；CI 每次构建先跑 `stage-runtime.mjs` 再跑 `verify-runtime.mjs`，然后打包。
- 签名（Azure Trusted Signing 对开源免费）可消除 SmartScreen；签名前先在文档里说明「未知发布者」提示。

实测产物（2026-08-14，electron-builder + NSIS，`electron` v37.10.3）：

```text
DSH Desktop-0.1.0-x64.exe            177MB   NSIS installer (LZMA-solid)
DSH Desktop-0.1.0-x64.exe.blockmap    182KB  differential-update manifest
DSH Desktop-0.1.0-x64.zip            243MB   portable ZIP (deflate of win-unpacked)
dist/win-unpacked/                   724MB   unpacked app (Electron ~230MB + runtime 405MB)
```

端到端证明：静默安装 NSIS 产物（`/S /D=<dir>`），再运行已安装的 `DSH Desktop.exe --smoke` —— 它经 `process.resourcesPath`（见 `resolvePackagedRuntimePaths`）解析自带的 `resources/runtime`、spawn runtime，并报告 `DSH_DESKTOP_SMOKE_OK`。打包后的 runtime 路径与开发路径不同，因为打包后 `import.meta.url` 指向 `app.asar` 内部。

## 测试清单（阶段 4）

在没有安装 Node/pnpm 的真实 Windows 11 上：

1. 首次启动：profile 初始化 + junction 自愈成功；就绪行出现后 WebView 弹出。
2. PowerShell 5.1 回退：agent 能执行 `tool-pwsh` 命令。
3. workspace 选择器选定工作目录，且它成为子进程的 `cwd`。
4. 二次启动聚焦已有窗口（单实例锁）。
5. kill 子进程：出现带日志尾部的重启弹窗；重启成功。
6. 卸载移除 `userData`；日志可打开且体积受限。
7. 若发现某个 npm devDependency 在运行时必需，把它移进 `dependencies` 并重新 staging。

## 踩坑记录

- **Windows 无法直接 spawn `npm`。** `npm` 是 `npm.cmd`；不带 shell 的 `spawnSync('npm', ...)` 会失败。用 `cmd /d /s /c npm ...` 包装，且只给含空格的参数加引号。
- **`cmd /c` 可能吞掉 npm 的退出码。** 失败的 `npm install` 经 `cmd /c` 仍可能返回 0；之后必须断言 staged 入口文件存在。
- **Windows 的 SIGTERM 不优雅。** `child.kill('SIGTERM')` 以信号终止派生的 node 子进程（退出码 null）；那里的 profile-boot `process.on('SIGTERM')` 处理器不会执行。shell 不能假定 Windows 上能优雅回收。
- **漏掉 Promise resolve 会永久挂起。** 只在子进程 `exit` 时 resolve 的就绪 promise，对一直存活的 server 进程永不落定；应在就绪行一解析到就 resolve。
- **Git Bash 的 `tar` 是 GNU 版本，读不了 zip。** win32 上改用 PowerShell `Expand-Archive` 解压。
- **首次 boot 的 junction 自愈很慢**（对全新 `$DSH_HOME` 完整闭包最长约一分钟）；后续启动约 1-2 秒。shell 应显示早期「正在启动…」状态，而不是空白窗口。
- **在中国大陆用 npmmirror registry**（`registry.npmmirror.com`）；默认 npm registry 可能慢或被墙。便携 Node 下载会自动从 nodejs.org 回退到镜像。
- **npm 读的是根 `package.json` 的 `workspaces`，不是 `pnpm-workspace.yaml`。** 只把 `apps/desktop` 从 pnpm 排除不够 —— 还要在根 `package.json` 的 workspaces 里加 `!apps/desktop`，否则应用内的 `npm install` 会解析整个 workspace 并在 `workspace:` 协议上报错。
- **Electron 的二进制从 GitHub 下载。** 在中国大陆需在 `npm install` 前设置 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`，否则 postinstall 的 TLS 会失败。
- **`apps/desktop/out/paths.js` 到仓库根是往上三级**（`out` → `desktop` → `apps` → repo），不是两级。
