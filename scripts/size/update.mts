import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { integer } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import {
  createResult,
  type ResultArtifact,
  type ResultFinding,
} from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  measureBytes,
  readSizeBudget,
  type ArtifactBudget,
  type SizeBudgetConfig,
} from './check.mts'

export const commandMeta = {
  name: 'size:update',
  category: 'build',
  description:
    'Update .config/size-budget.json ceilings from built dist/ artifacts with configurable headroom.',
  dryRun: true,
} as const

export function roundUpWithMargin(bytes: number, marginPct: number): number {
  const padded = Math.ceil(bytes * (1 + marginPct / 100))
  return Math.ceil(padded / 512) * 512
}

export function updateSizeBudgets(options: {
  root?: string | undefined
  marginPct?: number | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const marginPct = options.marginPct ?? 10
  const current = readSizeBudget(root)
  const findings: ResultFinding[] = []
  const artifacts: ResultArtifact[] = []
  const nextArtifacts: ArtifactBudget[] = []
  for (const budget of current.artifacts) {
    const abs = path.join(root, budget.path)
    if (!existsSync(abs)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_ARTIFACT',
        file: budget.path,
        message: `Built artifact missing: ${budget.path}. Run pnpm run build first.`,
      })
      continue
    }
    const measured = measureBytes(readFileSync(abs))
    artifacts.push({ path: budget.path, kind: 'bundle', ...measured })
    nextArtifacts.push({
      path: budget.path,
      maxBytes: roundUpWithMargin(measured.bytes, marginPct),
      ...(budget.maxGzip !== undefined
        ? { maxGzip: roundUpWithMargin(measured.gzip, marginPct) }
        : {}),
      ...(budget.maxBrotli !== undefined
        ? { maxBrotli: roundUpWithMargin(measured.brotli, marginPct) }
        : {}),
    })
  }
  if (findings.length > 0) {
    return createResult({
      command: 'size:update',
      status: 'failed',
      startedAt,
      findings,
      nextAction: 'pnpm run build && pnpm run size:update',
    })
  }
  const updated: SizeBudgetConfig = {
    schemaVersion: 1,
    artifacts: nextArtifacts,
    ...(current.tarball ? { tarball: current.tarball } : {}),
  }
  if (options.dryRun) {
    return createResult({
      command: 'size:update',
      status: 'preview',
      startedAt,
      artifacts,
      data: { marginPct, nextBudget: updated },
      nextAction: `pnpm run size:update -- --margin ${marginPct}`,
    })
  }
  writeFileSync(
    path.join(root, '.config/size-budget.json'),
    `${JSON.stringify(updated, null, 2)}\n`,
    'utf8',
  )
  return createResult({
    command: 'size:update',
    status: 'passed',
    startedAt,
    artifacts,
    data: { marginPct, updatedBudget: updated },
    nextAction: 'pnpm run size:check',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'size:update',
      brief: message`Recalculate .config/size-budget.json ceilings from built dist/ bundles.`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        margin: withDefault(
          option('--margin', integer({ min: 1, max: 100 })),
          10,
        ),
      },
      extraOptions: ['--margin'],
    },
    args,
    values =>
      updateSizeBudgets({
        root,
        marginPct: values.margin,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
