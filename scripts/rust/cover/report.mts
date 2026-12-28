import path from 'node:path'
import { normalizePath } from '../../lib/paths.mts'
import type { ResultFinding } from '../../lib/result.mts'

export const RUST_COVERAGE_MINIMUM = 99

export interface RustCoverageMetric {
  count: number
  covered: number
  pct: number
}

export interface RustCoverageTotals {
  lines: RustCoverageMetric
  functions: RustCoverageMetric
  regions: RustCoverageMetric
}

export interface RustCrateCoverageSummary {
  crate: string
  files: number
  lines: RustCoverageMetric
  functions: RustCoverageMetric
  regions: RustCoverageMetric
}

export interface RustFileCoverageEntry {
  filename: string
  summary: {
    lines: { count: number; covered: number; percent: number }
    functions: { count: number; covered: number; percent: number }
    regions: { count: number; covered: number; percent: number }
  }
}

export interface LlvmCovExportPayload {
  data: Array<{
    files: RustFileCoverageEntry[]
    totals: {
      lines: { count: number; covered: number; percent: number }
      functions: { count: number; covered: number; percent: number }
      regions: { count: number; covered: number; percent: number }
    }
  }>
}

export interface RustUncoveredFileEntry {
  file: string
  crate: string
  linesPct: number
  uncoveredLines: number
  totalLines: number
}

interface CrateAccumulator {
  files: number
  linesCount: number
  linesCovered: number
  funcsCount: number
  funcsCovered: number
  regionsCount: number
  regionsCovered: number
}

const CRATE_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['src/', 'nwsapi-has'],
  ['dom/src/', 'nwsapi'],
  ['macros/src/', 'nwsapi-macros'],
  ['node/src/', 'nwsapi-node'],
  ['stream/src/', 'nwsapi-stream'],
  ['stream-wasm/src/', 'nwsapi-stream-wasm'],
  ['wasm/src/', 'nwsapi-wasm'],
]

export function classifyCrateForFile(
  root: string,
  filename: string,
): string | null {
  const rel = normalizePath(path.relative(root, filename))
  if (!rel.startsWith('rust/') || rel.startsWith('rust/target/')) {
    return null
  }
  const rest = rel.slice('rust/'.length)
  for (const [prefix, crateName] of CRATE_PREFIXES) {
    if (rest.startsWith(prefix)) {
      return crateName
    }
  }
  return null
}

export function pct(covered: number, count: number): number {
  if (count === 0) {
    return 100
  }
  return Math.round((covered / count) * 10_000) / 100
}

export function makeMetric(covered: number, count: number): RustCoverageMetric {
  return { count, covered, pct: pct(covered, count) }
}

export function emptyAccumulator(): CrateAccumulator {
  return {
    files: 0,
    linesCount: 0,
    linesCovered: 0,
    funcsCount: 0,
    funcsCovered: 0,
    regionsCount: 0,
    regionsCovered: 0,
  }
}

export function addEntryToAccumulator(
  acc: CrateAccumulator,
  entry: RustFileCoverageEntry,
) {
  acc.files += 1
  acc.linesCount += entry.summary.lines.count
  acc.linesCovered += entry.summary.lines.covered
  acc.funcsCount += entry.summary.functions.count
  acc.funcsCovered += entry.summary.functions.covered
  acc.regionsCount += entry.summary.regions.count
  acc.regionsCovered += entry.summary.regions.covered
}

export function summarizeRustCoverage(
  root: string,
  payload: LlvmCovExportPayload,
  crateFilter?: string | undefined,
): {
  totals: RustCoverageTotals
  crates: RustCrateCoverageSummary[]
  uncoveredFiles: RustUncoveredFileEntry[]
} {
  const files = payload.data[0]?.files ?? []
  const byCrate = new Map<string, CrateAccumulator>()
  const total = emptyAccumulator()
  const uncoveredFiles: RustUncoveredFileEntry[] = []

  for (const entry of files) {
    const crate = classifyCrateForFile(root, entry.filename)
    if (!crate || (crateFilter && crate !== crateFilter)) {
      continue
    }
    const bucket = byCrate.get(crate) ?? emptyAccumulator()
    addEntryToAccumulator(bucket, entry)
    byCrate.set(crate, bucket)
    addEntryToAccumulator(total, entry)

    const uncovered = entry.summary.lines.count - entry.summary.lines.covered
    if (uncovered > 0) {
      uncoveredFiles.push({
        file: normalizePath(path.relative(root, entry.filename)),
        crate,
        linesPct: pct(entry.summary.lines.covered, entry.summary.lines.count),
        uncoveredLines: uncovered,
        totalLines: entry.summary.lines.count,
      })
    }
  }

  const crates: RustCrateCoverageSummary[] = [...byCrate.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([crate, b]) => ({
      crate,
      files: b.files,
      lines: makeMetric(b.linesCovered, b.linesCount),
      functions: makeMetric(b.funcsCovered, b.funcsCount),
      regions: makeMetric(b.regionsCovered, b.regionsCount),
    }))

  uncoveredFiles.sort((a, b) => b.uncoveredLines - a.uncoveredLines)

  return {
    totals: {
      lines: makeMetric(total.linesCovered, total.linesCount),
      functions: makeMetric(total.funcsCovered, total.funcsCount),
      regions: makeMetric(total.regionsCovered, total.regionsCount),
    },
    crates,
    uncoveredFiles,
  }
}

