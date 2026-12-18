import { createHash } from 'node:crypto'
import { globSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseCliArgs as parseArgs } from '../../../lib/cli/arguments.mts'
import { parse } from 'yaml'
import { writeNativeSummaryDocumentation } from '../../../gen/wpt-native-summary.mts'
import { REPO_ROOT } from '../../../lib/paths.mts'
import { isMainModule } from '../../../lib/run-node.mts'
import { nativePins, type NativePins, type NativeReport } from './pool.mts'
import type { classifyPool } from './scope.mts'

type Scope = ReturnType<typeof classifyPool>
export const nativeCachePath = path.join(
  os.tmpdir(),
  'nwsapi-native-wpt-latest.json',
)
const artifactRoot = path.join(REPO_ROOT, 'assets/repo/bench')
const summaryPath = path.join(artifactRoot, 'wpt-native-summary.json')
const supportPath = path.join(artifactRoot, 'wpt-native-support.json')
const categoriesPath = path.join(artifactRoot, 'wpt-native-categories.json')
export const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')

export const INFERENCE_DEPENDENCIES = [
  '@puppeteer/browsers',
  'acorn',
  'css-tree',
  'jsdom',
  'parse5',
] as const

export function inferenceDependencies(
  workspace: {
    catalog: Record<string, string>
  },
  peers: Record<string, string> = {},
) {
  return Object.fromEntries(
    INFERENCE_DEPENDENCIES.map(name => {
      const version = workspace.catalog[name] ?? peers[name]
      if (!version) {
        throw new Error(`Missing native inference dependency: ${name}`)
      }
      return [name, version]
    }),
  )
}

export function inferenceDigest() {
  const files = globSync('scripts/check/wpt/native/*.mts', {
    cwd: REPO_ROOT,
  }).toSorted()
  files.push(
    'scripts/check/wpt/source/inspect.mts',
    'scripts/check/wpt/source/ast.mts',
    'scripts/check/wpt/scope.mts',
    'scripts/check/wpt/inventory.mts',
  )
  const workspace = parse(
    readFileSync(path.join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8'),
  )
  const tools = JSON.parse(
    readFileSync(path.join(REPO_ROOT, '.config/external-tools.json'), 'utf8'),
  )
  const dependencies = JSON.stringify({
    catalog: inferenceDependencies(
      workspace,
      JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
        .peerDependencies,
    ),
    node: tools.tools.node.version,
  })
  return digest(
    files
      .map(
        file => file + '\0' + digest(readFileSync(path.join(REPO_ROOT, file))),
      )
      .join('\n') +
      '\n' +
      dependencies,
  )
}

export function assertFinalized(
  totals: Record<string, number>,
  nativePassing: number,
  selected: number,
) {
  if (
    totals['unresolved'] ||
    Object.keys(totals).some(
      category =>
        ![
          'unresolved',
          'selector-parsing',
          'selector-matching',
          'mixed-selector',
          'rendering',
          'css-values',
          'other-api',
        ].includes(category),
    ) ||
    Object.values(totals).some(
      count => !Number.isSafeInteger(count) || count < 0,
    )
  ) {
    throw new Error(
      'Native support pool is not finalized. Resolve every scope decision before publishing it.',
    )
  }
  if (
    Object.values(totals).reduce((sum, count) => sum + count, 0) !==
    nativePassing
  ) {
    throw new Error(
      'Native classification counts do not cover the passing pool exactly once.',
    )
  }
  const eligible = [
    'selector-parsing',
    'selector-matching',
    'mixed-selector',
  ].reduce((sum, category) => sum + (totals[category] || 0), 0)
  if (!selected || selected !== eligible) {
    throw new Error(
      'Native support cases do not match the eligible category counts.',
    )
  }
}

export function writeNativeContract(
  directory: string,
  scoped: Scope,
  reports: NativeReport[],
  inputFiles = ['plan.json', 'report.json'],
  processes = 4,
) {
  const report = reports[0]!
  const pool = scoped.selected
  assertFinalized(scoped.totals, pool.nativePassing, pool.cases.length)
  const support =
    JSON.stringify({
      browser: pool.browser,
      revision: pool.revision,
      scope: pool.scope,
      cases: pool.cases,
    }) + '\n'
  const categories =
    JSON.stringify({
      browser: pool.browser,
      revision: pool.revision,
      totals: scoped.totals,
      pages: scoped.pages,
    }) + '\n'
  const summary = {
    schema: 1,
    browser: pool.browser,
    revision: pool.revision,
    finalized: true,
    inference: inferenceDigest(),
    durationMs: reports.reduce(
      (sum, run) => sum + run.time_end - run.time_start,
      0,
    ),
    runs: reports.length,
    processes,
    platform: report.run_info.os || 'unknown',
    arch: report.run_info.processor || 'unknown',
    planned: pool.planned + pool.disabled,
    observed: pool.observed,
    disabled: pool.disabled,
    nativePassing: pool.nativePassing,
    selected: pool.cases.length,
    selectedPages: new Set(pool.cases.map(entry => entry.test)).size,
    totals: scoped.totals,
    supportSha256: digest(support),
    categoriesSha256: digest(categories),
    inputs: [...inputFiles, 'discovery.json'].map(file => ({
      file,
      sha256: digest(readFileSync(path.join(directory, file))),
    })),
  }
  writeFileSync(supportPath, support)
  writeFileSync(categoriesPath, categories)
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n')
  writeNativeSummaryDocumentation(summary)
  writeFileSync(
    nativeCachePath,
    JSON.stringify({
      directory,
      browser: pool.browser,
      revision: pool.revision,
    }) + '\n',
  )
  return summary
}

export function checkNativeContract(pins: NativePins = nativePins()) {
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
  if (
    summary.browser !== pins.browser ||
    summary.revision !== pins.revision ||
    summary.inference !== inferenceDigest()
  ) {
    throw new Error(
      'Native support pool is stale. After pin changes, run pnpm run test:wpt:native. After inference changes, rerun saved results with --analyze --directory <directory>.',
    )
  }
  if (
    !summary.finalized ||
    digest(readFileSync(supportPath)) !== summary.supportSha256 ||
    digest(readFileSync(categoriesPath)) !== summary.categoriesSha256
  ) {
    throw new Error(
      'Native support artifacts changed or are incomplete. Regenerate them from the recorded native run.',
    )
  }
  assertFinalized(summary.totals, summary.nativePassing, summary.selected)
  console.log(
    `Native selector contract: ${summary.selected} cases across ${summary.selectedPages} URLs at Chrome ${pins.browser}.`,
  )
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/check/wpt/native/contract.mts [--help]')
  } else {
    const { values } = parseArgs({ options: { check: { type: 'boolean' } } })
    if (!values.check) {
      throw new Error('Usage: native-contract.mts --check')
    }
    checkNativeContract()
  }
}
