import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultArtifact,
  type ResultFinding,
} from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export interface ArtifactBudget {
  path: string
  maxBytes: number
  maxGzip?: number | undefined
  maxBrotli?: number | undefined
}

export interface SizeBudgetConfig {
  schemaVersion: 1
  artifacts: ArtifactBudget[]
  tarball?: { maxBytes: number } | undefined
}

export function readSizeBudget(root = REPO_ROOT): SizeBudgetConfig {
  return JSON.parse(
    readFileSync(path.join(root, '.config/size-budget.json'), 'utf8'),
  ) as SizeBudgetConfig
}

export function measureBytes(data: Buffer) {
  return {
    bytes: data.length,
    gzip: gzipSync(data, { level: 9 }).length,
    brotli: brotliCompressSync(data, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    }).length,
  }
}

export function checkArtifactCeiling(
  budget: ArtifactBudget,
  measured: { bytes: number; gzip: number; brotli: number },
  findings: ResultFinding[],
) {
  if (measured.bytes > budget.maxBytes) {
    findings.push({
      severity: 'error',
      code: 'RAW_SIZE_BUDGET_EXCEEDED',
      file: budget.path,
      message: `Raw size ${measured.bytes} B exceeds ceiling ${budget.maxBytes} B.`,
    })
  }
  if (budget.maxGzip !== undefined && measured.gzip > budget.maxGzip) {
    findings.push({
      severity: 'error',
      code: 'GZIP_SIZE_BUDGET_EXCEEDED',
      file: budget.path,
      message: `Gzip size ${measured.gzip} B exceeds ceiling ${budget.maxGzip} B.`,
    })
  }
  if (budget.maxBrotli !== undefined && measured.brotli > budget.maxBrotli) {
    findings.push({
      severity: 'error',
      code: 'BROTLI_SIZE_BUDGET_EXCEEDED',
      file: budget.path,
      message: `Brotli size ${measured.brotli} B exceeds ceiling ${budget.maxBrotli} B.`,
    })
  }
}

const SIZE_MEASURE_CACHE_REL = '.cache/size-measure-cache.json'

interface MeasuredSize {
  bytes: number
  gzip: number
  brotli: number
}

export function loadSizeMeasureCache(
  root: string,
): Record<string, MeasuredSize> {
  const cachePath = path.join(root, SIZE_MEASURE_CACHE_REL)
  if (!existsSync(cachePath)) {
    return {}
  }
  try {
    return JSON.parse(readFileSync(cachePath, 'utf8')) as Record<
      string,
      MeasuredSize
    >
  } catch {
    return {}
  }
}

export function saveSizeMeasureCache(
  root: string,
  cache: Record<string, MeasuredSize>,
): void {
  const cachePath = path.join(root, SIZE_MEASURE_CACHE_REL)
  try {
    mkdirSync(path.dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify(cache), 'utf8')
  } catch {
    // Ignore cache write errors in read-only directories.
  }
}

export function measureBytesCached(
  data: Buffer,
  cache: Record<string, MeasuredSize>,
): { measured: MeasuredSize; hit: boolean } {
  const sha = createHash('sha256').update(data).digest('hex')
  const cached = cache[sha]
  if (cached && cached.bytes === data.length) {
    return { measured: cached, hit: true }
  }
  const measured = measureBytes(data)
  cache[sha] = measured
  return { measured, hit: false }
}

export function checkSizeBudgets(
  root = REPO_ROOT,
  options: { tarball?: string | undefined; budget?: SizeBudgetConfig } = {},
) {
  const startedAt = performance.now()
  const config = options.budget ?? readSizeBudget(root)
  const findings: ResultFinding[] = []
  const artifacts: ResultArtifact[] = []
  const cache = loadSizeMeasureCache(root)
  let cacheDirty = false
  for (const budget of config.artifacts) {
    const file = path.join(root, budget.path)
    if (!existsSync(file)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_ARTIFACT',
        file: budget.path,
        message: `Built artifact is missing: ${budget.path}. Run pnpm run build first.`,
      })
      continue
    }
    const { measured, hit } = measureBytesCached(readFileSync(file), cache)
    if (!hit) {
      cacheDirty = true
    }
    artifacts.push({ path: budget.path, kind: 'bundle', ...measured })
    checkArtifactCeiling(budget, measured, findings)
  }
  if (cacheDirty) {
    saveSizeMeasureCache(root, cache)
  }
  if (options.tarball && config.tarball) {
    const tarballPath = path.resolve(root, options.tarball)
    if (!existsSync(tarballPath)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_TARBALL',
        file: options.tarball,
        message: `Packed tarball not found: ${options.tarball}.`,
      })
    } else {
      const size = statSync(tarballPath).size
      artifacts.push({
        path: options.tarball,
        kind: 'tarball',
        bytes: size,
      })
      if (size > config.tarball.maxBytes) {
        findings.push({
          severity: 'error',
          code: 'TARBALL_SIZE_BUDGET_EXCEEDED',
          file: options.tarball,
          message: `Tarball size ${size} B exceeds ceiling ${config.tarball.maxBytes} B.`,
        })
      }
    }
  }
  return createResult({
    command: 'size:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    artifacts,
    nextAction:
      findings.length === 0
        ? null
        : 'Inspect bundle growth with pnpm run report:size or update .config/size-budget.json intentionally.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      json: withDefault(flag('--json'), false),
      tarball: optional(option('--tarball', string())),
    }),
    'size:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Enforce raw, gzip, and brotli byte ceilings from .config/size-budget.json.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = checkSizeBudgets(root, { tarball: values.tarball })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
