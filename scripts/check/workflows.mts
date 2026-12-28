import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { parse as parseAst } from 'acorn'
import { parse } from 'yaml'
import { normalizePath, REPO_ROOT } from '../lib/paths.mts'
import {
  createResult,
  type CommandResult,
  type ResultFinding,
} from '../lib/result.mts'

const PINNED_EXTERNAL_ACTIONS = new Map([
  ['actions/cache', '55cc8345863c7cc4c66a329aec7e433d2d1c52a9'],
  ['actions/checkout', 'de0fac2e4500dabe0009e67214ff5f5447ce83dd'],
  ['actions/setup-node', '249970729cb0ef3589644e2896645e5dc5ba9c38'],
])

const FORBIDDEN_WORKFLOW_COMMANDS = [
  {
    name: 'cargo',
    pattern: /(?:^|[\s;&|])(?:rustup\s+run\s+\S+\s+)?cargo\s+/m,
    hint: 'Invoke pnpm run rust:build, pnpm run rust:check, or pnpm run setup:rust instead of raw cargo in workflows.',
  },
  {
    name: 'wasm-bindgen',
    pattern: /(?:^|[\s;&|])wasm-bindgen\s+/m,
    hint: 'Invoke pnpm run rust:build instead of raw wasm-bindgen in workflows.',
  },
  {
    name: 'wasm-opt',
    pattern: /(?:^|[\s;&|])wasm-opt\s+/m,
    hint: 'Invoke pnpm run rust:build instead of raw wasm-opt in workflows.',
  },
  {
    name: 'vitest',
    pattern:
      /(?:^|[\s;&|])(?:npx\s+|pnpm\s+exec\s+|node\s+scripts\/run\.mts\s+node_modules\/vitest\/)?vitest(?:\.mjs)?\s+/m,
    hint: 'Invoke pnpm run test, pnpm run test:ci, or pnpm run test:native instead of raw vitest in workflows.',
  },
  {
    name: 'inline-node-heredoc',
    pattern: /\bnode\b[^\n]*--input-type=module\b[^\n]*<<|<<-?\s*['"]?JS['"]?/m,
    hint: 'Move inline Node heredocs into a committed .mts script under scripts/ci/.',
  },
  {
    name: 'raw-git-bootstrap',
    pattern: /(?:^|[\s;&|])git\s+init\b/m,
    hint: 'Use pinned actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd with persist-credentials: false instead of duplicating inline git bootstrap bash.',
  },
  {
    name: 'raw-playwright-deps',
    pattern: /\bplaywright\s+install-deps\b/m,
    hint: 'Use ./.github/actions/setup-chrome-deps instead of duplicating inline Chrome setup bash.',
  },
  {
    name: 'github-env-shell-write',
    pattern: />>\s*["']?\$\{?GITHUB_ENV\}?["']?/m,
    hint: 'Write GITHUB_ENV from a committed .mts script instead of shell redirection (prevents zizmor github-env failures).',
  },
] as const

const UNLABELLED_SHA_RE =
  /^\s*-?\s*uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40})\s*$/gm

