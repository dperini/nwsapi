import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type CacheCompression = 'zstd' | 'gzip'

export function parseInputLines(raw: string | undefined): string[] {
  if (!raw) {
    return []
  }
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
}

export function expandCachePath(
  entry: string,
  cwd = process.cwd(),
  home = os.homedir(),
): string {
  if (entry === '~') {
    return home
  }
  if (entry.startsWith('~/') || entry.startsWith('~\\')) {
    return path.join(home, entry.slice(2))
  }
  return path.resolve(cwd, entry)
}

export function detectCompression(): CacheCompression {
  const probe = spawnSync('zstd', ['--version'], { stdio: 'ignore' })
  return probe.status === 0 ? 'zstd' : 'gzip'
}

export function computeCacheVersion(
  paths: readonly string[],
  compression: CacheCompression,
  platform = process.platform,
): string {
  return crypto
    .createHash('sha256')
    .update(`${paths.join('|')}|${compression}|${platform}|nwsapi-v1`)
    .digest('hex')
}

export function packCacheArchive(
  resolvedPaths: readonly string[],
  archivePath: string,
  compression: CacheCompression,
): boolean {
  const existing = resolvedPaths.filter(p => existsSync(p))
  if (existing.length === 0) {
    return false
  }
  const relPaths = existing.map(p => p.replace(/^\/+/, ''))
  const args =
    compression === 'zstd'
      ? ['-C', '/', '-I', 'zstd -T0 -3', '-cf', archivePath, ...relPaths]
      : ['-C', '/', '-czf', archivePath, ...relPaths]
  const result = spawnSync('tar', args, { stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(
      `tar failed while creating cache archive (exit ${result.status ?? 1}).`,
    )
  }
  return true
}

export function extractCacheArchive(
  archivePath: string,
  compression: CacheCompression,
): void {
  const args =
    compression === 'zstd'
      ? ['-C', '/', '-I', 'zstd -d', '-xf', archivePath]
      : ['-C', '/', '-xzf', archivePath]
  const result = spawnSync('tar', args, { stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(
      `tar failed while extracting cache archive (exit ${result.status ?? 1}).`,
    )
  }
}
