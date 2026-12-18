import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
    'Preview, create, edit, view, or inspect checks on a GitHub pull request with clean-branch guards.',
  dryRun: true,
} as const

export type PrAction = 'create' | 'view' | 'checks' | 'edit'

export type GhPrExecutor = (
  root: string,
  ghArgs: readonly string[],
) => { status: number | null; stdout: string; stderr: string }

export function defaultExecuteGhPr(
  root: string,
  ghArgs: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('gh', [...ghArgs], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

export function buildGhPrArgs(options: {
  action?: PrAction | undefined
  base: string
  pr?: string | undefined
  title?: string | undefined
  bodyFile?: string | undefined
  draft?: boolean | undefined
}): string[] {
  const action = options.action ?? 'create'
  if (action === 'view') {
    return [
      'pr',
      'view',
      ...(options.pr ? [options.pr] : []),
      '--json',
      'number,title,state,url,headRefName,baseRefName,isDraft,mergeStateStatus',
    ]
  }
  if (action === 'checks') {
    return ['pr', 'checks', ...(options.pr ? [options.pr] : [])]
  }
  if (action === 'edit') {
    const ghArgs = ['pr', 'edit', ...(options.pr ? [options.pr] : [])]
    if (options.title) {
      ghArgs.push('--title', options.title)
    }
    if (options.bodyFile) {
      ghArgs.push('--body-file', options.bodyFile)
    }
    return ghArgs
  }
  const ghArgs = ['pr', 'create', '--base', options.base]
  if (options.title) {
    ghArgs.push('--title', options.title)
  } else {
    ghArgs.push('--fill')
  }
  if (options.bodyFile) {
    ghArgs.push('--body-file', options.bodyFile)
  }
  if (options.draft) {
    ghArgs.push('--draft')
  }
  return ghArgs
}

export function resolvePrAction(options: {
  view?: boolean | undefined
  checks?: boolean | undefined
  edit?: boolean | undefined
}): PrAction {
  if (options.view) {
    return 'view'
  }
  if (options.checks) {
    return 'checks'
  }
  if (options.edit) {
    return 'edit'
  }
  return 'create'
}

export function executeWithTempBodyFile<T>(
  body: string | undefined,
  callback: (bodyFile: string | undefined) => T,
): T {
  if (body === undefined) {
    return callback(undefined)
  }
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-pr-body-'))
  const bodyFile = path.join(tempDir, 'pr-body.md')
  try {
    writeFileSync(bodyFile, body, 'utf8')
    return callback(bodyFile)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export function runReadOnlyPrAction(
  action: 'view' | 'checks',
  options: {
    root: string
    pr?: string | undefined
    dryRun?: boolean | undefined
    startedAt: number
    execGh: GhPrExecutor
  },
) {
  const ghArgs = buildGhPrArgs({ action, base: '', pr: options.pr })
  if (options.dryRun) {
    return createResult({
      command: 'git:pr',
      status: 'preview',
      startedAt: options.startedAt,
      data: { action, pr: options.pr ?? null, command: ['gh', ...ghArgs] },
      nextAction: `pnpm run git:pr --${action}`,
    })
  }
  const res = options.execGh(options.root, ghArgs)
  if (res.status !== 0) {
    return createResult({
      command: 'git:pr',
      status: 'failed',
      startedAt: options.startedAt,
      findings: [
        {
          severity: 'error',
          code: 'GH_PR_FAILED',
          message: (
            res.stderr ||
            res.stdout ||
            `gh pr ${action} failed`
          ).trim(),
        },
      ],
      nextAction:
        'Verify gh authentication and that an open PR exists for this branch.',
    })
  }
  let parsed: unknown = res.stdout.trim()
  if (action === 'view' && res.stdout.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(res.stdout) as unknown
    } catch {
      // Preserve raw stdout if JSON parsing fails.
    }
  }
  return createResult({
    command: 'git:pr',
    status: 'passed',
    startedAt: options.startedAt,
    data: { action, pr: options.pr ?? null, output: parsed },
    nextAction: null,
  })
}

export function validateMutatingPrFindings(
  action: 'create' | 'edit',
  branch: string,
  options: { title?: string | undefined; body?: string | undefined },
): ResultFinding[] {
  const findings: ResultFinding[] = []
  if (
    action === 'create' &&
    (!branch || branch === 'master' || branch === 'main')
  ) {
    findings.push({
      severity: 'error',
      code: 'PROTECTED_SOURCE_BRANCH',
      message: `Cannot open a PR directly from "${branch || 'detached'}". Create a feature branch first.`,
    })
  }
  if (action === 'edit' && !options.title && options.body === undefined) {
    findings.push({
      severity: 'error',
      code: 'EMPTY_PR_EDIT',
      message: 'PR edit requires --title and/or --body.',
    })
  }
  return findings
}

export function executeMutatingPrAction(
  action: 'create' | 'edit',
  options: {
    root: string
    base: string
    pr?: string | undefined
    title?: string | undefined
    body?: string | undefined
    draft?: boolean | undefined
    plan: Record<string, unknown>
    startedAt: number
    execGh: GhPrExecutor
  },
) {
  const res = executeWithTempBodyFile(options.body, bodyFile => {
    const ghArgs = buildGhPrArgs({
      action,
      base: options.base,
      pr: options.pr,
      title: options.title,
      bodyFile,
      draft: options.draft,
    })
    return options.execGh(options.root, ghArgs)
  })
  if (res.status !== 0) {
    return createResult({
      command: 'git:pr',
      status: 'failed',
      startedAt: options.startedAt,
      findings: [
        {
          severity: 'error',
          code: 'GH_PR_FAILED',
          message: (
            res.stderr ||
            res.stdout ||
            `gh pr ${action} failed`
          ).trim(),
        },
      ],
      data: options.plan,
      nextAction: null,
    })
  }
  return createResult({
    command: 'git:pr',
    status: 'passed',
    startedAt: options.startedAt,
    data: { ...options.plan, url: res.stdout.trim() || undefined },
    nextAction: null,
  })
}

export function runGitPr(options: {
  root?: string | undefined
  base?: string | undefined
  pr?: string | undefined
  title?: string | undefined
  body?: string | undefined
  draft?: boolean | undefined
  view?: boolean | undefined
  checks?: boolean | undefined
  edit?: boolean | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
  execGh?: GhPrExecutor | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const execGh = options.execGh ?? defaultExecuteGhPr
  const action = resolvePrAction(options)

  if (action === 'view' || action === 'checks') {
    return runReadOnlyPrAction(action, {
      root,
      pr: options.pr,
      dryRun: options.dryRun,
      startedAt,
      execGh,
    })
  }

  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const base = options.base ?? 'prerelease/3-ts'
  const statusText = execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const findings = validateMutatingPrFindings(action, branch, options)
  const previewArgs = buildGhPrArgs({
    action,
    base,
    pr: options.pr,
    title: options.title,
    bodyFile: options.body !== undefined ? '<temp-body-file>' : undefined,
    draft: options.draft,
  })
  const plan = {
    action,
    branch,
    base,
    clean: statusText.length === 0,
    command: ['gh', ...previewArgs],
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
          ? 'Resolve PR preflight findings and rerun.'
          : action === 'edit'
            ? 'pnpm run git:pr --edit --apply'
            : `pnpm run git:pr --base ${base} --apply`,
    })
  }
  if (action === 'create' && statusText.length > 0) {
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
  return executeMutatingPrAction(action, {
    root,
    base,
    pr: options.pr,
    title: options.title,
    body: options.body,
    draft: options.draft,
    plan,
    startedAt,
    execGh,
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
      brief: message`Preview, create, edit, view, or inspect checks on a GitHub pull request via gh with branch safety checks.`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        base: optional(option('--base', string())),
        pr: optional(option('--pr', string())),
        title: optional(option('--title', string())),
        body: optional(option('--body', string())),
        draft: withDefault(flag('--draft'), false),
        view: withDefault(flag('--view'), false),
        checks: withDefault(flag('--checks'), false),
        edit: withDefault(flag('--edit'), false),
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: [
        '--base',
        '--pr',
        '--title',
        '--body',
        '--draft',
        '--view',
        '--checks',
        '--edit',
        '--apply',
      ],
    },
    args,
    values =>
      runGitPr({
        root,
        base: values.base,
        pr: values.pr,
        title: values.title,
        body: values.body,
        draft: values.draft,
        view: values.view,
        checks: values.checks,
        edit: values.edit,
        apply: values.apply,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
