import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  buildRepoBlobIndex,
  checkGateCacheHit,
  readCodifyGateCache,
  writeCodifyGateCache,
} from './cache.mts'
import {
  CORE_CODIFY_GATES,
  OPTIONAL_RUST_CODIFY_GATES,
  type CodifyGateStep,
} from './gates.mts'
import { mineLawCandidates } from './mine/run.mts'
import { buildCodifyScorecard, findingsToSarif } from './scorecard/run.mts'
import { checkLawUpstreams, LAW_UPSTREAM_REGISTRY } from './upstreams/check.mts'

export { CORE_CODIFY_GATES, OPTIONAL_RUST_CODIFY_GATES, type CodifyGateStep }

export function readPackageScripts(root: string): Record<string, string> {
  const pkgPath = path.join(root, 'package.json')
  if (!existsSync(pkgPath)) {
    return {}
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    scripts?: Record<string, string>
  }
  return pkg.scripts ?? {}
}

export function listScopedGitFiles(
  root: string,
  mode: 'staged' | 'changed',
): string[] {
  const gitArgs =
    mode === 'staged'
      ? ['diff', '--cached', '--name-only']
      : ['diff', '--name-only', 'HEAD']
  try {
    const stdout = execFileSync('git', gitArgs, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

export function gateMatchesFiles(
  gate: CodifyGateStep,
  files: readonly string[],
): boolean {
  if (!gate.pathMatchers || gate.pathMatchers.length === 0) {
    return true
  }
  return files.some(file =>
    gate.pathMatchers!.some(pattern => pattern.test(file)),
  )
}

export function selectAvailableGate(
  root: string,
  scripts: Record<string, string>,
  gate: CodifyGateStep,
  skipArtifacts: boolean,
  skipRustArtifacts = false,
): {
  step?: CodifyGateStep | undefined
  missingFinding?: ResultFinding | undefined
} {
  if (skipArtifacts && gate.artifactDependent) {
    return {}
  }
  const scriptDeclared = gate.name in scripts
  const entryExists = existsSync(path.join(root, gate.entry))
  if (!scriptDeclared || !entryExists) {
    if (gate.required) {
      return {
        missingFinding: {
          severity: 'error',
          code: 'MISSING_CORE_CODIFY_GATE',
          file: entryExists ? 'package.json' : gate.entry,
          message: `Required codify gate "${gate.name}" is missing (${!scriptDeclared ? 'undeclared in package.json' : `missing ${gate.entry}`}).`,
        },
      }
    }
    return {}
  }
  const args =
    gate.name === 'rust:budget:check' && (skipArtifacts || skipRustArtifacts)
      ? ['--skip-artifacts']
      : [...gate.args]
  return { step: { ...gate, args } }
}

export function planCodifyChecksDetailed(
  root = REPO_ROOT,
  options: {
    skipArtifacts?: boolean | undefined
    skipRustArtifacts?: boolean | undefined
    all?: boolean | undefined
    changedFiles?: readonly string[] | undefined
    group?: string | undefined
  } = {},
): { steps: CodifyGateStep[]; missingFindings: ResultFinding[] } {
  if (options.all) {
    return {
      steps: [{ name: 'check', entry: 'scripts/check/run.mts', args: [] }],
      missingFindings: [],
    }
  }
  const scripts = readPackageScripts(root)
  const skipArtifacts = Boolean(options.skipArtifacts)
  const skipRustArtifacts = Boolean(options.skipRustArtifacts)
  const hasRust = existsSync(path.join(root, 'rust/Cargo.toml'))
  const candidates: CodifyGateStep[] = [
    ...CORE_CODIFY_GATES,
    ...OPTIONAL_RUST_CODIFY_GATES.map(gate => ({ ...gate, required: hasRust })),
  ]
  const steps: CodifyGateStep[] = []
  const missingFindings: ResultFinding[] = []
  for (const gate of candidates) {
    if (options.group && gate.group !== options.group) {
      continue
    }
    if (
      options.changedFiles !== undefined &&
      !gateMatchesFiles(gate, options.changedFiles)
    ) {
      continue
    }
    const evaluated = selectAvailableGate(
      root,
      scripts,
      gate,
      skipArtifacts,
      skipRustArtifacts,
    )
    if (evaluated.missingFinding) {
      missingFindings.push(evaluated.missingFinding)
    } else if (evaluated.step) {
      steps.push(evaluated.step)
    }
  }
  return { steps, missingFindings }
}

export function serializeGateStep(step: CodifyGateStep) {
  return {
    name: step.name,
    entry: step.entry,
    args: [...step.args],
    ...(step.artifactDependent !== undefined
      ? { artifactDependent: step.artifactDependent }
      : {}),
    ...(step.required !== undefined ? { required: step.required } : {}),
    ...(step.pathMatchers
      ? { pathMatchers: step.pathMatchers.map(matcher => matcher.source) }
      : {}),
  }
}

export function planCodifyChecks(
  root = REPO_ROOT,
  options: {
    skipArtifacts?: boolean | undefined
    skipRustArtifacts?: boolean | undefined
    all?: boolean | undefined
    changedFiles?: readonly string[] | undefined
  } = {},
): CodifyGateStep[] {
  return planCodifyChecksDetailed(root, options).steps
}

export function defaultRunCodifyStep(
  step: CodifyGateStep,
  cwd: string,
  quiet: boolean,
): { status: number | null; stdout?: string | undefined; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [path.join(cwd, 'scripts/run.mts'), step.entry, ...step.args],
    {
      cwd,
      env: process.env,
      encoding: 'utf8',
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    },
  )
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

export function resolveScopedFiles(
  root: string,
  options: {
    staged?: boolean | undefined
    changedOnly?: boolean | undefined
    changedFiles?: readonly string[] | undefined
  },
): readonly string[] | undefined {
  if (options.changedFiles !== undefined) {
    return options.changedFiles
  }
  if (options.staged) {
    return listScopedGitFiles(root, 'staged')
  }
  if (options.changedOnly) {
    return listScopedGitFiles(root, 'changed')
  }
  return undefined
}

export function formatFailedStepFinding(
  step: CodifyGateStep,
  code: number,
  outcome: { stdout?: string | undefined; stderr: string },
): ResultFinding {
  const detail = (outcome.stderr.trim() || outcome.stdout?.trim() || '').split(
    /\r?\n/,
  )[0]
  return {
    severity: 'error',
    code: 'CODIFY_GATE_FAILED',
    file: step.entry,
    message: `${step.name} failed with exit code ${code}${detail ? `: ${detail}` : ''}`,
  }
}

export function executeSingleCodifyStep(
  step: CodifyGateStep,
  root: string,
  quiet: boolean,
  runStep: typeof defaultRunCodifyStep,
  blobIndex: ReadonlyMap<string, string> | null,
  cache: ReturnType<typeof readCodifyGateCache> | null,
) {
  const { fingerprint, hit } = checkGateCacheHit(step, blobIndex, cache)
  if (hit) {
    return {
      record: {
        name: step.name,
        status: 'passed' as const,
        exitCode: 0,
        cached: true,
      },
      cacheUpdated: false,
    }
  }
  const outcome = runStep(step, root, quiet)
  const code = outcome.status ?? 1
  const ok = code === 0
  const cacheUpdated = Boolean(ok && fingerprint && cache)
  if (cacheUpdated) {
    cache!.entries[step.name] = {
      fingerprint: fingerprint!,
      passedAt: new Date().toISOString(),
    }
  }
  return {
    record: {
      name: step.name,
      status: ok ? ('passed' as const) : ('failed' as const),
      exitCode: code,
    },
    finding: ok ? undefined : formatFailedStepFinding(step, code, outcome),
    cacheUpdated,
  }
}

export function executeCodifySteps(
  steps: readonly CodifyGateStep[],
  root: string,
  quiet: boolean,
  runStep: typeof defaultRunCodifyStep,
  useCache = false,
) {
  const completed: Array<{
    name: string
    status: 'passed' | 'failed'
    exitCode: number
    cached?: boolean | undefined
  }> = []
  const findings: ResultFinding[] = []
  const blobIndex = useCache ? buildRepoBlobIndex(root) : null
  const cache = blobIndex ? readCodifyGateCache(root) : null
  let cacheDirty = false
  for (const step of steps) {
    const res = executeSingleCodifyStep(
      step,
      root,
      quiet,
      runStep,
      blobIndex,
      cache,
    )
    completed.push(res.record)
    if (res.finding) {
      findings.push(res.finding)
    }
    if (res.cacheUpdated) {
      cacheDirty = true
    }
  }
  if (cacheDirty && cache) {
    writeCodifyGateCache(root, cache)
  }
  return { completed, findings }
}

export function runCodifyChecks(
  options: {
    root?: string | undefined
    skipArtifacts?: boolean | undefined
    skipRustArtifacts?: boolean | undefined
    all?: boolean | undefined
    staged?: boolean | undefined
    changedOnly?: boolean | undefined
    changedFiles?: readonly string[] | undefined
    group?: string | undefined
    cache?: boolean | undefined
    strictMissing?: boolean | undefined
    dryRun?: boolean | undefined
    json?: boolean | undefined
    runStep?: typeof defaultRunCodifyStep | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const enforceMissing =
    options.strictMissing ?? path.resolve(root) === path.resolve(REPO_ROOT)
  const scopedFiles = resolveScopedFiles(root, options)
  const { steps, missingFindings } = planCodifyChecksDetailed(root, {
    skipArtifacts: options.skipArtifacts,
    skipRustArtifacts: options.skipRustArtifacts,
    all: options.all,
    changedFiles: scopedFiles,
    group: options.group,
  })
  const activeMissingFindings = enforceMissing ? missingFindings : []
  if (options.dryRun) {
    return createResult({
      command: 'check:codify',
      status: 'preview',
      startedAt,
      findings: activeMissingFindings,
      data: {
        steps: steps.map(serializeGateStep),
        ...(scopedFiles !== undefined ? { changedFiles: scopedFiles } : {}),
      },
      nextAction: 'pnpm run check:codify',
    })
  }
  const executed = executeCodifySteps(
    steps,
    root,
    Boolean(options.json),
    options.runStep ?? defaultRunCodifyStep,
    Boolean(options.cache),
  )
  const findings: ResultFinding[] = [
    ...activeMissingFindings,
    ...executed.findings,
  ]
  const passed = findings.length === 0
  return createResult({
    command: 'check:codify',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      checkedGates: executed.completed.length,
      failedGates: findings.length,
      steps: executed.completed,
      ...(scopedFiles !== undefined ? { changedFiles: scopedFiles } : {}),
    },
    nextAction: passed
      ? null
      : 'Run pnpm run fix:codify for mechanical fixes or inspect failing codify gates above.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      skipArtifacts: withDefault(flag('--skip-artifacts'), false),
      skipRustArtifacts: withDefault(flag('--skip-rust-artifacts'), false),
      all: withDefault(flag('--all'), false),
      staged: withDefault(flag('--staged'), false),
      changedOnly: withDefault(flag('--changed-only'), false),
      files: optional(option('--files', string())),
      group: optional(option('--group', string())),
      cache: withDefault(flag('--cache'), false),
      scorecard: withDefault(flag('--scorecard'), false),
      sarif: withDefault(flag('--sarif'), false),
      mineLaws: withDefault(flag('--mine-laws'), false),
      auditUpstreams: withDefault(flag('--audit-upstreams'), false),
      list: withDefault(flag('--list'), false),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'check:codify',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run unified fail-closed codify governance gates, scoped checks (--staged/--changed-only), --scorecard, --sarif, --mine-laws, and --audit-upstreams.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  if (values.sarif) {
    const { result, allFindings } = buildCodifyScorecard(root)
    log(JSON.stringify(findingsToSarif(allFindings), null, 2))
    return result.status === 'failed' ? 1 : 0
  }
  if (values.scorecard) {
    const { result } = buildCodifyScorecard(root)
    return emitResult(result, values.json, log)
  }
  if (values.mineLaws) {
    return emitResult(mineLawCandidates(root), values.json, log)
  }
  if (values.auditUpstreams) {
    return emitResult(
      checkLawUpstreams(root, LAW_UPSTREAM_REGISTRY, { auditUpstreams: true }),
      values.json,
      log,
    )
  }
  if (values.list) {
    const steps = planCodifyChecks(root, {
      skipArtifacts: values.skipArtifacts,
      skipRustArtifacts: values.skipRustArtifacts,
      all: values.all,
    })
    if (values.json) {
      log(
        JSON.stringify(
          { schemaVersion: 1, steps: steps.map(serializeGateStep) },
          null,
          2,
        ),
      )
    } else {
      for (const step of steps) {
        log(`${step.name} -> ${step.entry}`)
      }
    }
    return 0
  }
  const changedFiles = values.files
    ? values.files
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
    : undefined
  const result = runCodifyChecks({
    root,
    skipArtifacts: values.skipArtifacts,
    skipRustArtifacts: values.skipRustArtifacts,
    all: values.all,
    staged: values.staged,
    changedOnly: values.changedOnly,
    changedFiles,
    group: values.group,
    cache: values.cache,
    dryRun: values.dryRun,
    json: values.json,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
