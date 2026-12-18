import { spawnSync } from 'node:child_process'
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { computeExecutablePath } from '@puppeteer/browsers'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { browserInstallOptions } from '../browser.mts'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { normalizePath, REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { executeRustBuild } from './build.mts'
import {
  isArtifactStale,
  newestRustSourceMtimeMs,
  readRustBudgets,
} from './pipeline.mts'

export interface NativeTestEnvironment {
  NWSAPI_NODE_ADDON: string
  NWSAPI_WASM_DIR: string
  NWSAPI_STREAM_WASM_DIR: string
  NWSAPI_NATIVE_REQUIRED: '1'
  NWSAPI_CHROMIUM?: string | undefined
}

export function isExecutableFile(candidate: string): boolean {
  return Boolean(statSync(candidate, { throwIfNoEntry: false })?.isFile())
}

export function discoverChromiumExecutable(): string | undefined {
  const fromEnv = process.env['NWSAPI_CHROMIUM']
  if (fromEnv && isExecutableFile(fromEnv)) {
    return fromEnv
  }
  const pinned = computeExecutablePath(browserInstallOptions)
  if (isExecutableFile(pinned)) {
    return pinned
  }
  const macChrome =
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (isExecutableFile(macChrome)) {
    return macChrome
  }
  return undefined
}

export function collectNativeTestFiles(root = REPO_ROOT): string[] {
  return globSync('test/repo/integration/native-*.test.mts', { cwd: root })
    .map(normalizePath)
    .toSorted((left, right) => left.localeCompare(right))
}

export function buildNativeTestEnv(root = REPO_ROOT): NativeTestEnvironment {
  const budgets = readRustBudgets(root)
  const chromium = discoverChromiumExecutable()
  return {
    NWSAPI_NODE_ADDON: path.join(root, budgets.targets.node.artifact),
    NWSAPI_WASM_DIR: path.join(root, budgets.targets.wasm.outDir),
    NWSAPI_STREAM_WASM_DIR: path.join(root, budgets.targets.streamWasm.outDir),
    NWSAPI_NATIVE_REQUIRED: '1',
    ...(chromium ? { NWSAPI_CHROMIUM: chromium } : {}),
  }
}

export function missingNativeArtifacts(root = REPO_ROOT): string[] {
  const budgets = readRustBudgets(root)
  const required = [
    budgets.targets.node.artifact,
    budgets.targets.wasm.artifact,
    budgets.targets.streamWasm.artifact,
    'dist/nwsapi.js',
    'dist/adapter/dom-selector.js',
  ]
  return required.filter(rel => !existsSync(path.join(root, rel)))
}

export function staleRustArtifacts(root = REPO_ROOT): string[] {
  const budgets = readRustBudgets(root)
  const newestSourceMs = newestRustSourceMtimeMs(root)
  const rustArtifacts = [
    budgets.targets.node.artifact,
    budgets.targets.wasm.artifact,
    budgets.targets.streamWasm.artifact,
  ]
  return rustArtifacts.filter(rel =>
    isArtifactStale(path.join(root, rel), newestSourceMs),
  )
}

export function ensureNativeArtifactsBuilt(
  root: string,
  rebuild: boolean,
  quiet: boolean,
): ResultFinding[] {
  const missing = missingNativeArtifacts(root)
  const stale = staleRustArtifacts(root)
  const needsRust =
    rebuild ||
    stale.length > 0 ||
    missing.some(
      file =>
        !file.startsWith('dist/nwsapi.js') && !file.startsWith('dist/adapter/'),
    )
  if (needsRust) {
    const build = executeRustBuild({ root, target: 'all', quiet })
    if (build.status === 'failed') {
      return build.findings
    }
  }
  const needsJs =
    !existsSync(path.join(root, 'dist/nwsapi.js')) ||
    !existsSync(path.join(root, 'dist/adapter/dom-selector.js'))
  if (needsJs) {
    const jsBuild = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/run.mts'), 'scripts/build/run.mts'],
      { cwd: root, env: process.env, stdio: quiet ? 'pipe' : 'inherit' },
    )
    if (jsBuild.status !== 0) {
      return [
        {
          severity: 'error',
          code: 'JS_BUILD_FAILED',
          message:
            'pnpm run build failed before running native integration tests.',
        },
      ]
    }
  }
  return []
}

export function readVitestSummary(reportFile: string, suiteCount: number) {
  const defaults = {
    numTotalTestSuites: suiteCount,
    numTotalTests: 0,
    numPassedTests: 0,
    numFailedTests: 0,
    numPendingTests: 0,
  }
  if (!existsSync(reportFile)) {
    return defaults
  }
  const report = JSON.parse(readFileSync(reportFile, 'utf8')) as Partial<
    typeof defaults
  >
  return {
    numTotalTestSuites: report.numTotalTestSuites ?? suiteCount,
    numTotalTests: report.numTotalTests ?? 0,
    numPassedTests: report.numPassedTests ?? 0,
    numFailedTests: report.numFailedTests ?? 0,
    numPendingTests: report.numPendingTests ?? 0,
  }
}

export function runNativeTests(
  options: {
    root?: string | undefined
    rebuild?: boolean | undefined
    dryRun?: boolean | undefined
    quiet?: boolean | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const testFiles = collectNativeTestFiles(root)
  const envVars = buildNativeTestEnv(root)
  if (options.dryRun) {
    return createResult({
      command: 'test:native',
      status: 'preview',
      startedAt,
      data: { suiteCount: testFiles.length, testFiles, env: envVars },
      nextAction: 'pnpm run test:native',
    })
  }
  const buildFindings = ensureNativeArtifactsBuilt(
    root,
    Boolean(options.rebuild),
    Boolean(options.quiet),
  )
  if (buildFindings.length > 0) {
    return createResult({
      command: 'test:native',
      status: 'failed',
      startedAt,
      findings: buildFindings,
      nextAction:
        'Fix pnpm run rust:build and pnpm run build before rerunning pnpm run test:native.',
    })
  }
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-native-test-'))
  const reportFile = path.join(tempDir, 'vitest.json')
  try {
    const env = { ...process.env, ...envVars }
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, 'node_modules/vitest/vitest.mjs'),
        'run',
        '--config',
        '.config/repo/vitest.config.mts',
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${reportFile}`,
        ...testFiles,
      ],
      {
        cwd: root,
        env,
        stdio: options.quiet ? 'pipe' : 'inherit',
      },
    )
    const findings: ResultFinding[] = []
    const summary = readVitestSummary(reportFile, testFiles.length)
    if (result.status !== 0) {
      findings.push({
        severity: 'error',
        code: 'NATIVE_TESTS_FAILED',
        message: `Native integration test run failed with exit code ${result.status ?? 1}.`,
      })
    }
    if (summary.numPendingTests > 0) {
      findings.push({
        severity: 'error',
        code: 'NATIVE_TESTS_SKIPPED',
        message: `Fail-closed violation: ${summary.numPendingTests} native test(s) were skipped.`,
      })
    }
    return createResult({
      command: 'test:native',
      status: findings.length === 0 ? 'passed' : 'failed',
      startedAt,
      findings,
      data: { suiteCount: testFiles.length, summary },
      nextAction:
        findings.length === 0
          ? null
          : 'Inspect failing or skipped native integration suites above.',
    })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      rebuild: withDefault(flag('--rebuild'), false),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'test:native',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Build/verify Rust artifacts and run all native-*.test.mts integration suites fail-closed (0 skipped).`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = runNativeTests({
    root,
    rebuild: values.rebuild,
    dryRun: values.dryRun,
    quiet: values.json,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
