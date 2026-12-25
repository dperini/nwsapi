import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import path from 'node:path'

import { isMainModule, runNode } from '../lib/run-node.mts'
import { normalizePath, REPO_ROOT } from '../lib/paths.mts'
import { runBudgeted, testBudget } from '../lib/test-budget.mts'
import { UNIT_CI_SHARD_COUNT } from './shard/report.mts'

export interface CiTestPlan {
  browser: boolean
  fullNode: boolean
  fuzz: boolean
  node: boolean
  package: boolean
  rust: boolean
  upstream: boolean
  relatedFiles: string[]
  testFiles: string[]
}

const TEST_FILE_RE = /^test\/repo\/(unit|integration)\/.*\.test\.mts$/

// Every lane schedules on the shared drivers, plus its own triggers.
export function laneChanged(
  normalized: string[],
  shared: boolean,
  match: (file: string) => boolean,
) {
  return shared || normalized.some(match)
}

export function planCiTests(files: readonly string[]): CiTestPlan {
  const normalized = files.map(normalizePath)
  const sourceChanged = normalized.some(file => file.startsWith('src/'))
  const dependencyChanged = normalized.some(file =>
    [
      'package.json',
      'package-lock.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ].includes(file),
  )
  const workflowChanged = normalized.some(
    file => file.startsWith('.github/') || file.startsWith('scripts/ci/'),
  )
  const shared = workflowChanged || sourceChanged || dependencyChanged
  const testInfrastructureChanged = normalized.some(
    file =>
      file === 'scripts/test.mts' ||
      file.startsWith('scripts/test/') ||
      file.startsWith('.config/repo/vitest') ||
      file.startsWith('.config/playwright') ||
      file === '.config/state-pseudos.config.mts',
  )
  const fullNode =
    shared || testInfrastructureChanged || nodeTestDriverChanged(normalized)
  const testFiles = normalized.filter(file => TEST_FILE_RE.test(file))
  const relatedFiles = normalized.filter(
    file =>
      (file.startsWith('scripts/') ||
        file.startsWith('test/repo/unit/') ||
        file.startsWith('test/repo/integration/')) &&
      (file.endsWith('.mts') || file.endsWith('.js')) &&
      !TEST_FILE_RE.test(file),
  )
  const node = fullNode || testFiles.length > 0 || relatedFiles.length > 0
  const browser = laneChanged(
    normalized,
    shared,
    file =>
      file.startsWith('test/repo/e2e/') ||
      file.startsWith('.config/playwright') ||
      file === '.config/state-pseudos.config.mts' ||
      file === 'scripts/browser.mts',
  )
  const packageTest = laneChanged(
    normalized,
    shared,
    file =>
      file.startsWith('scripts/build/') ||
      file === 'scripts/node.mts' ||
      file.startsWith('scripts/setup/') ||
      file === 'scripts/external-tools.mts' ||
      file === '.config/external-tools.json' ||
      file === '.config/node-interop.json' ||
      file === 'test/repo/e2e/jsdom-adapter-package.mts' ||
      file === 'test/repo/e2e/fixture/node-interop.mts',
  )
  const fuzz = laneChanged(
    normalized,
    shared,
    file => file.startsWith('test/repo/fuzz/') || file === 'scripts/fuzz.mts',
  )
  const rust = laneChanged(
    normalized,
    shared,
    file =>
      file.startsWith('rust/') ||
      file === 'rust-toolchain.toml' ||
      file.startsWith('scripts/rust/') ||
      file.startsWith('scripts/setup/rust/') ||
      file.startsWith('test/repo/integration/native-'),
  )
  const upstream = laneChanged(
    normalized,
    shared,
    file =>
      file.startsWith('test/repo/e2e/upstream/') ||
      file.startsWith('scripts/check/wpt/') ||
      file.startsWith('.config/playwright') ||
      file.startsWith('upstream/'),
  )
  return {
    browser,
    fullNode,
    fuzz,
    node,
    package: packageTest,
    relatedFiles,
    rust,
    testFiles,
    upstream,
  }
}

export function nodeTestDriverChanged(files: string[]) {
  return files.some(
    file =>
      file.startsWith('scripts/lib/') ||
      file === 'scripts/run.mts' ||
      file.startsWith('scripts/setup/') ||
      file.startsWith('scripts/build/') ||
      file.startsWith('scripts/review/') ||
      file === 'scripts/node.mts' ||
      file === 'scripts/external-tools.mts',
  )
}

export function gitLines(args: string[]): string[] {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter(Boolean)
}

export function comparisonBase(): string | undefined {
  const baseFlag = process.argv.indexOf('--base')
  if (baseFlag !== -1) {
    return process.argv[baseFlag + 1]
  }
  if (process.env['GITHUB_BASE_REF']) {
    return `origin/${process.env['GITHUB_BASE_REF']}`
  }
  const before = process.env['GITHUB_EVENT_BEFORE']
  if (before && !/^0+$/.test(before)) {
    return before
  }
  return process.env['CI'] ? undefined : 'HEAD^'
}

export function changedFiles(): { files: string[]; reliable: boolean } {
  const base = comparisonBase()
  if (!base) {
    return { files: [], reliable: false }
  }
  try {
    const mergeBase = gitLines(['merge-base', base, 'HEAD'])[0]
    if (!mergeBase) {
      return { files: [], reliable: false }
    }
    return {
      files: gitLines([
        'diff',
        '--name-only',
        '--diff-filter=ACMR',
        `${mergeBase}...HEAD`,
      ]),
      reliable: true,
    }
  } catch {
    return { files: [], reliable: false }
  }
}

export function completePlan(): CiTestPlan {
  return {
    browser: true,
    fullNode: true,
    fuzz: true,
    node: true,
    package: true,
    relatedFiles: [],
    rust: true,
    testFiles: [],
    upstream: true,
  }
}

export function writeGithubPlan(plan: CiTestPlan): void {
  const output = process.env['GITHUB_OUTPUT']
  if (!output) {
    throw new Error('GITHUB_OUTPUT is required with --github-output')
  }
  appendFileSync(
    output,
    `${(['browser', 'fuzz', 'node', 'package', 'rust', 'upstream'] as const)
      .map(key => `${key}=${String(plan[key])}`)
      .concat([
        `fullNode=${String(plan.fullNode)}`,
        `unitShardCount=${UNIT_CI_SHARD_COUNT}`,
        `unitShards=${JSON.stringify(
          plan.fullNode
            ? Array.from(
                { length: UNIT_CI_SHARD_COUNT },
                (_, index) => index + 1,
              )
            : [0],
        )}`,
      ])
      .join('\n')}\n`,
  )
}

export async function runNodePlan(plan: CiTestPlan): Promise<void> {
  const integrationOnly = process.argv.includes('--integration-only')
  if (!plan.node && !(plan.rust && !integrationOnly)) {
    console.log('No Node or Rust tests are affected by this change.')
    return
  }
  if (plan.node) {
    runNode(path.join(REPO_ROOT, 'scripts/build/run.mts'))
    const testScript = path.join(REPO_ROOT, 'scripts/test.mts')
    if (plan.fullNode) {
      if (!integrationOnly) {
        const buildReady = process.env['NWSAPI_TEST_BUILD_READY']
        process.env['NWSAPI_TEST_BUILD_READY'] = '1'
        try {
          runNode(path.join(REPO_ROOT, 'scripts/review/unit.mts'))
        } finally {
          if (buildReady === undefined) {
            delete process.env['NWSAPI_TEST_BUILD_READY']
          } else {
            process.env['NWSAPI_TEST_BUILD_READY'] = buildReady
          }
        }
      }
      runNode(testScript, ['integration', '--ci-isolate-clean-checkout'])
      return
    }
    const unitFiles = plan.testFiles.filter(file =>
      file.startsWith('test/repo/unit/'),
    )
    const integrationFiles = plan.testFiles.filter(file =>
      file.startsWith('test/repo/integration/'),
    )
    if (unitFiles.length > 0) {
      runNode(testScript, ['unit', ...unitFiles])
    }
    if (integrationFiles.length > 0) {
      runNode(testScript, ['integration', ...integrationFiles])
    }
    await runRelatedTests(plan.relatedFiles)
  }
  if (plan.rust && !integrationOnly) {
    runNode(path.join(REPO_ROOT, 'scripts/rust/check.mts'))
    runNode(path.join(REPO_ROOT, 'scripts/rust/test-native.mts'))
  }
}

export async function main(): Promise<void> {
  const changed = changedFiles()
  const plan = changed.reliable ? planCiTests(changed.files) : completePlan()
  if (process.argv.includes('--plan')) {
    console.log(JSON.stringify(plan, null, 2))
    return
  }
  if (process.argv.includes('--github-output')) {
    writeGithubPlan(plan)
    console.log(`CI test plan: ${JSON.stringify(plan)}`)
    return
  }
  await runNodePlan(plan)
}

export async function runRelatedTests(files: string[]) {
  if (files.length === 0) {
    return
  }
  const tiers = ['unit', 'integration'] as const
  for (const tier of tiers) {
    const code = await runBudgeted(
      [
        'node_modules/vitest/vitest.mjs',
        'related',
        ...files,
        '--run',
        '--passWithNoTests',
        '--config',
        '.config/repo/vitest.config.mts',
      ],
      testBudget(tier, false),
      `related ${tier}`,
      { ...process.env, NWSAPI_TEST_TIER: tier },
    )
    if (code !== 0) {
      process.exitCode = code
      return
    }
  }
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      'Usage: pnpm run test:ci [--github-output] [--integration-only]',
    )
  } else {
    await main()
  }
}
