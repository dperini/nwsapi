import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { CodifyGateStep } from './gates.mts'

export interface CodifyGateCacheEntry {
  fingerprint: string
  passedAt: string
}

export interface CodifyGateCacheFile {
  schemaVersion: 1
  entries: Record<string, CodifyGateCacheEntry>
}

export const CODIFY_CACHE_REL_PATH = '.cache/codify-gates.json'

export function buildRepoBlobIndex(root: string): Map<string, string> | null {
  try {
    const lsTree = execFileSync('git', ['ls-files', '--stage'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    })
    const dirty = execFileSync(
      'git',
      ['status', '--porcelain', '--untracked-files=all'],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    const index = new Map<string, string>()
    for (const line of lsTree.split(/\r?\n/)) {
      const tab = line.indexOf('\t')
      if (tab <= 0) {
        continue
      }
      const oid = line.slice(0, tab).split(' ')[1]
      const rel = line.slice(tab + 1)
      if (oid && rel) {
        index.set(rel, oid)
      }
    }
    for (const line of dirty.split(/\r?\n/)) {
      if (line.length < 4) {
        continue
      }
      const rel = line.slice(3).trim()
      const abs = path.join(root, rel)
      if (existsSync(abs)) {
        const digest = createHash('sha256')
          .update(readFileSync(abs))
          .digest('hex')
        index.set(rel, `dirty:${digest}`)
      } else {
        index.delete(rel)
      }
    }
    return index
  } catch {
    return null
  }
}

export function computeGateFingerprint(
  gate: CodifyGateStep,
  blobIndex: ReadonlyMap<string, string>,
): string {
  const hash = createHash('sha256')
  hash.update(`${gate.name}\0${gate.entry}\0${gate.args.join('\0')}\0`)
  const matched: string[] = []
  for (const rel of blobIndex.keys()) {
    if (
      rel === gate.entry ||
      !gate.pathMatchers ||
      gate.pathMatchers.some(re => re.test(rel))
    ) {
      matched.push(rel)
    }
  }
  matched.sort((a, b) => a.localeCompare(b))
  for (const rel of matched) {
    hash.update(`${rel}:${blobIndex.get(rel)}\n`)
  }
  return hash.digest('hex')
}

export function readCodifyGateCache(root: string): CodifyGateCacheFile {
  const filePath = path.join(root, CODIFY_CACHE_REL_PATH)
  if (!existsSync(filePath)) {
    return { schemaVersion: 1, entries: {} }
  }
  try {
    const parsed = JSON.parse(
      readFileSync(filePath, 'utf8'),
    ) as Partial<CodifyGateCacheFile>
    if (
      parsed.schemaVersion === 1 &&
      parsed.entries &&
      typeof parsed.entries === 'object'
    ) {
      return { schemaVersion: 1, entries: { ...parsed.entries } }
    }
  } catch {
    // Ignore corrupt cache and rebuild cleanly.
  }
  return { schemaVersion: 1, entries: {} }
}

export function writeCodifyGateCache(
  root: string,
  cache: CodifyGateCacheFile,
): void {
  const filePath = path.join(root, CODIFY_CACHE_REL_PATH)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(cache, null, 2)}\n`)
}

export function checkGateCacheHit(
  step: CodifyGateStep,
  blobIndex: ReadonlyMap<string, string> | null,
  cache: CodifyGateCacheFile | null,
): { fingerprint: string | null; hit: boolean } {
  const fingerprint =
    blobIndex && !step.artifactDependent
      ? computeGateFingerprint(step, blobIndex)
      : null
  return {
    fingerprint,
    hit: Boolean(
      fingerprint && cache?.entries[step.name]?.fingerprint === fingerprint,
    ),
  }
}
