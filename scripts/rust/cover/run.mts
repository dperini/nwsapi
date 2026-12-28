import { spawnSync } from 'node:child_process'
import {
  existsSync,
  globSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  type ResultArtifact,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  commandOnPath,
  readRustToolchainChannel,
  resolveRustBinary,
} from '../../setup/rust/toolchain.mts'
import { mergeRustflags } from '../pipeline.mts'
import {
  buildRustCoverSteps,
  classifyCrateForFile,
  emitRustCoverageSummary,
  evaluateRustCoverageGate,
  extractTestExecutables,
  pct,
  RUST_COVERAGE_MINIMUM,
  summarizeRustCoverage,
  type LlvmCovExportPayload,
  type RustCoverageTotals,
  type RustCoverStep,
  type RustCrateCoverageSummary,
} from './report.mts'

export {
  buildRustCoverSteps,
  classifyCrateForFile,
  emitRustCoverageSummary,
  evaluateRustCoverageGate,
  extractTestExecutables,
  pct,
  RUST_COVERAGE_MINIMUM,
  summarizeRustCoverage,
  type LlvmCovExportPayload,
  type RustCoverageTotals,
  type RustCoverStep,
  type RustCrateCoverageSummary,
}

export const commandMeta = {
  name: 'rust:cover',
  category: 'rust',
  description:
    'Measure Rust workspace code coverage with LLVM source-based instrumentation and enforce the 99% gate.',
  dryRun: true,
} as const

export interface RustLlvmTools {
  channel: string
  sysroot: string
  host: string
  llvmProfdata: string
  llvmCov: string
}

export interface RustCoverExecOutcome {
  status: number | null
  stdout: string
  stderr: string
}

export type RustCoverRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
) => RustCoverExecOutcome

