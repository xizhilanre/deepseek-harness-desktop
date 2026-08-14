# 桌面分发设计

[English](DESIGN.md) | 中文

> **状态：设计 + 早期实现。** 本文是围绕现有 Harness runtime 的桌面壳设计记录。阶段 0-3 —— runtime staging 脚本（`scripts/desktop/`）、验证工具、Electron 壳（`apps/desktop/`）、electron-builder 打包（NSIS 安装包 + 便携 ZIP）—— 已实现并在 Windows 11 上验证；干净机器测试与发布（阶段 4 起）仍在路线图上。实现指南见 [development.md](development.md)。

## 目标

上游 Harness 运行在浏览器里：开发者执行 `dsh web`，React SPA 从 `http://127.0.0.1:3080` 被提供服务。本提案面向**没有 Node.js、没有 pnpm、也不熟悉终端的普通用户**，让他们通过双击可执行文件进入同一个聊天界面：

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

核心约束是**最大化复用**：不重写 Harness。在现有启动链之上叠加一层薄桌面壳，并沿用浏览器 UI 已经在用的 HTTP transport。

已与用户确认的决策：

- **Runtime 分发**：随程序捆绑便携 Node.js（不依赖系统 Node）。
- **桌面壳**：Electron。
- **UI 承载**：保留本地 HTTP server，让应用内 WebView 指向 `http://127.0.0.1:<port>`（现有客户端 transport 原样复用）。
- **插件**：只内置组合包全集；在 UI 中提供启停开关，而不走 `dsh plugin` / pnpm 工作流。

## 运行时当前的启动方式

与桌面壳相关的上游启动链，让壳明确知道复用了哪些 seam：

1. `dsh --profile web` 分发到 `runProfile`（[`apps/cli/src/bin.ts`](../../apps/cli/src/bin.ts)、[`apps/cli/src/profile-boot.ts`](../../apps/cli/src/profile-boot.ts)）。
2. [`loadLayeredEnv`](../../packages/boot/app-boot/src/index.ts) 快照继承的环境，再加上 `cwd/.env` 与 `$DSH_HOME/.env`。
3. [`loadProfile`](../../packages/boot/app-boot/src/profile.ts) 解析 `$DSH_HOME`（[`resolveDshHome`](../../packages/util/home-paths/src/index.ts)，默认 `~/.dsh`），首次运行自动初始化 `$DSH_HOME/profiles/web`，并把安装的完整依赖闭包 symlink（Windows 上为 junction）到 `$DSH_HOME/profiles/node_modules` 作为扁平模块回退（`healProfilesModuleFallback`）。
4. `boot()` 挂载一棵 Cordis 插件树，按 patch 层组合：`dsh-base` → `dsh-web-app` → profile 的 `cordis.patch.yml` → 家目录层 patch → `--patch` 覆盖层 → telemetry 开关。
5. web 层在 `127.0.0.1:3080` 绑定一个 `node:http` server（[`dsh-host-webserver`](../../packages/host/webserver/src/index.ts)；`--port 0` 让 OS 分配空闲端口），经 frontend-static fallback 座位提供构建好的 SPA dist（[`dsh-host-frontend-static`](../../packages/host/frontend-static/src/index.ts)），挂载 `/api` bridge 与 WebSocket downlink（[`dsh-client-connection`](../../packages/client/connection/src/index.ts)），并打印一条就绪 URL 行 `dsh web: http://127.0.0.1:<port>`（[`dsh-web-app`](../../packages/bundle/web-app/src/index.ts)）。

让桌面壳变便宜的事实：

- runtime 是纯 Node ESM（engines `^22.19 || >=24`，使用 `node:sqlite`、`process.loadEnvFile`）；Windows 上无原生 addon（Windows ACL 沙箱走 FFI/JS，landlock 是仅限 Linux 的 Rust）。
- 已发布的 npm 包 `@deepseek-ai/dsh` 是自包含的：其依赖闭包包含 `@deepseek-ai/dsh-web-app` → `@deepseek-ai/dsh-web-frontend`，后者携带构建好的 `dist/`。`npm install @deepseek-ai/dsh` 得到与 `npx @deepseek-ai/dsh web` 完全一致的闭包。
- Windows 上 shell 执行在 `pwsh` 7 缺席时回退到内置 Windows PowerShell 5.1（`powershell.exe`）（[`dsh-pwsh-local`](../../packages/shell/pwsh-local/src/index.ts)）；base 组合包在 win32 上禁用 bash 工具。干净的 Windows 11 具备 runtime 所需的一切。
- profile 系统在首次启动时自愈（init + 模块回退），因此桌面应用只需要 Node + staging 闭包 + 一个 `$DSH_HOME`。

