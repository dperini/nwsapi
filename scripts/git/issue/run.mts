import { spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { choice, integer, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'git:issue',
  category: 'git',
  description:
    'List, view, comment, label, close, or reopen GitHub issues via gh with dry-run previews.',
  dryRun: true,
} as const

export const ISSUE_ACTIONS = [
  'list',
  'view',
  'comment',
  'label',
  'close',
  'reopen',
] as const
export type IssueAction = (typeof ISSUE_ACTIONS)[number]

export type GhIssueExecutor = (
  root: string,
  ghArgs: readonly string[],
) => { status: number | null; stdout: string; stderr: string }

export function defaultExecuteGhIssue(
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

export function isMutatingIssueAction(action: IssueAction): boolean {
  return action !== 'list' && action !== 'view'
}

export function buildGhIssueArgs(options: {
  action: IssueAction
  number?: string | undefined
  state?: string | undefined
  label?: string | undefined
  body?: string | undefined
  limit?: number | undefined
}): string[] {
  if (options.action === 'list') {
    const args = [
      'issue',
      'list',
      '--state',
      options.state ?? 'open',
      '--limit',
      String(options.limit ?? 20),
      '--json',
      'number,title,state,labels,updatedAt,url',
    ]
    if (options.label) {
      args.push('--label', options.label)
    }
    return args
  }
  if (options.action === 'view') {
    return [
      'issue',
      'view',
      options.number!,
      '--json',
      'number,title,state,body,labels,comments,url',
    ]
  }
  if (options.action === 'comment') {
    return ['issue', 'comment', options.number!, '--body', options.body!]
  }
  if (options.action === 'label') {
    return ['issue', 'edit', options.number!, '--add-label', options.label!]
  }
  if (options.action === 'close') {
    return [
      'issue',
      'close',
      options.number!,
      ...(options.body ? ['--comment', options.body] : []),
    ]
  }
  return ['issue', 'reopen', options.number!]
}

export function validateIssueOptions(options: {
  action: IssueAction
  number?: string | undefined
  label?: string | undefined
  body?: string | undefined
}): ResultFinding[] {
  const findings: ResultFinding[] = []
  if (options.action !== 'list' && !options.number) {
    findings.push({
      severity: 'error',
      code: 'MISSING_ISSUE_NUMBER',
      message: `git:issue --action ${options.action} requires --number <id>.`,
    })
  }
  if (options.action === 'comment' && !options.body) {
    findings.push({
      severity: 'error',
      code: 'MISSING_ISSUE_COMMENT',
      message: 'git:issue --action comment requires --body "<text>".',
    })
  }
  if (options.action === 'label' && !options.label) {
    findings.push({
      severity: 'error',
      code: 'MISSING_ISSUE_LABEL',
      message: 'git:issue --action label requires --label "<name>".',
    })
  }
  return findings
}

export function parseIssueOutput(action: IssueAction, stdout: string): unknown {
  const trimmed = stdout.trim()
  if (
    (action === 'list' || action === 'view') &&
    (trimmed.startsWith('[') || trimmed.startsWith('{'))
  ) {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      // Preserve raw stdout if JSON parsing fails.
    }
  }
  return trimmed
}

export function runGitIssue(options: {
  root?: string | undefined
  action?: IssueAction | undefined
  number?: string | undefined
  state?: string | undefined
  label?: string | undefined
  body?: string | undefined
  limit?: number | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
  execGh?: GhIssueExecutor | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const action = options.action ?? (options.number ? 'view' : 'list')
  const execGh = options.execGh ?? defaultExecuteGhIssue
  const findings = validateIssueOptions({
    action,
    number: options.number,
    label: options.label,
    body: options.body,
  })
  if (findings.length > 0) {
    return createResult({
      command: 'git:issue',
      status: 'failed',
      startedAt,
      findings,
      nextAction: 'Provide required flags and rerun pnpm run git:issue.',
    })
  }
  const ghArgs = buildGhIssueArgs({
    action,
    number: options.number,
    state: options.state,
    label: options.label,
    body: options.body,
    limit: options.limit,
  })
  const mutates = isMutatingIssueAction(action)
  if (options.dryRun || (mutates && !options.apply)) {
    return createResult({
      command: 'git:issue',
      status: 'preview',
      startedAt,
      data: { action, mutates, command: ['gh', ...ghArgs] },
      nextAction: mutates
        ? `pnpm run git:issue --action ${action} --number ${options.number} --apply`
        : `pnpm run git:issue --action ${action}`,
    })
  }
  const res = execGh(root, ghArgs)
  if (res.status !== 0) {
    return createResult({
      command: 'git:issue',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'GH_ISSUE_FAILED',
          message: (
            res.stderr ||
            res.stdout ||
            `gh issue ${action} failed`
          ).trim(),
        },
      ],
      nextAction: 'Verify gh authentication and issue number.',
    })
  }
  return createResult({
    command: 'git:issue',
    status: 'passed',
    startedAt,
    data: {
      action,
      command: ['gh', ...ghArgs],
      output: parseIssueOutput(action, res.stdout),
    },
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
      name: 'git:issue',
      brief: message`List, view, comment, label, close, or reopen GitHub issues via gh.`,
      description: commandMeta.description,
      mutates: values =>
        isMutatingIssueAction(
          values.action ?? (values.number ? 'view' : 'list'),
        ) && values.apply,
      extraParsers: {
        action: optional(option('--action', choice(ISSUE_ACTIONS))),
        number: optional(option('--number', string())),
        state: optional(option('--state', choice(['open', 'closed', 'all']))),
        label: optional(option('--label', string())),
        body: optional(option('--body', string())),
        limit: withDefault(
          option('--limit', integer({ min: 1, max: 100 })),
          20,
        ),
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: [
        '--action',
        '--number',
        '--state',
        '--label',
        '--body',
        '--limit',
        '--apply',
      ],
    },
    args,
    values =>
      runGitIssue({
        root,
        action: values.action,
        number: values.number,
        state: values.state,
        label: values.label,
        body: values.body,
        limit: values.limit,
        apply: values.apply,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
