# DeepSeek Harness — Desktop Distribution

English | [中文](README.zh.md)

> **This repository is an independent desktop distribution of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)**
> (`dsh`, the open-source agent harness by [DeepSeek AI](https://deepseek.com), MIT © 2026 DeepSeek).
> It bundles the official runtime into a native **Windows desktop app** (Electron): no Node.js, no pnpm,
> no terminal — download, double-click, and the same chat UI runs fully locally on your machine.
>
> Upstream project: <https://github.com/deepseek-ai/deepseek-harness>

## Desktop app (this repo's addition)

[`apps/desktop/`](apps/desktop/) is an Electron shell that stages the bundled runtime
(`resources/runtime`) and points an in-app WebView at the runtime's local HTTP server.
Everything runs on-device; no code or conversation leaves `127.0.0.1`.

Build the Windows installer:

```sh
cd apps/desktop
npm install
npm run pack            # NSIS installer + portable ZIP in apps/desktop/dist/
```

`scripts/desktop/stage-runtime.mjs` bundles a portable Node plus the `@deepseek-ai/dsh`
closure into `resources/runtime` (excluded from git); `scripts/desktop/verify-runtime.mjs`
smoke-tests the staged closure. See [docs/desktop/DESIGN.md](docs/desktop/DESIGN.md) for
the full design and [docs/desktop/development.md](docs/desktop/development.md) for the guide.

---

# DeepSeek Harness

DeepSeek Harness (`dsh`) is an open-source agent harness developed by [DeepSeek AI](https://deepseek.com).

It uses an architecture where **everything is a plugin**, and is powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://github.com/cordiverse/paper).

## Developer preview

DeepSeek Harness is currently in _developer preview_ and is iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

## Run

### Run from `npm`

Install `Node.js`, then run:

```sh
npx @deepseek-ai/dsh web
```

The command starts the Web UI, served at `http://127.0.0.1:3080` by default. See [Web UI guide](docs/user/guide/index.md).

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

## Community and support

- Feel free to submit feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/Ycq5dCaS4">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

For agents, follow [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