## 目标架构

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

shell 是唯一的新代码。Runtime 子进程就是今天 `npx @deepseek-ai/dsh web` 启动的那个进程，只是多了两个由 launcher 控制的环境事实：工作目录与 `$DSH_HOME`。

## 为什么用子进程而非进程内 boot

Electron 主进程本身就是 Node，因此本可通过 `@deepseek-ai/dsh-app-boot` 的 `runProfile` 在进程内把整棵树 boot 起来，从而省掉捆绑 Node。否决理由有二：

- **engine 版本错配风险。** Electron 长期滞后上游 Node；runtime 要求 `^22.19 || >=24`。内嵌 Node 版本是壳无法固定的移动目标。
- **`process.execPath` 耦合。** runtime 插件通过 `process.execPath` 派生 `node` 子进程与 worker。在 Electron 里它会解析成 Electron 二进制，而它并不是可替代 `node` 的东西 —— 这是典型的嵌入陷阱。子进程方案让 Runtime 运行在它被测试过的那个 Node 上、隔离崩溃，并让壳的失败模型保持简单。

## 方案对比

| 方案 | 壳体积 | 总体积（壳 + Node + 闭包） | 开发成本 | Windows | Node/pnpm | 复用度 | 后续维护 |
|---|---|---|---|---|---|---|---|
| Electron（已选） | ~230MB | 406MB runtime；177-243MB 产物 | 最低 | 优秀 | 捆绑 | 100% | 生态成熟 |
| Tauri | ~5MB | 与 Electron 相当（Node 不可避免） | 高（Rust） | 依赖 WebView2 | 捆绑 | 100% | Rust 侧要贡献者投入 |
| 薄 EXE + 系统浏览器 | ~2MB | 最小 | 低 | 良好 | 捆绑 | 100% | 功能天花板（无托盘/单实例） |
| WebView2 包装器 | ~10MB | ~小 | 中 | 仅 Windows | 捆绑 | 100% | 跨平台死路 |

Tauri 的卖点是壳小；它无法移除 Node runtime 或 dsh 闭包，因此只能省掉 ~230MB 的壳，却要付出 Rust 工具链与重写托盘/对话框/更新器的代价 —— 不划算。薄 launcher 保留为阶段 1 的验证载体。WebView2 包装器仅限 Windows，对开源跨平台产品直接否决。

## 最终架构

### 运行时分发

runtime 以**捆绑便携 Node + npm 生产闭包**的形式随程序分发，绝不拷贝 monorepo：

- **闭包**：构建步骤执行 `npm install --omit=dev --prefix <stage> @deepseek-ai/dsh@<version>`，得到 `<stage>/node_modules/@deepseek-ai/dsh/{lib/bin.js, config/, ...}` 及完整依赖闭包，含 `@deepseek-ai/dsh-web-frontend` 与构建好的 `dist/`。这与 `npx @deepseek-ai/dsh web` 使用的闭包逐字节一致，因此构建时的 headless boot 测试即可证明发布产物可用。
- **便携 Node**：下载官方 Node 24 win-x64 zip（压缩 ~31MB / 解压 ~90MB），把 `node.exe`（连同其 LICENSE）拷入 `resources/runtime/node/`。npm/corepack 包装脚本被省略 —— 闭包携带全部运行时依赖。Node 是 MIT 许可，其声明加入 `THIRD_PARTY_NOTICES.md`。
- **放在 asar 之外**：Electron 的 `asar` 对外部 Node 子进程是二进制 blob，因此 runtime 目录必须经 `electron-builder` 的 `extraResources` 以真实文件落在磁盘，不能放进 `app.asar`。只有 shell 自己的 JS 住在 asar 里。
- **版本清单**：`resources/runtime/runtime.json` 记录 dsh 与 Node 版本，供启动校验与未来的更新提示。

### Web UI 启动

1. shell spawn `node.exe <stage>/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --port 0`。
2. `--port 0` 让 OS 分配空闲端口；`dsh-web-app` 把实际端口打印成一条就绪 URL 行 `dsh web: http://127.0.0.1:<port>`（上游明确把该行文档化为 supervisor 的就绪信号）。
3. shell 从子进程 stdout 解析该行，然后 `BrowserWindow.loadURL(...)`。

