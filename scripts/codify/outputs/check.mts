import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const SCRIPT_OUTPUTS_MANIFEST = '.config/script-outputs.json'

export interface ScriptOutputSpec {
  output: string
  generator: string
  checkArgs?: string[] | undefined
  outputFlag?: string | undefined
  mode?: 'verify' | 'provenance' | undefined
  description?: string | undefined
}

export interface ScriptOutputDirSpec {
  dir: string
  ext: string
  recursive?: boolean | undefined
  generator: string
  description?: string | undefined
}

export interface ScriptOutputsManifest {
  schemaVersion: 1
  outputs: ScriptOutputSpec[]
  outputDirs?: ScriptOutputDirSpec[] | undefined
}

export function matchesOutputDir(
  file: string,
  rule: ScriptOutputDirSpec,
): boolean {
  const prefix = `${normalizePath(rule.dir)}/`
  if (!file.startsWith(prefix) || !file.endsWith(rule.ext)) {
    return false
  }
  const rel = file.slice(prefix.length)
  return rule.recursive ? true : !rel.includes('/')
}

export function checkScriptOutputDirSpec(
  root: string,
  rule: ScriptOutputDirSpec,
): ResultFinding[] {
  if (!rule.generator.endsWith('.mts')) {
    return [
      {
        severity: 'error',
        code: 'INVALID_OUTPUT_GENERATOR',
        file: rule.dir,
        message: `Generator "${rule.generator}" for outputDir "${rule.dir}" must be a committed .mts script.`,
      },
    ]
  }
  if (!existsSync(path.join(root, rule.generator))) {
    return [
      {
        severity: 'error',
        code: 'MISSING_OUTPUT_GENERATOR',
        file: rule.generator,
        message: `Declared generator "${rule.generator}" for outputDir "${rule.dir}" does not exist.`,
      },
    ]
  }
  return []
}

export function collectUnregisteredOutputs(
  trackedGenerated: readonly string[],
  declared: ReadonlySet<string>,
  outputDirs: readonly ScriptOutputDirSpec[],
): string[] {
  return trackedGenerated.filter(
    file =>
      !declared.has(file) &&
      !outputDirs.some(rule => matchesOutputDir(file, rule)),
  )
}

export function loadScriptOutputsManifest(
  root = REPO_ROOT,
): ScriptOutputsManifest {
  const filePath = path.join(root, SCRIPT_OUTPUTS_MANIFEST)
  return JSON.parse(readFileSync(filePath, 'utf8')) as ScriptOutputsManifest
}

