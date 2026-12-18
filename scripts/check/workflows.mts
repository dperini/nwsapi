import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import { REPO_ROOT } from '../lib/paths.mts'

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
    hint: 'Use ./.github/actions/repo/setup-chrome-deps instead of duplicating inline Chrome setup bash.',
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

const DIRECT_NODE_SCRIPT_RE = /\bnode\s+(scripts\/[A-Za-z0-9_./-]+\.mts)\b/g
const STATIC_IMPORT_RE =
  /^\s*import\s+(?!type\b)(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/gm

export function checkZeroDepDirectWorkflowScripts(
  root: string,
  source: string,
  data: unknown,
) {
  for (const script of runStepScripts(data)) {
    for (const match of script.matchAll(DIRECT_NODE_SCRIPT_RE)) {
      const relScript = match[1]!
      const fullPath = path.join(root, relScript)
      if (!existsSync(fullPath)) {
        continue
      }
      const code = readFileSync(fullPath, 'utf8')
      for (const imp of code.matchAll(STATIC_IMPORT_RE)) {
        const spec = imp[1]!
        if (
          !spec.startsWith('node:') &&
          !spec.startsWith('./') &&
          !spec.startsWith('../')
        ) {
          throw new Error(
            `${source}: directly invoked workflow script "${relScript}" statically imports third-party package "${spec}" (breaks before pnpm install). Use Node built-ins or scripts/lib/cli/arguments.mts.`,
          )
        }
      }
    }
  }
}

export function checkInlineWorkflows(root = REPO_ROOT) {
  const files = globSync('.github/{workflows,actions}/**/*.{yml,yaml}', {
    cwd: root,
  })
  const actions = path.join(root, '.github', 'actions') + path.sep
  const workflows = path.join(root, '.github', 'workflows') + path.sep
  for (const file of files) {
    const raw = readFileSync(path.join(root, file), 'utf8')
    const data = parse(raw)
    checkForbiddenInlineCommands(file, data)
    checkUnlabelledActionSha(file, raw)
    checkWorkflowPermissions(file, data)
    checkTemplateInjection(file, data)
    checkBranchPinConsistency(file, data, root)
    checkCheckoutBeforeLocalActions(file, data)
    checkZeroDepDirectWorkflowScripts(root, file, data)
    for (const reference of actionReferences(data)) {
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
        throw new Error(
          `${file}: ${reference} must use a local action or an approved immutable pin.`,
        )
      }
      if (
        !['action.yml', 'action.yaml'].some(name =>
          existsSync(path.join(directory, name)),
        )
      ) {
        throw new Error(`${file}: local action is missing: ${reference}`)
      }
    }
  }
}
