import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { integer } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  type ResultArtifact,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { readRustBudgets, type RustBudgetsConfig } from '../pipeline.mts'
import { measureRawAndBrotli } from './check.mts'

export const commandMeta = {
  name: 'rust:budget:update',
  category: 'rust',
  description:
    'Measure built Rust artifacts and update rust/budgets.json raw and brotli size ceilings with configurable headroom.',
  dryRun: true,
} as const

export function ceilWithHeadroom(bytes: number, headroomPct: number): number {
  const scaled = Math.ceil(bytes * (1 + headroomPct / 100))
  return Math.ceil(scaled / 1024) * 1024
}

export function updateRustBudgets(
  root = REPO_ROOT,
  options: {
    headroomPct?: number | undefined
    dryRun?: boolean | undefined
  } = {},
) {
  const startedAt = performance.now()
  const headroomPct = options.headroomPct ?? 10
  const budgetsPath = path.join(root, 'rust/budgets.json')
  const budgets: RustBudgetsConfig = structuredClone(readRustBudgets(root))
  const findings: ResultFinding[] = []
  const artifacts: ResultArtifact[] = []
  const updates: Array<{
    target: string
    artifact: string
    prevMaxBytes: number
    nextMaxBytes: number
    prevMaxBrotli: number
    nextMaxBrotli: number
  }> = []

  const entries = [
    ['node', budgets.targets.node],
    ['wasm', budgets.targets.wasm],
    ['streamWasm', budgets.targets.streamWasm],
  ] as const

  for (const [key, target] of entries) {
    const fullPath = path.join(root, target.artifact)
    if (!existsSync(fullPath)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_RUST_ARTIFACT',
        file: target.artifact,
        message: `Cannot update budget: missing built artifact ${target.artifact}. Run pnpm run rust:build first.`,
      })
      continue
    }
    const measured = measureRawAndBrotli(readFileSync(fullPath))
    const nextMaxBytes = ceilWithHeadroom(measured.bytes, headroomPct)
    const nextMaxBrotli = ceilWithHeadroom(measured.brotli, headroomPct)
    updates.push({
      target: key,
      artifact: target.artifact,
      prevMaxBytes: target.maxBytes,
      nextMaxBytes,
      prevMaxBrotli: target.maxBrotli,
      nextMaxBrotli,
    })
    target.maxBytes = nextMaxBytes
    target.maxBrotli = nextMaxBrotli
    artifacts.push({
      path: target.artifact,
      kind: target.artifact.endsWith('.wasm') ? 'wasm' : 'native-addon',
      bytes: measured.bytes,
      brotli: measured.brotli,
    })
  }

  if (findings.length > 0) {
    return createResult({
      command: 'rust:budget:update',
      status: 'failed',
      startedAt,
      findings,
      artifacts,
      nextAction: 'Run pnpm run rust:build before updating budgets.',
    })
  }
  if (!options.dryRun) {
    writeFileSync(budgetsPath, `${JSON.stringify(budgets, null, 2)}\n`)
  }
  return createResult({
    command: 'rust:budget:update',
    status: options.dryRun ? 'preview' : 'passed',
    startedAt,
    artifacts,
    data: { headroomPct, updates },
    nextAction: options.dryRun
      ? 'pnpm run rust:budget:update'
      : 'pnpm run rust:budget:check',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:budget:update',
      brief: message`Measure built Rust native/WASM artifacts and refresh rust/budgets.json byte ceilings.`,
      description: commandMeta.description,
      mutates: values => !values.dryRun,
      extraParsers: {
        headroomPct: withDefault(option('--headroom-pct', integer()), 10),
      },
      extraOptions: ['--headroom-pct'],
    },
    args,
    values =>
      updateRustBudgets(root, {
        headroomPct: values.headroomPct,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
