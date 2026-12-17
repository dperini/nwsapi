import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'worktree:sweep',
  category: 'worktree',
  description:
    'Preview or remove clean, merged helper-owned git worktrees under os.tmpdir().',
  dryRun: true,
} as const

export interface WorktreeEntry {
  path: string
  branch?: string | undefined
  locked: boolean
  prunable: boolean
}

export interface SweepCandidate {
  path: string
  branch?: string | undefined
  eligible: boolean
  reason: string
}

export function parseWorktreePorcelain(text: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | undefined
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) {
        entries.push(current)
        current = undefined
      }
      continue
    }
    if (line.startsWith('worktree ')) {
      current = {
        path: line.slice('worktree '.length).trim(),
        locked: false,
        prunable: false,
      }
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length).trim()
    } else if (current && line.startsWith('locked')) {
      current.locked = true
    } else if (current && line.startsWith('prunable')) {
      current.prunable = true
    }
  }
  if (current) {
    entries.push(current)
  }
  return entries
}

export function evaluateSweepCandidate(
  entry: WorktreeEntry,
  currentRoot: string,
  tmpRoot: string,
): SweepCandidate {
  const resolved = existsSync(entry.path)
    ? realpathSync(entry.path)
    : path.resolve(entry.path)
  if (resolved === currentRoot) {
    return {
      path: entry.path,
      branch: entry.branch,
      eligible: false,
      reason: 'active-worktree',
    }
  }
  if (!resolved.startsWith(`${tmpRoot}${path.sep}`)) {
    return {
      path: entry.path,
      branch: entry.branch,
      eligible: false,
      reason: 'outside-tmpdir',
    }
  }
  if (entry.locked) {
    return {
      path: entry.path,
      branch: entry.branch,
      eligible: false,
      reason: 'locked',
    }
  }
  if (entry.prunable || !existsSync(entry.path)) {
    return {
      path: entry.path,
      branch: entry.branch,
      eligible: true,
      reason: 'prunable-missing',
    }
  }
  if (
    entry.branch === 'master' ||
    entry.branch === 'prerelease/3-ts' ||
    entry.branch === 'prerelease/3-rs'
  ) {
    return {
      path: entry.path,
      branch: entry.branch,
      eligible: false,
      reason: 'protected-branch',
    }
  }
  const status = execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: entry.path,
    encoding: 'utf8',
  }).trim()
  if (status.length > 0) {
    return {
      path: entry.path,
      branch: entry.branch,
      eligible: false,
      reason: 'dirty-worktree',
    }
  }
  return {
    path: entry.path,
    branch: entry.branch,
    eligible: true,
    reason: 'clean-temp-worktree',
  }
}

export function runWorktreeSweep(options: {
  root?: string | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const currentRoot = realpathSync(root)
  const tmpRoot = realpathSync(os.tmpdir())
  const porcelain = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  })
  const entries = parseWorktreePorcelain(porcelain)
  const candidates = entries.map(entry =>
    evaluateSweepCandidate(entry, currentRoot, tmpRoot),
  )
  const removable = candidates.filter(item => item.eligible)
  if (options.dryRun || !options.apply) {
    return createResult({
      command: 'worktree:sweep',
      status: 'preview',
      startedAt,
      data: {
        totalWorktrees: candidates.length,
        eligibleCount: removable.length,
        candidates,
      },
      nextAction:
        removable.length > 0 ? 'pnpm run worktree:sweep -- --apply' : null,
    })
  }
  const findings: ResultFinding[] = []
  const removed: string[] = []
  const prunableMissing: string[] = []
  for (const item of removable) {
    if (item.reason === 'prunable-missing') {
      prunableMissing.push(item.path)
      continue
    }
    const res = spawnSync('git', ['worktree', 'remove', item.path], {
      cwd: root,
      encoding: 'utf8',
    })
    if (res.status === 0) {
      removed.push(item.path)
    } else {
      findings.push({
        severity: 'error',
        code: 'WORKTREE_REMOVE_FAILED',
        file: item.path,
        message: (res.stderr || `Failed to remove ${item.path}`).trim(),
      })
    }
  }
  const pruneRes = spawnSync('git', ['worktree', 'prune'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (pruneRes.status === 0) {
    removed.push(...prunableMissing)
  } else if (prunableMissing.length > 0) {
    findings.push({
      severity: 'error',
      code: 'WORKTREE_PRUNE_FAILED',
      message: (pruneRes.stderr || 'git worktree prune failed').trim(),
    })
  }
  return createResult({
    command: 'worktree:sweep',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { removedCount: removed.length, removed, candidates },
    nextAction: null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'worktree:sweep',
      brief: message`Preview or remove clean temporary helper-owned git worktrees (requires --apply to remove).`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: ['--apply'],
    },
    args,
    values =>
      runWorktreeSweep({
        root,
        apply: values.apply,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
