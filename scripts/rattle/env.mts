import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'

export const RATTLE_VERSION = '0.1.0-preview.4'
export const RATTLE_RELEASE_URL = `https://github.com/rattle-foundation/rattle/releases/download/v${RATTLE_VERSION}/rattle-x86_64-linux.tar.xz`
export const RATTLE_RELEASE_SHA256 =
  '28c8ecdd1abdf68c17d87b962b176458b3c00cf6e19b6eb7bab692b1baa77ef8'
export const RATTLE_DOCKER_IMAGE =
  'ghcr.io/rattle-foundation/rattle@sha256:b9c6c41e3c2cd8c9cf4f6c976093dddb3fe45424bbea96e25b3802a5029024ec'

export const RATTLE_TARGETS: readonly string[] = [
  'has',
  'stream',
  'dom_core',
  'dom_tree',
  'dom_query',
  'dom_html5',
  'dom_css',
  'dom_web_apis',
  'node',
]

export function rattleCacheDir(root: string = REPO_ROOT): string {
  return (
    process.env['RATTLE_CACHE_DIR'] ??
    path.join(root, '.cache', 'rattle', `v${RATTLE_VERSION}`)
  )
}

export function resolveCargoRattleBin(root: string = REPO_ROOT): string {
  return path.join(rattleCacheDir(root), 'rattle-x86_64-linux', 'cargo-rattle')
}

export async function ensureRattleToolchain(
  root: string = REPO_ROOT,
): Promise<string> {
  const bin = resolveCargoRattleBin(root)
  if (existsSync(bin)) {
    return bin
  }
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(
      `Native Rattle ${RATTLE_VERSION} requires linux-x64 (got ${process.platform}-${process.arch})`,
    )
  }
  const cacheDir = rattleCacheDir(root)
  mkdirSync(cacheDir, { recursive: true })
  const response = await fetch(RATTLE_RELEASE_URL)
  if (!response.ok) {
    throw new Error(
      `Failed to download ${RATTLE_RELEASE_URL}: HTTP ${String(response.status)}`,
    )
  }
  const data = Buffer.from(await response.arrayBuffer())
  const digest = createHash('sha256').update(data).digest('hex')
  if (digest !== RATTLE_RELEASE_SHA256) {
    throw new Error(
      `Rattle archive SHA-256 mismatch: expected ${RATTLE_RELEASE_SHA256}, got ${digest}`,
    )
  }
  const tmpDir = path.join(cacheDir, `.tmp-${process.pid}-${Date.now()}`)
  mkdirSync(tmpDir, { recursive: true })
  const archive = path.join(tmpDir, 'rattle-x86_64-linux.tar.xz')
  writeFileSync(archive, data)
  const extract = spawnSync('tar', ['-xJf', archive, '-C', tmpDir], {
    stdio: 'inherit',
  })
  const extracted = path.join(tmpDir, 'rattle-x86_64-linux')
  if (
    extract.status !== 0 ||
    !existsSync(path.join(extracted, 'cargo-rattle'))
  ) {
    rmSync(tmpDir, { recursive: true, force: true })
    throw new Error(`Failed to extract ${archive} into ${tmpDir}`)
  }
  const targetDir = path.join(cacheDir, 'rattle-x86_64-linux')
  if (!existsSync(bin)) {
    try {
      renameSync(extracted, targetDir)
    } catch {
      if (!existsSync(bin)) {
        rmSync(tmpDir, { recursive: true, force: true })
        throw new Error(`Failed to place Rattle toolchain at ${targetDir}`)
      }
    }
  }
  rmSync(tmpDir, { recursive: true, force: true })
  return bin
}

export function runCargoRattle(
  args: readonly string[],
  root: string = REPO_ROOT,
): number {
  const rattleDir = path.join(root, 'rattle')
  if (process.platform === 'linux' && process.arch === 'x64') {
    const bin = resolveCargoRattleBin(root)
    const binDir = path.dirname(bin)
    const res = spawnSync(bin, [...args], {
      cwd: rattleDir,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      },
      stdio: 'inherit',
    })
    return res.status ?? 1
  }
  const userArgs =
    typeof process.getuid === 'function'
      ? [
          '--user',
          `${process.getuid()}:${process.getgid?.() ?? process.getuid()}`,
        ]
      : []
  const res = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--platform',
      'linux/amd64',
      ...userArgs,
      '-v',
      `${rattleDir}:/work`,
      '-v',
      `${root}/bench/fixtures/selectors.html:/tmp/selectors.html:ro`,
      '-w',
      '/work',
      RATTLE_DOCKER_IMAGE,
      'cargo-rattle',
      ...args,
    ],
    { cwd: root, stdio: 'inherit' },
  )
  return res.status ?? 1
}

export function runDockerBazel(_cmd: string, root: string = REPO_ROOT): number {
  return runCargoRattle(['test'], root)
}