export function discoverTrackedGeneratedFiles(root = REPO_ROOT): string[] {
  try {
    const out = execFileSync(
      'git',
      [
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '*.generated.*',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    return [
      ...new Set(
        out
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(Boolean)
          .map(normalizePath),
      ),
    ].toSorted((left, right) => left.localeCompare(right))
  } catch {
    return globSync('**/*.generated.*', {
      cwd: root,
      exclude: ['node_modules/**', 'dist/**', '.cache/**', 'rust/target/**'],
    })
      .map(normalizePath)
      .toSorted((left, right) => left.localeCompare(right))
  }
}

export function defaultVerifyRunner(
  generator: string,
  args: readonly string[],
  root: string,
): { status: number; detail: string } {
  const result = spawnSync(
    process.execPath,
    [path.join(root, generator), ...args],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  return {
    status: result.status ?? 1,
    detail:
      (result.stderr || result.stdout || '').trim().split(/\r?\n/)[0] ?? '',
  }
}

export function verifySpecFreshness(
  root: string,
  spec: ScriptOutputSpec,
  runner: typeof defaultVerifyRunner,
): ResultFinding[] {
  if (spec.outputFlag) {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-output-diff-'))
    const tempOut = path.join(tempDir, path.basename(spec.output))
    try {
      const check = runner(
        spec.generator,
        [...(spec.checkArgs ?? []), spec.outputFlag, tempOut],
        root,
      )
      if (check.status !== 0) {
        return [
          {
            severity: 'error',
            code: 'STALE_GENERATED_OUTPUT',
            file: spec.output,
            message: `Generator "${spec.generator}" failed during temp-dir verification (${check.detail || `exit ${check.status}`}).`,
          },
        ]
      }
      if (
        !existsSync(tempOut) ||
        !readFileSync(path.join(root, spec.output)).equals(
          readFileSync(tempOut),
        )
      ) {
        return [
          {
            severity: 'error',
            code: 'STALE_GENERATED_OUTPUT',
            file: spec.output,
            message: `Generated output "${spec.output}" differs from regenerated temp output. Regenerate with node ${spec.generator}.`,
          },
        ]
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
    return []
  }
  if (!spec.checkArgs || spec.checkArgs.length === 0) {
    return []
  }
  const check = runner(spec.generator, spec.checkArgs, root)
  if (check.status !== 0) {
    return [
      {
        severity: 'error',
        code: 'STALE_GENERATED_OUTPUT',
        file: spec.output,
        message: `Generated output "${spec.output}" is stale (${check.detail || `exit ${check.status}`}). Regenerate with node ${spec.generator}.`,
      },
    ]
  }
  return []
}

export function checkScriptOutputSpec(
  root: string,
  spec: ScriptOutputSpec,
  verifyFreshness: boolean,
  runner: typeof defaultVerifyRunner,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  if (!spec.generator.endsWith('.mts')) {
    findings.push({
      severity: 'error',
      code: 'INVALID_OUTPUT_GENERATOR',
      file: spec.output,
      message: `Generator "${spec.generator}" must be a committed .mts script.`,
    })
  } else if (!existsSync(path.join(root, spec.generator))) {
    findings.push({
      severity: 'error',
      code: 'MISSING_OUTPUT_GENERATOR',
      file: spec.generator,
      message: `Declared generator "${spec.generator}" for "${spec.output}" does not exist.`,
    })
  }
  if (!existsSync(path.join(root, spec.output))) {
    findings.push({
      severity: 'error',
      code: 'MISSING_GENERATED_OUTPUT',
      file: spec.output,
      message: `Declared generated output "${spec.output}" does not exist on disk.`,
    })
    return findings
  }
  if (verifyFreshness && spec.mode === 'verify' && findings.length === 0) {
    findings.push(...verifySpecFreshness(root, spec, runner))
  }
  return findings
}

export function checkScriptOutputs(
  root = REPO_ROOT,
  options: {
    verifyFreshness?: boolean | undefined
    runner?: typeof defaultVerifyRunner | undefined
  } = {},
) {
  const startedAt = performance.now()
  const manifestPath = path.join(root, SCRIPT_OUTPUTS_MANIFEST)
  if (!existsSync(manifestPath)) {
    return createResult({
      command: 'codify:outputs:check',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'MISSING_OUTPUTS_MANIFEST',
          file: SCRIPT_OUTPUTS_MANIFEST,
          message: `Missing ${SCRIPT_OUTPUTS_MANIFEST}.`,
        },
      ],
      nextAction: `Create ${SCRIPT_OUTPUTS_MANIFEST} registering all *.generated.* outputs.`,
    })
  }
  const manifest = loadScriptOutputsManifest(root)
  const runner = options.runner ?? defaultVerifyRunner
  const verifyFreshness = options.verifyFreshness !== false
  const findings: ResultFinding[] = []
  const declared = new Set<string>()
  for (const spec of manifest.outputs) {
    if (declared.has(spec.output)) {
      findings.push({
        severity: 'error',
        code: 'DUPLICATE_SCRIPT_OUTPUT',
        file: SCRIPT_OUTPUTS_MANIFEST,
        message: `Duplicate output entry "${spec.output}" in ${SCRIPT_OUTPUTS_MANIFEST}.`,
      })
      continue
    }
    declared.add(spec.output)
    findings.push(...checkScriptOutputSpec(root, spec, verifyFreshness, runner))
  }
  const outputDirs = manifest.outputDirs ?? []
  for (const rule of outputDirs) {
    findings.push(...checkScriptOutputDirSpec(root, rule))
  }
  const trackedGenerated = discoverTrackedGeneratedFiles(root)
  const unregistered = collectUnregisteredOutputs(
    trackedGenerated,
    declared,
    outputDirs,
  )
  for (const file of unregistered) {
    findings.push({
      severity: 'error',
      code: 'UNREGISTERED_GENERATED_OUTPUT',
      file,
      message: `Generated file "${file}" is not registered in ${SCRIPT_OUTPUTS_MANIFEST}.`,
    })
  }
  return createResult({
    command: 'codify:outputs:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      declaredOutputs: manifest.outputs.length,
      declaredOutputDirs: outputDirs.length,
      trackedGeneratedFiles: trackedGenerated.length,
      unregisteredCount: unregistered.length,
    },
    nextAction:
      findings.length === 0
        ? null
        : `Register every *.generated.* output in ${SCRIPT_OUTPUTS_MANIFEST} and regenerate stale outputs.`,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:outputs:check',
      brief: message`Verify every *.generated.* file is registered in .config/script-outputs.json with a committed .mts generator and fresh output.`,
      description:
        'Verify script output provenance and freshness against .config/script-outputs.json.',
      mutates: false,
      extraParsers: {
        skipVerify: withDefault(flag('--skip-verify'), false),
      },
      extraOptions: ['--skip-verify'],
    },
    args,
    values => checkScriptOutputs(root, { verifyFreshness: !values.skipVerify }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
