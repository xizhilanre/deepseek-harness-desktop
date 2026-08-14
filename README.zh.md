# DeepSeek Harness — 桌面发行版

[English](README.md) | 中文

> **本仓库是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的独立桌面发行版**
> （`dsh`，[DeepSeek AI](https://deepseek.com) 开发的开源 agent harness，MIT © 2026 DeepSeek）。
> 它将官方 runtime 打包为原生 **Windows 桌面应用**（Electron）：无需 Node.js、无需 pnpm、
> 无需命令行——下载、双击，即可在本机运行同样的聊天界面。
>
> 上游项目：<https://github.com/deepseek-ai/deepseek-harness>

## 桌面端（本仓库新增）

[`apps/desktop/`](apps/desktop/) 是一个 Electron 壳，负责暂存打包好的 runtime（`resources/runtime`），
并让应用内 WebView 指向 runtime 的本地 HTTP 服务。一切都在本机运行，代码与对话不离开 `127.0.0.1`。

构建 Windows 安装包：

```sh
cd apps/desktop
npm install
npm run pack            # 产物在 apps/desktop/dist/（NSIS 安装包 + 便携 ZIP）
```

`scripts/desktop/stage-runtime.mjs` 将便携 Node 与 `@deepseek-ai/dsh` 依赖闭包一起打入
`resources/runtime`（已从 git 排除）；`scripts/desktop/verify-runtime.mjs` 对暂存的闭包做冒烟测试。
完整设计见 [docs/desktop/DESIGN.md](docs/desktop/DESIGN.md)，实现指南见 [docs/desktop/development.md](docs/desktop/development.md)。

---

# DeepSeek Harness

DeepSeek Harness（`dsh`）是由 [DeepSeek AI](https://deepseek.com) 开发的开源 agent harness（智能体框架）。

它采用**一切皆插件**的架构，并由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://github.com/cordiverse/paper)。

## 开发者预览

DeepSeek Harness 目前处于 _开发者预览_ 阶段，正在快速迭代。**未来将出现破坏兼容性的变更。**

## 运行

### 通过 `npm` 运行

安装 `Node.js`，然后运行：

```sh
npx @deepseek-ai/dsh web
```

该命令会启动 Web UI，默认地址为 `http://127.0.0.1:3080`。详见 [Web UI 指南](docs/user/guide/index.md)。

### 从源码运行

如需从仓库源码运行：

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

## 社区与支持

- 欢迎通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交反馈或 bug 报告。
- 为你的插件仓库添加 [`dsh-plugin`](https://github.com/topics/dsh-plugin) 话题，便于被发现。
- 欢迎加入 DeepSeek Harness 企微群：扫码添加企微小助手并填写入群问卷，完成后小助手会邀请你入群。

<table>
  <thead>
    <tr>
      <th align="center">企微小助手</th>
      <th align="center">入群问卷</th>
      <th align="center">微信公众号</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><img src="assets/community-wecom-assistant.png" alt="DeepSeek Harness 企微小助手二维码" width="180" height="180"></td>
      <td align="center"><a href="https://trtgsjkv6r.feishu.cn/share/base/form/shrcnIt5twSVdLGD52KJBckGCgg"><img src="assets/community-wecom-survey.png" alt="DeepSeek Harness 入群问卷二维码" width="180" height="180"></a></td>
      <td align="center"><img src="assets/community-wechat-official-account.png" alt="DeepSeek Harness 团队微信公众号二维码" width="180" height="180"></td>
    </tr>
  </tbody>
</table>

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开发

请先阅读[开发指南](docs/development.md)与[架构文档](docs/architecture.md)。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
