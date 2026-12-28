import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export interface SyncManifest {
  schemaVersion: 1
  sourceBranch: string
  sharedFiles: string[]
  overlayFiles: string[]
}

export interface SyncSource {
  kind: 'worktree' | 'git-ref'
  location: string
}

export const AUDIT_GOVERNED_GLOBS = [
  'scripts/**/*.mts',
  '.config/*.{json,mts}',
  '.config/**/*.mts',
  '.github/{workflows,actions}/**/*.{yml,yaml}',
  '.githooks/*',
  '.agents/**/*.{json,md}',
  'agents/**/*.md',
  'mise.toml',
] as const

export function readSyncManifest(root = REPO_ROOT): SyncManifest {
  return JSON.parse(
    readFileSync(path.join(root, 'rust/sync-manifest.json'), 'utf8'),
  ) as SyncManifest
}

export function discoverSourceWorktree(
  root: string,
  branch: string,
): string | undefined {
  try {
    const porcelain = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
    })
    let currentPath: string | undefined
    for (const line of porcelain.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length).trim()
      } else if (line === `branch refs/heads/${branch}` && currentPath) {
        return currentPath
      } else if (!line.trim()) {
        currentPath = undefined
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

export function resolveSyncSource(
  root: string,
  branch: string,
  explicitSource?: string | undefined,
  explicitRef?: string | undefined,
): SyncSource | undefined {
  if (explicitSource) {
    return { kind: 'worktree', location: path.resolve(explicitSource) }
  }
  if (explicitRef) {
    return { kind: 'git-ref', location: explicitRef }
  }
  const worktree = discoverSourceWorktree(root, branch)
  if (worktree && existsSync(worktree)) {
    return { kind: 'worktree', location: worktree }
  }
  for (const ref of [branch, `origin/${branch}`]) {
    try {
      execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], {
        cwd: root,
        stdio: 'ignore',
      })
      return { kind: 'git-ref', location: ref }
    } catch {
      continue
    }
  }
  return undefined
}

export const GENERATED_GITHOOKS = new Set([
  '.githooks/post-commit',
  '.githooks/pre-commit',
  '.githooks/pre-push',
])

export function readGitFilesBatch(
  root: string,
  ref: string,
  relativePaths: readonly string[],
): Map<string, Buffer> {
  const results = new Map<string, Buffer>()
  if (relativePaths.length === 0) {
    return results
  }
  const input = `${relativePaths.map(p => `${ref}:${p}`).join('\n')}\n`
  const res = spawnSync('git', ['cat-file', '--batch'], {
    cwd: root,
    input,
    maxBuffer: 128 * 1024 * 1024,
  })
  if (res.status !== 0 || !res.stdout) {
    return results
  }
  const buf = res.stdout
  let offset = 0
  for (const rel of relativePaths) {
    const nl = buf.indexOf(0x0a, offset)
    if (nl === -1) {
      break
    }
    const header = buf.subarray(offset, nl).toString('utf8')
    offset = nl + 1
    if (header.endsWith(' missing')) {
      continue
    }
    const size = Number(header.slice(header.lastIndexOf(' ') + 1))
    if (!Number.isInteger(size) || size < 0) {
      break
    }
    results.set(rel, buf.subarray(offset, offset + size))
    offset += size + 1
  }
  return results
}

export function readSourceFile(
  root: string,
  source: SyncSource,
  relativePath: string,
): Buffer | undefined {
  if (source.kind === 'worktree') {
    const full = path.join(source.location, relativePath)
    return existsSync(full) ? readFileSync(full) : undefined
  }
  try {
    return execFileSync('git', ['show', `${source.location}:${relativePath}`], {
      cwd: root,
      maxBuffer: 32 * 1024 * 1024,
    })
  } catch {
    return undefined
  }
}

export function validateManifestStructure(
  root: string,
  manifest: SyncManifest,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  const sharedSet = new Set(manifest.sharedFiles)
  for (const file of manifest.overlayFiles) {
    if (sharedSet.has(file)) {
      findings.push({
        severity: 'error',
        code: 'OVERLAPPING_SYNC_ENTRY',
        file,
        message: `Path appears in both sharedFiles and overlayFiles: ${file}`,
      })
    }
    if (!existsSync(path.join(root, file))) {
      findings.push({
        severity: 'error',
        code: 'MISSING_OVERLAY_FILE',
        file,
        message: `Declared overlay file is missing in checkout: ${file}`,
      })
    }
  }
  return findings
}

export function auditUnclassifiedFiles(
  root: string,
  manifest: SyncManifest,
  syncSource: SyncSource | undefined,
): {
  unclassified: string[]
  unmanagedDrift: string[]
  findings: ResultFinding[]
} {
  const classified = new Set([
    ...manifest.sharedFiles,
    ...manifest.overlayFiles,
  ])
  const allGoverned = new Set<string>()
  for (const pattern of AUDIT_GOVERNED_GLOBS) {
    for (const file of globSync(pattern, { cwd: root })) {
      const normalized = normalizePath(file)
      if (
        !normalized.startsWith('.agents/skills/') &&
        !GENERATED_GITHOOKS.has(normalized)
      ) {
        allGoverned.add(normalized)
      }
    }
  }
  const unclassified: string[] = []
  const unmanagedDrift: string[] = []
  const findings: ResultFinding[] = []
  for (const file of [...allGoverned].toSorted((a, b) => a.localeCompare(b))) {
    if (classified.has(file)) {
      continue
    }
    unclassified.push(file)
    if (syncSource) {
      const expected = readSourceFile(root, syncSource, file)
      const current = readFileSync(path.join(root, file))
      if (expected && !current.equals(expected)) {
        unmanagedDrift.push(file)
        findings.push({
          severity: 'warning',
          code: 'UNMANAGED_CROSS_BRANCH_DRIFT',
          file,
          message: `Unclassified file differs from ${syncSource.location}: ${file}. Classify in rust/sync-manifest.json.`,
        })
      }
    }
  }
  return { unclassified, unmanagedDrift, findings }
}