export function evaluateRustCoverageGate(
  totals: RustCoverageTotals,
  crates: readonly RustCrateCoverageSummary[],
  minimum = RUST_COVERAGE_MINIMUM,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  if (totals.lines.count === 0) {
    findings.push({
      severity: 'error',
      code: 'RUST_COVERAGE_EMPTY',
      message: 'No Rust source lines were measured by llvm-cov.',
    })
    return findings
  }
  for (const [label, metric] of [
    ['lines', totals.lines],
    ['functions', totals.functions],
  ] as const) {
    if (metric.pct < minimum) {
      findings.push({
        severity: 'error',
        code: 'RUST_COVERAGE_BELOW_THRESHOLD',
        message: `[coverage] FLAG: Rust total ${label} ${metric.pct}% (${metric.covered}/${metric.count}) is below ${minimum}% gate.`,
      })
    }
  }
  for (const crate of crates) {
    for (const [label, metric] of [
      ['lines', crate.lines],
      ['functions', crate.functions],
    ] as const) {
      if (metric.pct < minimum) {
        findings.push({
          severity: 'warning',
          code: 'RUST_CRATE_COVERAGE_BELOW_THRESHOLD',
          message: `[coverage] FLAG: crate ${crate.crate} ${label} ${metric.pct}% (${metric.covered}/${metric.count}) is below ${minimum}% target.`,
        })
      }
    }
  }
  return findings
}

export interface RustCoverStep {
  label: string
  command: string
  args: string[]
}

export function buildRustCoverSteps(options: {
  channel: string
  rustupBinary?: string | undefined
  crate?: string | undefined
}): RustCoverStep[] {
  const rustup = options.rustupBinary ?? 'rustup'
  const base = [
    'run',
    options.channel,
    'cargo',
    'test',
    '--manifest-path',
    'rust/Cargo.toml',
    '--locked',
  ]
  if (options.crate) {
    const extraFlags =
      options.crate === 'nwsapi-has'
        ? ['--features', 'jit']
        : options.crate === 'nwsapi'
          ? ['--all-features']
          : []
    return [
      {
        label: `Rust coverage tests (${options.crate})`,
        command: rustup,
        args: [
          ...base,
          '-p',
          options.crate,
          ...extraFlags,
          '--message-format=json',
        ],
      },
    ]
  }
  return [
    {
      label: 'Rust coverage tests (workspace)',
      command: rustup,
      args: [...base, '--workspace', '--message-format=json'],
    },
    {
      label: 'Rust coverage tests (nwsapi --all-features)',
      command: rustup,
      args: [
        ...base,
        '-p',
        'nwsapi',
        '--all-features',
        '--message-format=json',
      ],
    },
    {
      label: 'Rust coverage tests (nwsapi-has --features jit)',
      command: rustup,
      args: [
        ...base,
        '-p',
        'nwsapi-has',
        '--features',
        'jit',
        '--message-format=json',
      ],
    },
  ]
}

export function extractTestExecutables(cargoJsonStdout: string): string[] {
  const binaries = new Set<string>()
  for (const line of cargoJsonStdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) {
      continue
    }
    try {
      const msg = JSON.parse(trimmed) as {
        reason?: string
        executable?: string | null
        filenames?: string[]
        target?: { kind?: string[] }
        profile?: { test?: boolean }
      }
      if (msg.reason === 'compiler-artifact') {
        if (
          msg.profile?.test &&
          typeof msg.executable === 'string' &&
          msg.executable.length > 0
        ) {
          binaries.add(msg.executable)
        } else if (
          msg.target?.kind?.includes('proc-macro') &&
          Array.isArray(msg.filenames)
        ) {
          for (const f of msg.filenames) {
            if (/\.(?:dylib|so|dll)$/iu.test(f)) {
              binaries.add(f)
            }
          }
        }
      }
    } catch {
      continue
    }
  }
  return [...binaries]
}

export function emitRustCoverageSummary(
  summary: ReturnType<typeof summarizeRustCoverage>,
  findings: readonly ResultFinding[],
  minimum: number,
  emit: (line: string) => void,
) {
  for (const crate of summary.crates) {
    const flagged = crate.lines.pct < minimum || crate.functions.pct < minimum
    const flagText = flagged ? ` [FLAG < ${minimum}%]` : ''
    emit(
      `  ${crate.crate.padEnd(20)} lines ${crate.lines.pct.toFixed(2)}% (${crate.lines.covered}/${crate.lines.count})  funcs ${crate.functions.pct.toFixed(2)}%${flagText}`,
    )
  }
  emit(
    `Rust total: lines ${summary.totals.lines.pct.toFixed(2)}% (${summary.totals.lines.covered}/${summary.totals.lines.count}), functions ${summary.totals.functions.pct.toFixed(2)}%, regions ${summary.totals.regions.pct.toFixed(2)}% (gate >= ${minimum}%)`,
  )
  for (const finding of findings) {
    emit(finding.message)
  }
}
