#!/usr/bin/env node
/**
 * Stage a self-contained dsh runtime under `<root>/resources/runtime/` for the
 * desktop shell:
 *
 *   resources/runtime/dsh/          npm production closure for @deepseek-ai/dsh
 *   resources/runtime/node/         portable Node.js win-x64 (skipped with --skip-node)
 *   resources/runtime/runtime.json  version manifest read at startup
 *
 * The closure is installed with `npm install --omit=dev --prefix <dir>` so the
 * result is the exact dependency set `npx @deepseek-ai/dsh web` runs;
 * `verify-runtime.mjs` boots it headless to prove the staged artifact works.
 *
 * Usage:
 *   node scripts/desktop/stage-runtime.mjs [--version <semver|latest>]
 *       [--node-version <vX.Y.Z>] [--skip-node]
 *
 * @module scripts/desktop/stage-runtime
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root (this file lives at <root>/scripts/desktop/). */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Where the staged runtime lands; the shell's electron-builder config copies this tree as extraResources. */
export const RUNTIME_DIR = join(ROOT, 'resources', 'runtime')

/** Official and China-mirror download locations for the portable Node zip. */
const NODE_URLS = {
  official: (v) => `https://nodejs.org/dist/${v}/node-${v}-win-x64.zip`,
  mirror: (v) => `https://registry.npmmirror.com/-/binary/node/${v}/node-${v}-win-x64.zip`,
}

/** Quote one argument for the cmd.exe command line; only arguments that contain whitespace need it. */
function quote(value) {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
}

/**
 * Run npm through whichever launcher the platform needs (cmd.exe on win32,
 * since npm is npm.cmd there and cannot be spawned directly without a shell).
 * @param args - npm arguments.
 * @param inherit - stream npm's output to this process when true.
 * @returns the spawnSync result (check `.status`, read `.stdout`).
 */
function npm(args, inherit = false) {
  if (process.platform === 'win32') {
    return spawnSync('cmd', ['/d', '/s', '/c', `npm ${args.map(quote).join(' ')}`], {
      stdio: inherit ? 'inherit' : 'pipe',
      encoding: 'utf8',
    })
  }
  return spawnSync('npm', args, { stdio: inherit ? 'inherit' : 'pipe', encoding: 'utf8' })
}

/** Resolve the requested dsh version; `latest` (the default) queries the registry. */
function resolveDshVersion(requested) {
  if (requested !== undefined && requested !== 'latest') return requested
  const resolved = npm(['view', '@deepseek-ai/dsh', 'version'])
  if (resolved.status !== 0) {
    throw new Error(`stage-runtime: cannot resolve @deepseek-ai/dsh version: ${resolved.stderr?.trim() || 'npm view failed'}`)
  }
  return resolved.stdout.trim()
}

/**
 * Download and extract the portable Node win-x64 zip. Official first, mirror
 * on failure. Extraction prefers Windows PowerShell's Expand-Archive (Git Bash
 * ships GNU tar, which cannot read zip).
 * @param version - the `vX.Y.Z` Node release.
 * @returns the extracted `node-vX.Y.Z-win-x64` directory.
 */
function stagePortableNode(version) {
  const zip = join(tmpdir(), `node-${version}-win-x64.zip`)
  const dest = join(tmpdir(), `node-${version}-win-x64`)
  let fetched = false
  for (const label of ['official', 'mirror']) {
    const url = NODE_URLS[label](version)
    process.stdout.write(`stage-runtime: fetching ${label} portable Node ${version}...\n`)
    const curl = spawnSync('curl', ['-L', '-f', '-sS', '-o', zip, url], { stdio: 'inherit' })
    if (curl.status === 0) {
      fetched = true
      break
    }
  }
  if (!fetched) throw new Error(`stage-runtime: failed to download Node ${version} from official or mirror`)
  if (process.platform === 'win32') {
    const pwsh = spawnSync('powershell', ['-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`], { stdio: 'inherit' })
    if (pwsh.status !== 0) throw new Error('stage-runtime: Expand-Archive failed')
  } else {
    const unzip = spawnSync('unzip', ['-q', zip, '-d', dest], { stdio: 'inherit' })
    if (unzip.status !== 0) throw new Error('stage-runtime: unzip failed')
  }
  return join(dest, `node-${version}-win-x64`)
}

/** Main: parse flags, stage the closure and portable Node, write the manifest. */
function main() {
  const args = process.argv.slice(2)
  let version, nodeVersion, skipNode = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--version') version = args[++i]
    else if (args[i] === '--node-version') nodeVersion = args[++i]
    else if (args[i] === '--skip-node') skipNode = true
    else throw new Error(`stage-runtime: unknown flag ${args[i]}`)
  }
  const dshVersion = resolveDshVersion(version)
  if (nodeVersion === undefined) {
    const sys = spawnSync('node', ['--version'], { encoding: 'utf8' })
    nodeVersion = sys.status === 0 ? sys.stdout.trim() : 'v24.0.0'
  }

  mkdirSync(RUNTIME_DIR, { recursive: true })
  const dshDir = join(RUNTIME_DIR, 'dsh')
  process.stdout.write(`stage-runtime: installing @deepseek-ai/dsh@${dshVersion} (omit=dev) into ${dshDir}\n`)
  const installed = npm(['install', '--omit=dev', '--prefix', dshDir, `@deepseek-ai/dsh@${dshVersion}`], true)
  if (installed.status !== 0) throw new Error(`stage-runtime: npm install @deepseek-ai/dsh@${dshVersion} failed (exit ${installed.status})`)
  // A silent cmd /c failure could still exit 0; prove the closure actually landed.
  const stagedBin = join(dshDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (!existsSync(stagedBin)) throw new Error(`stage-runtime: closure missing ${stagedBin} after npm install — staging failed`)

  let nodePath
  if (skipNode) {
    nodePath = 'node'
    process.stdout.write('stage-runtime: --skip-node, using system node at runtime\n')
  } else {
    nodePath = join(RUNTIME_DIR, 'node', 'node.exe')
    const extracted = stagePortableNode(nodeVersion)
    const nodeDest = join(RUNTIME_DIR, 'node')
    mkdirSync(nodeDest, { recursive: true })
    // Only node.exe is needed to run the closure (all dependencies live in the
    // staged node_modules). Deliberately omit npm/corepack wrappers and the
    // zip's README/CHANGELOG: a stray README.md under resources/ would be
    // picked up as in-scope documentation by the translation-pairing gate.
    cpSync(join(extracted, 'node.exe'), join(nodeDest, 'node.exe'))
    if (existsSync(join(extracted, 'LICENSE'))) cpSync(join(extracted, 'LICENSE'), join(nodeDest, 'LICENSE'))
    process.stdout.write(`stage-runtime: portable Node at ${nodePath}\n`)
  }

  const manifest = { dsh: dshVersion, node: nodeVersion, nodePath, createdAt: new Date().toISOString() }
  writeFileSync(join(RUNTIME_DIR, 'runtime.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  process.stdout.write(`stage-runtime: wrote ${join(RUNTIME_DIR, 'runtime.json')}\n`)
  process.stdout.write('stage-runtime: done — run scripts/desktop/verify-runtime.mjs to prove it boots.\n')
}

main()