export function compareSharedFiles(
  root: string,
  syncSource: SyncSource,
  sharedFiles: readonly string[],
  options: { apply?: boolean | undefined; dryRun?: boolean | undefined },
): { findings: ResultFinding[]; drifted: string[]; updated: string[] } {
  const findings: ResultFinding[] = []
  const drifted: string[] = []
  const updated: string[] = []
  const batch =
    syncSource.kind === 'git-ref'
      ? readGitFilesBatch(root, syncSource.location, sharedFiles)
      : undefined
  for (const rel of sharedFiles) {
    const expected = batch
      ? batch.get(rel)
      : readSourceFile(root, syncSource, rel)
    if (!expected) {
      findings.push({
        severity: 'error',
        code: 'MISSING_SOURCE_FILE',
        file: rel,
        message: `Shared file missing in ${syncSource.location}: ${rel}`,
      })
      continue
    }
    const targetPath = path.join(root, rel)
    const current = existsSync(targetPath)
      ? readFileSync(targetPath)
      : undefined
    if (current && current.equals(expected)) {
      continue
    }
    drifted.push(rel)
    if (options.apply && !options.dryRun) {
      mkdirSync(path.dirname(targetPath), { recursive: true })
      writeFileSync(targetPath, expected)
      updated.push(rel)
    } else {
      findings.push({
        severity: options.dryRun ? 'info' : 'error',
        code: 'SHARED_FILE_DRIFT',
        file: rel,
        message: `Differs from ${syncSource.location}: ${rel}`,
      })
    }
  }
  return { findings, drifted, updated }
}

export function syncFrom3Ts(
  options: {
    root?: string | undefined
    source?: string | undefined
    ref?: string | undefined
    apply?: boolean | undefined
    dryRun?: boolean | undefined
    strictSource?: boolean | undefined
    auditUnclassified?: boolean | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const manifest = readSyncManifest(root)
  const findings = validateManifestStructure(root, manifest)
  const syncSource = resolveSyncSource(
    root,
    manifest.sourceBranch,
    options.source,
    options.ref,
  )
  if (!syncSource) {
    const severity = options.strictSource ? 'error' : 'info'
    findings.push({
      severity,
      code: 'SOURCE_BRANCH_UNAVAILABLE',
      message: `Source branch ${manifest.sourceBranch} is not available locally${options.strictSource ? ' (--strict-source enabled)' : '; skipped cross-branch file comparison'}.`,
    })
    const hasErrors = findings.some(f => f.severity === 'error')
    return createResult({
      command: 'sync:3-ts',
      status: hasErrors ? 'failed' : 'skipped',
      startedAt,
      findings,
      data: { manifestFiles: manifest.sharedFiles.length },
      nextAction: `Fetch ${manifest.sourceBranch} or pass --source <path> to compare.`,
    })
  }
  const comparison = compareSharedFiles(
    root,
    syncSource,
    manifest.sharedFiles,
    options,
  )
  findings.push(...comparison.findings)
  const audit = options.auditUnclassified
    ? auditUnclassifiedFiles(root, manifest, syncSource)
    : undefined
  if (audit) {
    findings.push(...audit.findings)
  }
  const { drifted, updated } = comparison
  const hasErrors = findings.some(item => item.severity === 'error')
  return createResult({
    command: 'sync:3-ts',
    status: options.dryRun ? 'preview' : hasErrors ? 'failed' : 'passed',
    startedAt,
    findings,
    data: {
      source: syncSource,
      sharedCount: manifest.sharedFiles.length,
      driftedCount: drifted.length,
      updatedCount: updated.length,
      drifted,
      updated,
      ...(audit
        ? {
            unclassifiedCount: audit.unclassified.length,
            unmanagedDriftCount: audit.unmanagedDrift.length,
            unmanagedDrift: audit.unmanagedDrift,
          }
        : {}),
    },
    nextAction:
      drifted.length > 0 && !options.apply
        ? 'Run pnpm run sync:3-ts -- --apply to pull shared files from prerelease/3-ts.'
        : null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'sync:3-ts',
      brief: message`Sync or preview shared codify files declared in rust/sync-manifest.json from prerelease/3-ts.`,
      description:
        'Sync shared codify infrastructure from prerelease/3-ts via rust/sync-manifest.json.',
      mutates: true,
      extraParsers: {
        source: optional(option('--source', string())),
        ref: optional(option('--ref', string())),
        apply: withDefault(flag('--apply'), false),
        strictSource: withDefault(flag('--strict-source'), false),
        auditUnclassified: withDefault(flag('--audit-unclassified'), false),
      },
      extraOptions: [
        '--source',
        '--ref',
        '--apply',
        '--strict-source',
        '--audit-unclassified',
      ],
    },
    args,
    values =>
      syncFrom3Ts({
        root,
        source: values.source,
        ref: values.ref,
        apply: values.apply,
        dryRun: values.dryRun,
        strictSource: values.strictSource,
        auditUnclassified: values.auditUnclassified,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
