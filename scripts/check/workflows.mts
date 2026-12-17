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
] as const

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
  if (!source.startsWith('.github/workflows/')) {
    return
  }
  for (const script of runStepScripts(data)) {
    for (const rule of FORBIDDEN_WORKFLOW_COMMANDS) {
      if (rule.pattern.test(script)) {
        throw new Error(
          `${source}: raw inline \`${rule.name}\` invocation is forbidden in workflow steps. ${rule.hint}`,
        )
      }
    }
  }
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

export function checkInlineWorkflows(root = REPO_ROOT) {
  const files = globSync('.github/{workflows,actions}/**/*.{yml,yaml}', {
    cwd: root,
  })
  const actions = path.join(root, '.github', 'actions') + path.sep
  const workflows = path.join(root, '.github', 'workflows') + path.sep
  for (const file of files) {
    const data = parse(readFileSync(path.join(root, file), 'utf8'))
    checkForbiddenInlineCommands(file, data)
    checkCheckoutBeforeLocalActions(file, data)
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
