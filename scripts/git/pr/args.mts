import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO_ROOT } from '../../lib/paths.mts'
import type { ResultFinding } from '../../lib/result.mts'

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

export function buildPrViewFields(options: {
  comments?: boolean | undefined
  reviews?: boolean | undefined
  mergeable?: boolean | undefined
}): string {
  const fields = [
    'number',
    'title',
    'state',
    'url',
    'headRefName',
    'baseRefName',
    'isDraft',
    'mergeStateStatus',
  ]
  if (options.comments) {
    fields.push('comments')
  }
  if (options.reviews) {
    fields.push('reviews', 'reviewDecision')
  }
  if (options.mergeable) {
    fields.push('mergeable', 'reviewDecision')
  }
  return [...new Set(fields)].join(',')
}

export function buildGhPrArgs(options: {
  action?: PrAction | undefined
  base: string
  pr?: string | undefined
  title?: string | undefined
  bodyFile?: string | undefined
  draft?: boolean | undefined
  watch?: boolean | undefined
  comments?: boolean | undefined
  reviews?: boolean | undefined
  mergeable?: boolean | undefined
}): string[] {
  const action = options.action ?? 'create'
  if (action === 'view') {
    return [
      'pr',
      'view',
      ...(options.pr ? [options.pr] : []),
      '--json',
      buildPrViewFields(options),
    ]
  }
  if (action === 'checks') {
    return [
      'pr',
      'checks',
      ...(options.pr ? [options.pr] : []),
      ...(options.watch ? ['--watch'] : []),
    ]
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
  comments?: boolean | undefined
  reviews?: boolean | undefined
  mergeable?: boolean | undefined
  watch?: boolean | undefined
}): PrAction {
  if (options.checks || options.watch) {
    return 'checks'
  }
  if (
    options.view ||
    options.comments ||
    options.reviews ||
    options.mergeable
  ) {
    return 'view'
  }
  if (options.edit) {
    return 'edit'
  }
  return 'create'
}

export function executeWithTempBodyFile<T>(
  body: string | undefined,
  callback: (bodyFile: string | undefined) => T,
  explicitBodyFile?: string | undefined,
): T {
  if (explicitBodyFile) {
    return callback(explicitBodyFile)
  }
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

export function findExistingOpenPr(
  root: string,
  execGh: GhPrExecutor,
): { number: number; url: string } | undefined {
  const probe = execGh(root, ['pr', 'view', '--json', 'number,url,state'])
  if (probe.status !== 0 || !probe.stdout.trim().startsWith('{')) {
    return undefined
  }
  try {
    const data = JSON.parse(probe.stdout) as {
      number?: number
      url?: string
      state?: string
    }
    if (data.state === 'OPEN' && typeof data.number === 'number' && data.url) {
      return { number: data.number, url: data.url }
    }
  } catch {
    // Ignore unparseable probe output.
  }
  return undefined
}

export function validateMutatingPrFindings(
  action: 'create' | 'edit',
  branch: string,
  options: {
    root?: string | undefined
    title?: string | undefined
    body?: string | undefined
    bodyFile?: string | undefined
  },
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
  if (
    action === 'edit' &&
    !options.title &&
    options.body === undefined &&
    !options.bodyFile
  ) {
    findings.push({
      severity: 'error',
      code: 'EMPTY_PR_EDIT',
      message: 'PR edit requires --title, --body, and/or --body-file.',
    })
  }
  if (options.bodyFile) {
    const resolved = path.resolve(options.root ?? REPO_ROOT, options.bodyFile)
    if (!existsSync(resolved)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_BODY_FILE',
        file: options.bodyFile,
        message: `PR body file does not exist: ${options.bodyFile}`,
      })
    }
  }
  return findings
}
