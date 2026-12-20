import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  buildGhPrArgs,
  defaultExecuteGhPr,
  executeWithTempBodyFile,
  findExistingOpenPr,
  resolvePrAction,
  validateMutatingPrFindings,
  type GhPrExecutor,
} from './args.mts'

export {
  buildGhPrArgs,
  buildPrViewFields,
  defaultExecuteGhPr,
  executeWithTempBodyFile,
  findExistingOpenPr,
  resolvePrAction,
  validateMutatingPrFindings,
  type GhPrExecutor,
  type PrAction,
} from './args.mts'

export const commandMeta = {
  name: 'git:pr',
  category: 'git',
  description:
    'Preview, create-or-update, edit, view (comments/reviews/mergeable), or watch checks on a GitHub pull request.',
  dryRun: true,
} as const

export function runReadOnlyPrAction(
  action: 'view' | 'checks',
  options: {
    root: string
    pr?: string | undefined
    watch?: boolean | undefined
    comments?: boolean | undefined
    reviews?: boolean | undefined
    mergeable?: boolean | undefined
    dryRun?: boolean | undefined
    startedAt: number
    execGh: GhPrExecutor
  },
) {
  const ghArgs = buildGhPrArgs({
    action,
    base: '',
    pr: options.pr,
    watch: options.watch,
    comments: options.comments,
    reviews: options.reviews,
    mergeable: options.mergeable,
  })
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

export function executeMutatingPrAction(
  action: 'create' | 'edit',
  options: {
    root: string
    base: string
    pr?: string | undefined
    title?: string | undefined
    body?: string | undefined
    bodyFile?: string | undefined
    draft?: boolean | undefined
    plan: Record<string, unknown>
    startedAt: number
    execGh: GhPrExecutor
  },
) {
  let effectiveAction: 'create' | 'edit' = action
  let effectivePr = options.pr
  let existingUrl: string | undefined
  if (action === 'create') {
    const existing = findExistingOpenPr(options.root, options.execGh)
    if (existing) {
      effectiveAction = 'edit'
      effectivePr = String(existing.number)
      existingUrl = existing.url
      if (!options.title && options.body === undefined && !options.bodyFile) {
        return createResult({
          command: 'git:pr',
          status: 'passed',
          startedAt: options.startedAt,
          data: {
            ...options.plan,
            action: 'existing',
            prNumber: existing.number,
            url: existing.url,
          },
          nextAction: null,
        })
      }
    }
  }
  const resolvedBodyFile = options.bodyFile
    ? path.resolve(options.root, options.bodyFile)
    : undefined
  const res = executeWithTempBodyFile(
    options.body,
    bodyFile => {
      const ghArgs = buildGhPrArgs({
        action: effectiveAction,
        base: options.base,
        pr: effectivePr,
        title: options.title,
        bodyFile,
        draft: options.draft,
      })
      return options.execGh(options.root, ghArgs)
    },
    resolvedBodyFile,
  )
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
            `gh pr ${effectiveAction} failed`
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
    data: {
      ...options.plan,
      effectiveAction,
      url: res.stdout.trim() || existingUrl || undefined,
    },
    nextAction: null,
  })
}

export function buildMutatingPrPreview(
  action: 'create' | 'edit',
  branch: string,
  base: string,
  clean: boolean,
  options: {
    pr?: string | undefined
    title?: string | undefined
    body?: string | undefined
    bodyFile?: string | undefined
    draft?: boolean | undefined
  },
) {
  const previewArgs = buildGhPrArgs({
    action,
    base,
    pr: options.pr,
    title: options.title,
    bodyFile:
      options.bodyFile ??
      (options.body !== undefined ? '<temp-body-file>' : undefined),
    draft: options.draft,
  })
  return {
    action,
    branch,
    base,
    clean,
    command: ['gh', ...previewArgs],
  }
}

export function runGitPr(options: {
  root?: string | undefined
  base?: string | undefined
  pr?: string | undefined
  title?: string | undefined
  body?: string | undefined
  bodyFile?: string | undefined
  draft?: boolean | undefined
  view?: boolean | undefined
  checks?: boolean | undefined
  watch?: boolean | undefined
  comments?: boolean | undefined
  reviews?: boolean | undefined
  mergeable?: boolean | undefined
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
      watch: options.watch,
      comments: options.comments,
      reviews: options.reviews,
      mergeable: options.mergeable,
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
  const clean =
    execFileSync('git', ['status', '--porcelain=v1'], {
      cwd: root,
      encoding: 'utf8',
    }).trim().length === 0
  const findings = validateMutatingPrFindings(action, branch, {
    ...options,
    root,
  })
  const plan = buildMutatingPrPreview(action, branch, base, clean, options)
  if (options.dryRun || !options.apply) {
    const previewNext =
      action === 'edit'
        ? 'pnpm run git:pr --edit --apply'
        : `pnpm run git:pr --base ${base} --apply`
    return createResult({
      command: 'git:pr',
      status: findings.length > 0 ? 'failed' : 'preview',
      startedAt,
      findings,
      data: plan,
      nextAction:
        findings.length > 0
          ? 'Resolve PR preflight findings and rerun.'
          : previewNext,
    })
  }
  if (action === 'create' && !clean) {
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
    bodyFile: options.bodyFile,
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
      brief: message`Preview, create-or-update, edit, view (--comments/--reviews/--mergeable), or watch checks on a GitHub PR.`,
      description: commandMeta.description,
      mutates: values =>
        !(
          values.view ||
          values.checks ||
          values.watch ||
          values.comments ||
          values.reviews ||
          values.mergeable
        ) && values.apply,
      extraParsers: {
        base: optional(option('--base', string())),
        pr: optional(option('--pr', string())),
        title: optional(option('--title', string())),
        body: optional(option('--body', string())),
        bodyFile: optional(option('--body-file', string())),
        draft: withDefault(flag('--draft'), false),
        view: withDefault(flag('--view'), false),
        checks: withDefault(flag('--checks'), false),
        watch: withDefault(flag('--watch'), false),
        comments: withDefault(flag('--comments'), false),
        reviews: withDefault(flag('--reviews'), false),
        mergeable: withDefault(flag('--mergeable'), false),
        edit: withDefault(flag('--edit'), false),
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: [
        '--base',
        '--pr',
        '--title',
        '--body',
        '--body-file',
        '--draft',
        '--view',
        '--checks',
        '--watch',
        '--comments',
        '--reviews',
        '--mergeable',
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
        bodyFile: values.bodyFile,
        draft: values.draft,
        view: values.view,
        checks: values.checks,
        watch: values.watch,
        comments: values.comments,
        reviews: values.reviews,
        mergeable: values.mergeable,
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