const TEMPLATE_INJECTION_RE =
  /\$\{\{\s*(?:github\.event\.(?:issue|pull_request|comment|review|head_commit|commits|workflow_run|discussion)|inputs\.[A-Za-z0-9_-]+|github\.head_ref)/

export function runStepScripts(value: unknown): string[] {
  if (!value || typeof value !== 'object') {
    return []
  }
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'run' && typeof child === 'string'
      ? [child]
      : runStepScripts(child),
  )
}

export function checkForbiddenInlineCommands(source: string, data: unknown) {
  for (const script of runStepScripts(data)) {
    for (const rule of FORBIDDEN_WORKFLOW_COMMANDS) {
      if (rule.pattern.test(script)) {
        throw new Error(
          `${source}: raw inline \`${rule.name}\` invocation is forbidden in workflow/action steps. ${rule.hint}`,
        )
      }
    }
  }
}

export function checkUnlabelledActionSha(source: string, raw: string) {
  for (const match of raw.matchAll(UNLABELLED_SHA_RE)) {
    throw new Error(
      `${source}: pinned action "${match[1]}" is missing a version comment label (e.g. # v6.0.2) [unlabelled-action-sha].`,
    )
  }
}

export function checkWorkflowPermissions(source: string, data: unknown) {
  if (!source.startsWith('.github/workflows/')) {
    return
  }
  const workflow = data as { permissions?: unknown }
  if (workflow.permissions === undefined) {
    throw new Error(
      `${source}: workflow must declare explicit top-level \`permissions:\` (least privilege).`,
    )
  }
  if (workflow.permissions === 'write-all') {
    throw new Error(
      `${source}: top-level \`permissions: write-all\` is forbidden.`,
    )
  }
}

export function checkTemplateInjection(source: string, data: unknown) {
  for (const script of runStepScripts(data)) {
    const hit = TEMPLATE_INJECTION_RE.exec(script)
    if (hit) {
      throw new Error(
        `${source}: untrusted expression "${hit[0]}" interpolated directly in \`run:\`. Pass it via \`env:\` instead.`,
      )
    }
  }
}

export function checkCoverageBranchAgnostic(
  source: string,
  jobs: Record<string, { if?: unknown }> | undefined,
): void {
  if (source !== '.github/workflows/ci-coverage.yml') {
    return
  }
  for (const [jobId, job] of Object.entries(jobs ?? {})) {
    const cond = typeof job?.if === 'string' ? job.if : ''
    if (
      cond.includes('refs/heads/prerelease/3-ts') ||
      cond.includes('refs/heads/prerelease/3-rs')
    ) {
      throw new Error(
        `${source} (job "${jobId}"): shared coverage workflow must be branch-agnostic (do not hardcode a single prerelease branch in \`if:\`).`,
      )
    }
  }
}

export function checkBranchPinConsistency(
  source: string,
  data: unknown,
  root: string,
) {
  if (!source.startsWith('.github/workflows/')) {
    return
  }
  const hasRust = existsSync(path.join(root, 'rust/Cargo.toml'))
  const expectedBranch = hasRust ? 'prerelease/3-rs' : 'prerelease/3-ts'
  const wrongBranch = hasRust ? 'prerelease/3-ts' : 'prerelease/3-rs'
  const workflow = data as {
    on?: {
      push?: { branches?: string[] }
      pull_request?: { branches?: string[] }
    }
    jobs?: Record<string, { if?: unknown }>
  }
  const pushBranches = workflow.on?.push?.branches ?? []
  const prBranches = workflow.on?.pull_request?.branches ?? []
  if (pushBranches.includes(wrongBranch) || prBranches.includes(wrongBranch)) {
    throw new Error(
      `${source}: branch trigger pins "${wrongBranch}" on a ${expectedBranch} checkout.`,
    )
  }
  checkCoverageBranchAgnostic(source, workflow.jobs)
}

export function actionReferences(value: unknown): string[] {
  if (!value || typeof value !== 'object') {
    return []
  }
  return Object.entries(value).flatMap(([key, child]) =>
    key === 'uses' ? [String(child)] : actionReferences(child),
  )
}

export function checkReusableWorkflow(
  root: string,
  source: string,
  reference: string,
  workflows: string,
) {
  if (!reference.startsWith('./.github/workflows/')) {
    return false
  }

  const workflow = path.resolve(root, reference)
  if (
    !workflow.startsWith(workflows) ||
    !existsSync(workflow) ||
    !['.yml', '.yaml'].includes(path.extname(workflow))
  ) {
    throw new Error(
      `${source}: local reusable workflow is missing: ${reference}`,
    )
  }
  const reusable = parse(readFileSync(workflow, 'utf8'))
  if (!Object.hasOwn(reusable.on ?? {}, 'workflow_call')) {
    throw new Error(`${source}: local workflow is not reusable: ${reference}`)
  }
  return true
}

export function checkJobCheckoutSteps(
  source: string,
  jobId: string,
  steps: unknown[],
  pinnedCheckout: string,
) {
  let checkedOut = false
  for (const step of steps) {
    if (!step || typeof step !== 'object') {
      continue
    }
    const uses = (step as { uses?: unknown }).uses
    if (typeof uses !== 'string') {
      continue
    }
    if (uses === pinnedCheckout) {
      const withMap = (step as { with?: Record<string, unknown> }).with
      if (withMap?.['persist-credentials'] !== false) {
        throw new Error(
          `${source} (job "${jobId}"): ${pinnedCheckout} must set persist-credentials: false.`,
        )
      }
      checkedOut = true
      continue
    }
    if (uses.startsWith('./.github/actions/') && !checkedOut) {
      throw new Error(
        `${source} (job "${jobId}"): local action "${uses}" runs before ${pinnedCheckout}. Run actions/checkout before invoking any local ./.github/actions/* action.`,
      )
    }
  }
}

export function checkCheckoutBeforeLocalActions(source: string, data: unknown) {
  if (!source.startsWith('.github/workflows/')) {
    return
  }
  const jobs = (data as { jobs?: Record<string, { steps?: unknown[] }> })?.jobs
  if (!jobs || typeof jobs !== 'object') {
    return
  }
  const pinnedCheckout = `actions/checkout@${PINNED_EXTERNAL_ACTIONS.get('actions/checkout')}`
  for (const [jobId, job] of Object.entries(jobs)) {
    if (job && Array.isArray(job.steps)) {
      checkJobCheckoutSteps(source, jobId, job.steps, pinnedCheckout)
    }
  }
}

export const MAX_WORKFLOW_RUN_LINES = 15

const DIRECT_NODE_SCRIPT_RE = /\bnode\s+(scripts\/[A-Za-z0-9_./-]+\.mts)\b/g

export function checkWorkflowRunLineCap(
  source: string,
  data: unknown,
  maxLines = MAX_WORKFLOW_RUN_LINES,
) {
  for (const script of runStepScripts(data)) {
    const lines = script
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#'))
    if (lines.length > maxLines) {
      throw new Error(
        `${source}: inline \`run:\` block has ${lines.length} non-comment lines (max ${maxLines}). Extract it to a committed script under scripts/ci/.`,
      )
    }
  }
}

export function extractStaticImportsAst(code: string): string[] {
  const specs: string[] = []
  try {
    const ast = parseAst(stripTypeScriptTypes(code), {
      ecmaVersion: 'latest',
      sourceType: 'module',
    }) as unknown as {
      body?: Array<{
        type?: string
        importKind?: string
        exportKind?: string
        source?: { value?: unknown }
      }>
    }
    for (const node of ast.body ?? []) {
      const isValueImport =
        node.type === 'ImportDeclaration' && node.importKind !== 'type'
      const isValueReExport =
        (node.type === 'ExportNamedDeclaration' ||
          node.type === 'ExportAllDeclaration') &&
        node.exportKind !== 'type'
      if (
        (isValueImport || isValueReExport) &&
        typeof node.source?.value === 'string'
      ) {
        specs.push(node.source.value)
      }
    }
  } catch {
    // Fall back to empty if syntax cannot be parsed; typecheck catches syntax errors.
  }
  return specs
}

export function findTransitiveThirdPartyImport(
  root: string,
  entryRel: string,
): { file: string; specifier: string } | undefined {
  const visited = new Set<string>()
  const queue = [path.resolve(root, entryRel)]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current) || !existsSync(current)) {
      continue
    }
    visited.add(current)
    const code = readFileSync(current, 'utf8')
    for (const spec of extractStaticImportsAst(code)) {
      if (spec.startsWith('node:')) {
        continue
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        queue.push(path.resolve(path.dirname(current), spec))
        continue
      }
      return {
        file: normalizePath(path.relative(root, current)),
        specifier: spec,
      }
    }
  }
  return undefined
}