客户端 transport（fetch + WebSocket 走 `/api`）原样复用；`packages/client/**` 一行不改。

### 插件加载

- 所有插件都来自 staging 闭包。首次启动时 profile 系统自动初始化 `$DSH_HOME/profiles/web`，并用 junction 把闭包自愈成 `$DSH_HOME/profiles/node_modules` —— 这是上游行为，shell 无需做任何事。
- 启停界面复用现有 settings UI（`ui-settings-plugin-inventory`、`ui-settings-plugins`）。未来的精选开关面板是薄客户端插件，仍然不改 Harness 内核。
- 高级用户仍可对同一个 `$DSH_HOME` 执行 `dsh plugin add <pkg>`；外部插件随后也会出现在桌面应用里。

### `.env`、配置与数据

- `loadLayeredEnv` 读取 `cwd/.env` 与 `$DSH_HOME/.env`；shell 在 spawn 时控制 `cwd` 与 `$DSH_HOME`，因此 env 层落在应用想要的位置。
- `DSH_HOME` 默认指向 `<userData>/dsh`（隔离在 OS 应用数据目录下，卸载时干净移除）。设置项可把它切回传统的 `~/.dsh`，供 dsh CLI 老用户使用。所有状态 —— profiles、`storages/`（API key/凭据/设置）、插件配置 —— 都住在这个根之下，因此隔离只是一个环境变量的事。
- agent 操作的工作区（即它的 `cwd`）默认取 shell 持久化的"上次使用的工作区"，回退到用户 Documents 目录；应用内已有的 workspace 选择器仍可用。

### 端口冲突

`--port 0` 让 OS 每次启动都分配空闲端口，冲突在结构上不可能发生 —— 无需探测、无需重试、无需锁文件。实际端口从就绪 URL 行读回。

### 日志与错误处理

- 子进程 stdout/stderr 经管道写入 `<userData>/logs/runtime.log`，按体积轮转（启动时截断，保留最近几 MB）。
- **关闭**：POSIX 能送达可捕获的 SIGTERM，profile-boot 处理器释放整棵树并以 0 退出。Windows 无法向派生的 node 子进程送达可捕获的 SIGTERM —— `child.kill('SIGTERM')` 以信号终止它（已验证：退出码 null、信号 SIGTERM），因此 shell 必须把任何非主动请求的子进程停止视为崩溃，而不能假定优雅回收。
- **异常退出**：弹窗显示退出码与日志尾部，提供三个动作 —— 重启、打开日志目录、退出。自动重启最多尝试三次，带退避。
- **启动超时**：60 秒内未出现就绪 URL 行，报告为 boot 卡死。
- **单实例**：`app.requestSingleInstanceLock()`，二次启动聚焦已有窗口，并避免两个 runtime 竞争写同一个 profile 根配置。
- **DevTools**：`Ctrl+Shift+I` 打开 `webContents.openDevTools()`。

### 双击即用体验

在什么都没装的干净 Windows 11 上，流程是：安装或解压、双击、首次启动的 profile 初始化与模块回退自愈自动完成（对完整闭包的一次性 junction 自愈最长约一分钟；后续启动约 1-2 秒）、WebView 弹出，唯一的用户输入是在设置 UI 里填模型 API key —— 这是产品步骤，不是技术门槛。

## 分发方式

| 形态 | 普通用户友好度 | 启动速度 | 卸载干净度 | 自动更新 | 说明 |
|---|---|---|---|---|---|
| NSIS 安装包（.exe 向导） | 最好（开始菜单、图标） | 与便携相同 | 最好（有卸载器） | electron-updater 差分更新 | 首选 |
| 便携 ZIP（解压即用） | 良好（需手动建快捷方式） | 相同 | 最好（删文件夹即删） | 手动替换 | 次选 |
| 单文件绿色 EXE | 良好 | 最差（每次解压到临时目录再跑） | 留下临时缓存 | 差 | 否决 |

**推荐：用同一份 `electron-builder` 配置同时产出 NSIS 安装包（主）与便携 ZIP（次），跳过单文件 EXE。** 签名（如 Azure Trusted Signing，对开源免费）可消除 SmartScreen「未知发布者」告警；签名前先在文档里说明。

## 实施路线

预估 1-1.5 人周。每个阶段都以"能跑的东西"收尾，让闭包完整性与 Electron 兼容性的未知项尽早暴露，而不是拖到最后。

### Phase 0 — 度量并验证闭包（0.5 天）

