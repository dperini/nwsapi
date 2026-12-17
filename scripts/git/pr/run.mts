import { execFileSync, spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'git:pr',
  category: 'git',
  description:
    'Preview or open a GitHub pull request for the current branch with clean-branch guards.',
  dryRun: true,
} as const

export function buildGhPrArgs(options: {
  base: string
  title?: string | undefined
  body?: string | undefined
  draft?: boolean | undefined
}): string[] {
  const ghArgs = ['pr', 'create', '--base', options.base]
  if (options.title) {
    ghArgs.push('--title', options.title)
  } else {
    ghArgs.push('--fill')
  }
  if (options.body) {
    ghArgs.push('--body', options.body)
  }
  if (options.draft) {
    ghArgs.push('--draft')
  }
  return ghArgs
}

export function executeGhPrCreate(
  root: string,
  ghArgs: readonly string[],
): { findings: ResultFinding[]; url?: string | undefined } {
  const res = spawnSync('gh', [...ghArgs], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.status !== 0) {
    return {
      findings: [
        {
          severity: 'error',
          code: 'GH_PR_FAILED',
          message: (res.stderr || res.stdout || 'gh pr create failed').trim(),
        },
      ],
    }
  }
  return { findings: [], url: (res.stdout ?? '').trim() || undefined }
}

export function runGitPr(options: {
  root?: string | undefined
  base?: string | undefined
  title?: string | undefined
  body?: string | undefined
  draft?: boolean | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const base = options.base ?? 'prerelease/3-ts'
  const statusText = execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const findings: ResultFinding[] = []
  if (!branch || branch === 'master' || branch === 'main') {
    findings.push({
      severity: 'error',
      code: 'PROTECTED_SOURCE_BRANCH',
      message: `Cannot open a PR directly from "${branch || 'detached'}". Create a feature branch first.`,
    })
  }
  const ghArgs = buildGhPrArgs({
    base,
    title: options.title,
    body: options.body,
    draft: options.draft,
  })
  const plan = {
    branch,
    base,
    clean: statusText.length === 0,
    command: ['gh', ...ghArgs],
  }
  if (options.dryRun || !options.apply) {
    return createResult({
      command: 'git:pr',
      status: findings.length > 0 ? 'failed' : 'preview',
      startedAt,
      findings,
      data: plan,
      nextAction:
        findings.length > 0
          ? 'Switch to a feature branch and rerun.'
          : `pnpm run git:pr -- --base ${base} --apply`,
    })
  }
  if (statusText.length > 0) {
    findings.push({
      severity: 'error',
      code: 'DIRTY_WORKTREE',
      message: 'Commit or stash local changes before opening a pull request.',
    })
  }
  if (findings.length > 0) {
    return createResult({
      command: 'git:pr',
      status: 'failed',
      startedAt,
      findings,
      data: plan,
      nextAction: 'Resolve git preflight findings and rerun.',
    })
  }
  const created = executeGhPrCreate(root, ghArgs)
  return createResult({
    command: 'git:pr',
    status: created.findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings: created.findings,
    data: { ...plan, url: created.url },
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
      name: 'git:pr',
      brief: message`Preview or create a GitHub pull request via gh with branch safety checks.`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        base: optional(option('--base', string())),
        title: optional(option('--title', string())),
        body: optional(option('--body', string())),
        draft: withDefault(flag('--draft'), false),
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: ['--base', '--title', '--body', '--draft', '--apply'],
    },
    args,
    values =>
      runGitPr({
        root,
        base: values.base,
        title: values.title,
        body: values.body,
        draft: values.draft,
        apply: values.apply,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