export function checkZeroDepDirectWorkflowScripts(
  root: string,
  source: string,
  data: unknown,
) {
  for (const script of runStepScripts(data)) {
    for (const match of script.matchAll(DIRECT_NODE_SCRIPT_RE)) {
      const relScript = match[1]!
      const hit = findTransitiveThirdPartyImport(root, relScript)
      if (hit) {
        const via = hit.file === relScript ? '' : ` (via ${hit.file})`
        throw new Error(
          `${source}: directly invoked workflow script "${relScript}" statically imports third-party package "${hit.specifier}"${via} (breaks before pnpm install). Use Node built-ins or scripts/lib/cli/arguments.mts.`,
        )
      }
    }
  }
}

export function collectWorkflowActionFindings(
  root: string,
  file: string,
  data: unknown,
  actions: string,
  workflows: string,
  findings: ResultFinding[],
) {
  for (const reference of actionReferences(data)) {
    try {
      if (checkReusableWorkflow(root, file, reference, workflows)) {
        continue
      }
      const [action, revision, ...extra] = reference.split('@')
      if (
        action &&
        revision &&
        !extra.length &&
        PINNED_EXTERNAL_ACTIONS.get(action) === revision
      ) {
        continue
      }
      const directory = path.resolve(root, reference)
      if (
        !reference.startsWith('./.github/actions/') ||
        !directory.startsWith(actions)
      ) {
        findings.push({
          severity: 'error',
          code: 'WORKFLOW_UNPINNED_ACTION',
          file,
          message: `${file}: ${reference} must use a local action or an approved immutable pin.`,
        })
        continue
      }
      if (
        !['action.yml', 'action.yaml'].some(name =>
          existsSync(path.join(directory, name)),
        )
      ) {
        findings.push({
          severity: 'error',
          code: 'WORKFLOW_MISSING_LOCAL_ACTION',
          file,
          message: `${file}: local action is missing: ${reference}`,
        })
      }
    } catch (error) {
      findings.push({
        severity: 'error',
        code: 'WORKFLOW_ACTION_ERROR',
        file,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

export function checkInlineWorkflowsResult(root = REPO_ROOT): CommandResult {
  const startedAt = performance.now()
  const files = globSync('.github/{workflows,actions}/**/*.{yml,yaml}', {
    cwd: root,
  }).toSorted((a, b) => a.localeCompare(b))
  const actions = path.join(root, '.github', 'actions') + path.sep
  const workflows = path.join(root, '.github', 'workflows') + path.sep
  const findings: ResultFinding[] = []
  const runCheck = (file: string, code: string, fn: () => void) => {
    try {
      fn()
    } catch (error) {
      findings.push({
        severity: 'error',
        code,
        file,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  for (const file of files) {
    const raw = readFileSync(path.join(root, file), 'utf8')
    const data = parse(raw)
    runCheck(file, 'WORKFLOW_FORBIDDEN_COMMAND', () =>
      checkForbiddenInlineCommands(file, data),
    )
    runCheck(file, 'WORKFLOW_UNLABELLED_SHA', () =>
      checkUnlabelledActionSha(file, raw),
    )
    runCheck(file, 'WORKFLOW_PERMISSIONS', () =>
      checkWorkflowPermissions(file, data),
    )
    runCheck(file, 'WORKFLOW_TEMPLATE_INJECTION', () =>
      checkTemplateInjection(file, data),
    )
    runCheck(file, 'WORKFLOW_RUN_LINE_CAP', () =>
      checkWorkflowRunLineCap(file, data),
    )
    runCheck(file, 'WORKFLOW_BRANCH_PIN', () =>
      checkBranchPinConsistency(file, data, root),
    )
    runCheck(file, 'WORKFLOW_CHECKOUT_ORDER', () =>
      checkCheckoutBeforeLocalActions(file, data),
    )
    runCheck(file, 'WORKFLOW_DIRECT_SCRIPT_DEP', () =>
      checkZeroDepDirectWorkflowScripts(root, file, data),
    )
    collectWorkflowActionFindings(
      root,
      file,
      data,
      actions,
      workflows,
      findings,
    )
  }
  return createResult({
    command: 'workflows:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { checkedFiles: files.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix the GitHub workflow violations reported above.',
  })
}

export function checkInlineWorkflows(root = REPO_ROOT) {
  const result = checkInlineWorkflowsResult(root)
  if (result.findings.length > 0) {
    throw new Error(result.findings.map(f => f.message).join('\n'))
  }
}