```bash
npm install --omit=dev --prefix /tmp/dsh-stage @deepseek-ai/dsh@<version>
du -sh /tmp/dsh-stage
node /tmp/dsh-stage/node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --port 0 &
# parse the readiness URL line, curl /api, SIGTERM
```

出口条件：闭包体积已记录；`dsh-web-frontend/dist` 能经 `createRequire` 解析；`/api` 返回 200；URL 行能打印。

### Phase 1 — Runtime staging 脚本（1-2 天）

- `scripts/desktop/stage-runtime.mjs`：下载便携 Node 24 win-x64，解压到 `resources/runtime/node`；把闭包 npm-stage 到 `resources/runtime/dsh`；写 `runtime.json`。
- `scripts/desktop/verify-runtime.mjs`：spawn staging 的 runtime，断言 URL 行，curl，kill；被 CI 复用。
- 一个约 20 行的薄 launcher 验证（spawn + 打印 URL + 打开系统浏览器）当天就能证明端到端路径。
- 在这里定下 `DSH_HOME` 默认值与会话持久化工作区契约。

### Phase 2 — Electron shell（2-4 天）

新增目录 `apps/desktop/`（纯新增；不改任何现有包）：

```text
apps/desktop/
  package.json          # deps: electron, electron-builder, electron-updater
  src/main.ts           # app lifecycle, single-instance lock, window, tray (v1.1), DevTools
  src/runtime.ts        # spawn, URL-line parse, restart backoff, log rotation
  src/preload.ts        # minimal contextBridge: app version, open-logs-folder
  assets/icon.ico
  electron-builder.yml  # extraResources: resources/runtime/**
```

开发模式标志 `--runtime-source=repo` 直接 spawn monorepo 里的 `node apps/cli/lib/bin.js`，让桌面开发对着 checkout 迭代，无需 staging。

### Phase 3 — 打包（1 天）

`electron-builder` 产出 NSIS + 便携 ZIP；`extraResources` 携带 `resources/runtime/**`；图标；CI 输出未签名产物。

### Phase 4 — 干净机器测试（1-2 天）

在没有 Node/pnpm 的真实 Windows 11 上：首次启动的 profile 初始化与 junction 自愈；PowerShell 5.1 回退能跑命令；workspace 选择器；双实例只开一个窗口；kill 子进程触发重启弹窗；卸载移除 userData；日志目录可打开且体积受限。若发现某个 npm devDependency 在运行时必需，把它移进 `dependencies` 或打 patch。

### Phase 5 — 开源发布（1 天 + 持续）

独立品牌（产品名避免 DeepSeek 商标）、`THIRD_PARTY_NOTICES.md` 增补 Node/Electron/electron-builder 条目、一个 `windows-latest` GitHub Actions job 负责 staging runtime、跑 `electron-builder`、在 `vX.Y.Z-desktop` tag 上传到 Releases，外加 `docs/desktop/` 指南与面向消费者的 README。v1.1 项：托盘、开机自启、自动更新、精选插件开关面板。

## 风险登记

| 风险 | 严重度 | 缓解 |
|---|---|---|
| npm 闭包缺少运行时必需的 devDependency（如 `dsh-agent`） | 中 | Phase 0 的 headless boot 必须通过；把缺失包移进 `dependencies` 或打 patch |
| asar 对外部 Node 子进程隐藏 runtime | 高，但可控 | `extraResources` 让 runtime 以真实文件待在 asar 之外 |
| 未签名的 Windows 构建触发 SmartScreen | 中 | Azure Trusted Signing（对 OSS 免费）；签名前先说明 |
| `pwsh` 5.1 与 7 的行为差异 | 低 | 工具本身已解析回退；由测试矩阵覆盖 |
| Electron 内嵌 Node 落后于 runtime 的 engine | 低 | 只有 shell 跑在 Electron 的 Node 上；runtime 固定用捆绑 Node |
| 闭包体积偏大（实测 317MB） | 中 | 必要时后续裁剪组合包层 |

## v1 范围之外

- macOS/Linux 构建（设计天然跨平台；后续按 OS 打包便携 Node 与 `electron-builder` 目标）。
- 进程内 runtime boot（`@deepseek-ai/dsh-app-boot`）（仅在弄清 runtime 的 `process.execPath` 耦合后重新评估）。
- 插件市场或外部插件安装 UI；`dsh plugin` 经共享的 `$DSH_HOME` 仍对高级用户可用。
- 原生托盘菜单、开机自启与自动更新机制（排入 v1.1；seam 已在 shell 布局中预留）。
