import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'

export const BLOOD_VERSION = '0.0.19'
export const BLOOD_DIR = path.join(REPO_ROOT, 'blood')
export const BLOOD_CACHE_DIR = path.join(
  REPO_ROOT,
  '.cache',
  'blood',
  `v${BLOOD_VERSION}`,
)

export const BLOOD_RELEASE_ASSETS: Readonly<
  Record<string, { asset: string; sha256: string }>
> = {
  'linux-x64': {
    asset: `blood-${BLOOD_VERSION}-linux-x86_64.tar.gz`,
    sha256: '1ed9c1a22f26a5de04901a0cd2ac4e5dc86fc74dc1151231d30cc01f88a1b9c8',
  },
  'linux-arm64': {
    asset: `blood-${BLOOD_VERSION}-linux-arm64.tar.gz`,
    sha256: '248d179c4d42c238a05ab8508b5de2c9ee32782290532274e8056393e46d1e90',
  },
  'darwin-arm64': {
    asset: `blood-${BLOOD_VERSION}-macos-arm64.tar.gz`,
    sha256: '7cbb55dae59d7224e2d1fb1c6a204a4d360105c258f7a8a0e463637ced922128',
  },
}

export function resolveBloodBin(): string {
  if (process.env['BLOOD_BIN']) {
    return process.env['BLOOD_BIN']
  }
  const cached = path.join(BLOOD_CACHE_DIR, 'blood')
  if (existsSync(cached)) {
    return cached
  }
  return path.join(os.homedir(), '.blood', 'bin', 'blood')
}

export const BLOOD_BIN = resolveBloodBin()

export async function ensureBloodToolchain(): Promise<string> {
  const cached = path.join(BLOOD_CACHE_DIR, 'blood')
  if (existsSync(cached)) {
    return cached
  }
  const key = `${process.platform}-${process.arch}`
  const entry = BLOOD_RELEASE_ASSETS[key]
  if (!entry) {
    throw new Error(`Unsupported Blood platform: ${key}`)
  }
  const url = `https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/${entry.asset}`
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(
      `Failed to download ${url}: HTTP ${String(response.status)}`,
    )
  }
  const data = Buffer.from(await response.arrayBuffer())
  const digest = createHash('sha256').update(data).digest('hex')
  if (digest !== entry.sha256) {
    throw new Error(
      `Blood archive SHA-256 mismatch: expected ${entry.sha256}, got ${digest}`,
    )
  }
  mkdirSync(BLOOD_CACHE_DIR, { recursive: true })
  const archive = path.join(BLOOD_CACHE_DIR, entry.asset)
  writeFileSync(archive, data)
  const extract = spawnSync('tar', ['-xzf', archive, '-C', BLOOD_CACHE_DIR], {
    stdio: 'inherit',
  })
  if (extract.status !== 0) {
    throw new Error(`Failed to extract ${archive}`)
  }
  if (!existsSync(cached)) {
    throw new Error(`Expected blood binary at ${cached} after extraction`)
  }
  void readFileSync(cached).byteLength
  return cached
}

export function bloodEnv(
  extraPath?: string,
  ccOverride?: string,
): NodeJS.ProcessEnv {
  const defaultCc = existsSync('/usr/bin/clang') ? '/usr/bin/clang' : 'cc'
  return {
    ...process.env,
    BLOOD_CC: ccOverride ?? process.env['BLOOD_CC'] ?? defaultCc,
    ...(extraPath ? { PATH: `${extraPath}:${process.env['PATH'] ?? ''}` } : {}),
  }
}

export function runBlood(
  args: readonly string[],
  extraPath?: string,
  ccOverride?: string,
): number {
  const bin = resolveBloodBin()
  const res = spawnSync(bin, [...args], {
    cwd: BLOOD_DIR,
    env: bloodEnv(extraPath, ccOverride),
    stdio: 'inherit',
  })
  if (res.error) {
    console.error(`[blood] failed to execute ${bin}: ${res.error.message}`)
  }
  return res.status ?? 1
}
