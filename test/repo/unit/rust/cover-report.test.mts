import path from 'node:path'
import { expect, test } from 'vitest'
import { COMMAND_REDIRECT_RULES } from '../../../../scripts/codify/hooks/rules.mts'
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
} from '../../../../scripts/rust/cover/report.mts'

test('buildRustCoverSteps plans workspace and crate-scoped test runs', () => {
  const all = buildRustCoverSteps({ channel: '1.100.1' })
  expect(all).toHaveLength(3)
  expect(all[0]!.args).toContain('--workspace')
  expect(all[1]!.args).toContain('--all-features')
  expect(all[2]!.args).toContain('jit')

  const single = buildRustCoverSteps({
    channel: '1.100.1',
    crate: 'nwsapi-stream',
  })
  expect(single).toHaveLength(1)
  expect(single[0]!.args).toContain('nwsapi-stream')
})

test('extractTestExecutables parses cargo JSON compiler-artifact executables and ignores malformed lines', () => {
  const stdout = [
    'not json',
    '{invalid-json',
    JSON.stringify({
      reason: 'compiler-artifact',
      profile: { test: false },
      executable: '/ignore',
    }),
    JSON.stringify({
      reason: 'compiler-artifact',
      profile: { test: true },
      executable: '/bin/test_a',
    }),
    JSON.stringify({
      reason: 'compiler-artifact',
      profile: { test: true },
      executable: '/bin/test_a',
    }),
    JSON.stringify({
      reason: 'compiler-artifact',
      profile: { test: true },
      executable: '/bin/test_b',
    }),
    JSON.stringify({ reason: 'build-finished', success: true }),
  ].join('\n')
  expect(extractTestExecutables(stdout)).toEqual(['/bin/test_a', '/bin/test_b'])
})

test('classifyCrateForFile maps all 7 workspace crates and excludes target/external files', () => {
  const root = '/repo'
  expect(classifyCrateForFile(root, '/repo/rust/src/lib.rs')).toBe('nwsapi-has')
  expect(classifyCrateForFile(root, '/repo/rust/dom/src/lib.rs')).toBe('nwsapi')
  expect(classifyCrateForFile(root, '/repo/rust/macros/src/lib.rs')).toBe(
    'nwsapi-macros',
  )
  expect(classifyCrateForFile(root, '/repo/rust/node/src/lib.rs')).toBe(
    'nwsapi-node',
  )
  expect(classifyCrateForFile(root, '/repo/rust/stream/src/lib.rs')).toBe(
    'nwsapi-stream',
  )
  expect(classifyCrateForFile(root, '/repo/rust/stream-wasm/src/lib.rs')).toBe(
    'nwsapi-stream-wasm',
  )
  expect(classifyCrateForFile(root, '/repo/rust/wasm/src/lib.rs')).toBe(
    'nwsapi-wasm',
  )
  expect(
    classifyCrateForFile(root, '/repo/rust/target/debug/gen.rs'),
  ).toBeNull()
  expect(
    classifyCrateForFile(root, '/repo/rust/other/unclassified.rs'),
  ).toBeNull()
  expect(classifyCrateForFile(root, '/elsewhere/foo.rs')).toBeNull()
})

test('summarizeRustCoverage and evaluateRustCoverageGate enforce 99%, crate-scoping, and function flags', () => {
  expect(pct(0, 0)).toBe(100)
  const root = '/repo'
  const payload: LlvmCovExportPayload = {
    data: [
      {
        files: [
          {
            filename: '/elsewhere/external.rs',
            summary: {
              lines: { count: 10, covered: 10, percent: 100 },
              functions: { count: 1, covered: 1, percent: 100 },
              regions: { count: 10, covered: 10, percent: 100 },
            },
          },
          {
            filename: '/repo/rust/src/lib.rs',
            summary: {
              lines: { count: 100, covered: 100, percent: 100 },
              functions: { count: 10, covered: 10, percent: 100 },
              regions: { count: 100, covered: 100, percent: 100 },
            },
          },
          {
            filename: '/repo/rust/node/src/lib.rs',
            summary: {
              lines: { count: 100, covered: 100, percent: 100 },
              functions: { count: 20, covered: 19, percent: 95 },
              regions: { count: 100, covered: 100, percent: 100 },
            },
          },
          {
            filename: '/repo/rust/stream/src/a.rs',
            summary: {
              lines: { count: 100, covered: 95, percent: 95 },
              functions: { count: 10, covered: 9, percent: 90 },
              regions: { count: 100, covered: 95, percent: 95 },
            },
          },
          {
            filename: '/repo/rust/stream/src/b.rs',
            summary: {
              lines: { count: 100, covered: 80, percent: 80 },
              functions: { count: 10, covered: 10, percent: 100 },
              regions: { count: 100, covered: 80, percent: 80 },
            },
          },
        ],
        totals: {
          lines: { count: 400, covered: 375, percent: 93.75 },
          functions: { count: 50, covered: 48, percent: 96 },
          regions: { count: 400, covered: 375, percent: 93.75 },
        },
      },
    ],
  }
  const summary = summarizeRustCoverage(root, payload)
  expect(summary.crates).toHaveLength(3)
  expect(summary.uncoveredFiles[0]?.file).toBe('rust/stream/src/b.rs')

  // Crate-scoped filter excludes linked dependency crates from totals & gate
  const scoped = summarizeRustCoverage(root, payload, 'nwsapi-has')
  expect(scoped.crates).toHaveLength(1)
  expect(scoped.crates[0]?.crate).toBe('nwsapi-has')
  expect(scoped.totals.lines.pct).toBe(100)

  const findings = evaluateRustCoverageGate(
    summary.totals,
    summary.crates,
    RUST_COVERAGE_MINIMUM,
  )
  expect(findings.some(f => f.code === 'RUST_COVERAGE_BELOW_THRESHOLD')).toBe(
    true,
  )
  expect(
    findings.some(
      f =>
        f.code === 'RUST_CRATE_COVERAGE_BELOW_THRESHOLD' &&
        f.message.includes('nwsapi-node functions 95%'),
    ),
  ).toBe(true)

  const emitted: string[] = []
  emitRustCoverageSummary(summary, findings, 99, line => emitted.push(line))
  expect(
    emitted.some(l => l.includes('nwsapi-node') && l.includes('[FLAG < 99%]')),
  ).toBe(true)

  const emptySummary = summarizeRustCoverage(path.resolve(root), { data: [] })
  expect(
    evaluateRustCoverageGate(emptySummary.totals, emptySummary.crates)[0]?.code,
  ).toBe('RUST_COVERAGE_EMPTY')

  const passing = evaluateRustCoverageGate(
    {
      lines: { count: 100, covered: 99, pct: 99 },
      functions: { count: 100, covered: 100, pct: 100 },
      regions: { count: 100, covered: 99, pct: 99 },
    },
    [
      {
        crate: 'nwsapi-has',
        files: 1,
        lines: { count: 100, covered: 99, pct: 99 },
        functions: { count: 100, covered: 100, pct: 100 },
        regions: { count: 100, covered: 99, pct: 99 },
      },
    ],
    99,
  )
  expect(passing).toEqual([])
})

test('codify pretooluse redirect rule intercepts raw cargo llvm-cov and llvm-cov', () => {
  const covRedirect = COMMAND_REDIRECT_RULES.find(
    r => r.canonicalCommand === 'pnpm run rust:cover',
  )
  expect(covRedirect).toBeDefined()
  expect(covRedirect!.pattern.test('cargo llvm-cov --workspace')).toBe(true)
  expect(covRedirect!.pattern.test('llvm-cov export')).toBe(true)
})
