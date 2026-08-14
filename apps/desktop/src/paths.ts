/**
 * Path resolution for the desktop shell. The shell never imports Harness
 * packages: it locates the bundled runtime on disk and spawns it, so the only
 * coupling to the repository is these two paths.
 *
 * `DSH_DESKTOP_RUNTIME_SOURCE=repo` switches to the monorepo's built CLI bin
 * (after `pnpm run build:lib:host`) so desktop development iterates against the
 * checkout without re-staging.
 * @module dsh-desktop/paths
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Compiled `out/` directory (this file is `out/paths.js`). */
const OUT_DIR = dirname(fileURLToPath(import.meta.url))

/** Repository root: `apps/desktop/out` → up three levels (out→desktop→apps→repo). */
export const REPO_ROOT = join(OUT_DIR, '..', '..', '..')

/** Staged runtime produced by `scripts/desktop/stage-runtime.mjs`. */
export const STAGED_RUNTIME_DIR = join(REPO_ROOT, 'resources', 'runtime')

/** The runtime executables the shell spawns. */
export interface RuntimePaths {
  /** Node executable (bundled portable node, or `node` from PATH). */
  node: string
  /** Absolute path of the dsh CLI bin inside the runtime. */
  bin: string
}

/**
 * Resolve the runtime for the packaged app: `resources/runtime` shipped via
 * electron-builder `extraResources`. `import.meta.url` points inside app.asar
 * there, so the repo-root climb cannot apply — the OS resources directory is
 * authoritative.
 * @param resourcesDir - the app's `process.resourcesPath`.
 * @returns the resolved executable paths.
 */
export function resolvePackagedRuntimePaths(resourcesDir = process.resourcesPath): RuntimePaths {
  const nodeExe = join(resourcesDir, 'runtime', 'node', process.platform === 'win32' ? 'node.exe' : 'node')
  return {
    node: existsSync(nodeExe) ? nodeExe : 'node',
    bin: join(resourcesDir, 'runtime', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  }
}

/**
 * Resolve the Node executable and dsh bin for the current runtime source.
 * @param env - environment used to read the runtime-source switch.
 * @returns the resolved executable paths.
 */
export function resolveRuntimePaths(env: NodeJS.ProcessEnv = process.env): RuntimePaths {
  if (env.DSH_DESKTOP_RUNTIME_SOURCE === 'repo') {
    return {
      node: 'node',
      bin: join(REPO_ROOT, 'apps', 'cli', 'lib', 'bin.js'),
    }
  }
  const nodeExe = join(STAGED_RUNTIME_DIR, 'node', process.platform === 'win32' ? 'node.exe' : 'node')
  return {
    node: existsSync(nodeExe) ? nodeExe : 'node',
    bin: join(STAGED_RUNTIME_DIR, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  }
}