export function defaultRunCoverCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): RustCoverExecOutcome {
  const res = spawnSync(command, [...args], {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

export function resolveRustupBinary(
  commandExists: (cmd: string) => boolean = commandOnPath,
): string {
  return resolveRustBinary('rustup', commandExists)
}

export function resolveRustLlvmTools(
  root: string,
  options: {
    channel?: string | undefined
    run?: RustCoverRunner | undefined
    exists?: ((p: string) => boolean) | undefined
    rustupBinary?: string | undefined
    platform?: NodeJS.Platform | undefined
  } = {},
): { tools?: RustLlvmTools; error?: string } {
  const channel = options.channel ?? readRustToolchainChannel(root)
  const run = options.run ?? defaultRunCoverCommand
  const exists = options.exists ?? existsSync
  const rustup = options.rustupBinary ?? resolveRustupBinary()
  const platform = options.platform ?? process.platform
  const sysrootRes = run(
    rustup,
    ['run', channel, 'rustc', '--print', 'sysroot'],
    root,
  )
  if (sysrootRes.status !== 0 || !sysrootRes.stdout.trim()) {
    return {
      error: `Unable to locate rustc sysroot for toolchain ${channel}.`,
    }
  }
  const sysroot = sysrootRes.stdout.trim()
  const vvRes = run(rustup, ['run', channel, 'rustc', '-vV'], root)
  const hostMatch = /^host:\s*(\S+)/m.exec(vvRes.stdout)
  if (vvRes.status !== 0 || !hostMatch?.[1]) {
    return {
      error: `Unable to detect rustc host target for toolchain ${channel}.`,
    }
  }
  const host = hostMatch[1]
  const suffix = platform === 'win32' ? '.exe' : ''
  const binDir = path.join(sysroot, 'lib', 'rustlib', host, 'bin')
  const llvmProfdata = path.join(binDir, `llvm-profdata${suffix}`)
  const llvmCov = path.join(binDir, `llvm-cov${suffix}`)
  if (!exists(llvmProfdata) || !exists(llvmCov)) {
    return {
      error: `Missing llvm-cov/llvm-profdata in ${binDir}. Run: rustup component add llvm-tools --toolchain ${channel}`,
    }
  }
  return {
    tools: { channel, sysroot, host, llvmProfdata, llvmCov },
  }
}

export function makeCoverFailure(
  startedAt: number,
  code: string,
  messageText: string,
  nextAction: string,
) {
  const findings: ResultFinding[] = [
    { severity: 'error', code, message: messageText },
  ]
  return createResult({
    command: 'rust:cover',
    status: 'failed',
    startedAt,
    findings,
    nextAction,
  })
}

export function executeInstrumentedTests(
  root: string,
  steps: readonly RustCoverStep[],
  targetDir: string,
  profDir: string,
  run: RustCoverRunner,
  emit: (line: string) => void,
): { binaries: string[]; error?: string } {
  rmSync(profDir, { recursive: true, force: true })
  mkdirSync(profDir, { recursive: true })
  const macroTestPath = path.join(root, 'rust/macros/tests/selector_macro.rs')
  if (existsSync(macroTestPath)) {
    const now = new Date()
    utimesSync(macroTestPath, now, now)
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CARGO_TARGET_DIR: targetDir,
    RUSTFLAGS: mergeRustflags(
      process.env['RUSTFLAGS'],
      '-C instrument-coverage',
    ),
    LLVM_PROFILE_FILE: path.join(profDir, 'nwsapi-%p-%m.profraw'),
  }
  const binaries = new Set<string>()
  for (const step of steps) {
    emit(`[rust:cover] ${step.label}`)
    const outcome = run(step.command, step.args, root, env)
    for (const bin of extractTestExecutables(outcome.stdout)) {
      binaries.add(bin)
    }
    if (outcome.status !== 0) {
      const detail = (outcome.stderr || outcome.stdout).trim().slice(-2000)
      return {
        binaries: [],
        error: `${step.label} failed with exit code ${outcome.status ?? 1}.${detail ? `\n${detail}` : ''}`,
      }
    }
  }
  return { binaries: [...binaries].toSorted() }
}

export function exportLlvmCoverage(
  root: string,
  tools: RustLlvmTools,
  covDir: string,
  profDir: string,
  binaries: readonly string[],
  run: RustCoverRunner,
): { payload?: LlvmCovExportPayload; code?: string; error?: string } {
  const profrawFiles = globSync('*.profraw', { cwd: profDir }).map(file =>
    path.join(profDir, file),
  )
  if (profrawFiles.length === 0 || binaries.length === 0) {
    return {
      code: 'RUST_COVER_NO_PROFILES',
      error: `Expected instrumented binaries (${binaries.length}) and .profraw files (${profrawFiles.length}).`,
    }
  }
  const profdataPath = path.join(covDir, 'nwsapi.profdata')
  const mergeRes = run(
    tools.llvmProfdata,
    ['merge', '-sparse', ...profrawFiles, '-o', profdataPath],
    root,
  )
  if (mergeRes.status !== 0) {
    return {
      code: 'RUST_LLVM_PROFDATA_FAILED',
      error: `llvm-profdata merge failed: ${mergeRes.stderr.trim()}`,
    }
  }
  const objectArgs = binaries.flatMap(bin => ['--object', bin])
  const exportRes = run(
    tools.llvmCov,
    [
      'export',
      '--summary-only',
      `--instr-profile=${profdataPath}`,
      '--ignore-filename-regex=(/\\.cargo/|/\\.rustup/|/rustc/|/tests/)',
      ...objectArgs,
    ],
    root,
  )
  if (exportRes.status !== 0 || !exportRes.stdout.trim()) {
    return {
      code: 'RUST_LLVM_COV_FAILED',
      error: `llvm-cov export failed: ${exportRes.stderr.trim()}`,
    }
  }
  try {
    return { payload: JSON.parse(exportRes.stdout) as LlvmCovExportPayload }
  } catch {
    return {
      code: 'RUST_LLVM_COV_FAILED',
      error: 'llvm-cov export produced invalid JSON output.',
    }
  }
}

export function writeAndFinishCoverReport(
  root: string,
  channel: string,
  minimum: number,
  summaryRel: string,
  startedAt: number,
  payload: LlvmCovExportPayload,
  emit: (line: string) => void,
  crateFilter?: string | undefined,
) {
  const summary = summarizeRustCoverage(root, payload, crateFilter)
  const findings = evaluateRustCoverageGate(
    summary.totals,
    summary.crates,
    minimum,
  )
  const passed = !findings.some(f => f.severity === 'error')
  const reportData = {
    schemaVersion: 1,
    channel,
    minimum,
    totals: summary.totals,
    crates: summary.crates,
    uncoveredFiles: summary.uncoveredFiles,
  }
  const summaryPath = path.join(root, summaryRel)
  mkdirSync(path.dirname(summaryPath), { recursive: true })
  writeFileSync(summaryPath, JSON.stringify(reportData, null, 2) + '\n')
  emitRustCoverageSummary(summary, findings, minimum, emit)
  const artifacts: ResultArtifact[] = [{ path: summaryRel, kind: 'report' }]
  return createResult({
    command: 'rust:cover',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    artifacts,
    data: reportData,
    nextAction: passed
      ? null
      : `Increase Rust coverage to >= ${minimum}% (see ${summaryRel}).`,
  })
}

export function runRustCover(options: {
  root?: string | undefined
  crate?: string | undefined
  minimum?: number | undefined
  dryRun?: boolean | undefined
  quiet?: boolean | undefined
  run?: RustCoverRunner | undefined
  log?: ((line: string) => void) | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const minimum = options.minimum ?? RUST_COVERAGE_MINIMUM
  const channel = readRustToolchainChannel(root)
  const rustup = resolveRustupBinary()
  const steps = buildRustCoverSteps({
    channel,
    rustupBinary: rustup,
    crate: options.crate,
  })
  const covDir = path.join(root, 'coverage', 'rust')
  const profDir = path.join(covDir, 'profraw')
  const targetDir = path.join(root, 'rust', 'target', 'llvm-cov')
  const summaryRel = 'coverage/rust/summary.json'

  if (options.dryRun) {
    return createResult({
      command: 'rust:cover',
      status: 'preview',
      startedAt,
      data: {
        channel,
        minimum,
        crate: options.crate ?? 'all',
        targetDir: normalizePath(path.relative(root, targetDir)),
        summaryPath: summaryRel,
        steps: steps.map(s => ({
          label: s.label,
          command: [s.command, ...s.args],
        })),
      },
      nextAction: 'pnpm run rust:cover',
    })
  }

  const run = options.run ?? defaultRunCoverCommand
  const emit = options.quiet ? () => {} : (options.log ?? console.log)
  const resolved = resolveRustLlvmTools(root, {
    channel,
    run,
    rustupBinary: rustup,
  })
  if (!resolved.tools) {
    return makeCoverFailure(
      startedAt,
      'RUST_LLVM_TOOLS_MISSING',
      resolved.error!,
      `rustup component add llvm-tools --toolchain ${channel}`,
    )
  }

  const testRun = executeInstrumentedTests(
    root,
    steps,
    targetDir,
    profDir,
    run,
    emit,
  )
  if (testRun.error) {
    return makeCoverFailure(
      startedAt,
      'RUST_COVER_TEST_FAILED',
      testRun.error,
      'Fix failing Rust tests and rerun pnpm run rust:cover.',
    )
  }

  const exported = exportLlvmCoverage(
    root,
    resolved.tools,
    covDir,
    profDir,
    testRun.binaries,
    run,
  )
  if (!exported.payload) {
    return makeCoverFailure(
      startedAt,
      exported.code!,
      exported.error!,
      'Inspect llvm-cov output and rerun pnpm run rust:cover.',
    )
  }
  return writeAndFinishCoverReport(
    root,
    channel,
    minimum,
    summaryRel,
    startedAt,
    exported.payload,
    emit,
    options.crate,
  )
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:cover',
      brief: message`Measure Rust workspace coverage with LLVM instrumentation and enforce the 99% gate.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        crate: optional(option('--crate', '-p', string())),
        min: withDefault(
          option('--min', integer({ min: 0, max: 100 })),
          RUST_COVERAGE_MINIMUM,
        ),
      },
      extraOptions: ['--crate', '-p', '--min'],
    },
    args,
    values =>
      runRustCover({
        root,
        crate: values.crate,
        minimum: values.min,
        dryRun: values.dryRun,
        quiet: values.json,
        log,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
