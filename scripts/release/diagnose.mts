import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export const commandMeta = {
  name: 'release:diagnose',
  category: 'release',
  description:
    'Inspect GitHub workflow runs, releases, npm registry, and dist-tags to classify an interrupted release state safely.',
  dryRun: true,
} as const

export interface ReleaseDiagnosisProbe {
  name: string
  command: string
  args: string[]
  status: number | null
  stdout: string
  stderr: string
}

export type ReleaseProbeRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => { status: number | null; stdout: string; stderr: string }

export function defaultReleaseProbeRunner(
  command: string,
  args: readonly string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(command, [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

export function classifyReleaseState(input: {
  workflowRunning: boolean
  workflowFailed: boolean
  stageCount: number
  npmPublished: boolean
  probeErrors: number
  version: string
  stageUuid?: string | undefined
}): { state: string; nextAction: string } {
  if (input.probeErrors > 0) {
    return {
      state: 'indeterminate-or-service-error',
      nextAction:
        'Stop mutations and inspect workflow logs, GitHub artifacts, and npm state manually.',
    }
  }
  if (input.workflowRunning) {
    return {
      state: 'upload-running',
      nextAction:
        'Wait for the running publish-npm workflow; do not start another upload.',
    }
  }
  if (input.npmPublished) {
    return {
      state: 'published',
      nextAction:
        'Publication succeeded. Verify the intended dist-tag (next); do not re-approve or burn.',
    }
  }
  if (input.stageCount > 1) {
    return {
      state: 'multiple-stages',
      nextAction:
        'Stop mutations and reconcile duplicate staged candidates before approving or burning.',
    }
  }
  if (input.stageCount === 1) {
    return {
      state: 'single-verified-stage-ready',
      nextAction: `From the signed release checkout, run: pnpm run release:verify ${input.version}${input.stageUuid ? ` --stage ${input.stageUuid}` : ''}`,
    }
  }
  if (input.workflowFailed) {
    return {
      state: 'upload-failed-unpublished',
      nextAction: `Inspect failure logs and burn the version before retrying: pnpm run release:burn ${input.version}`,
    }
  }
  return {
    state: 'no-stage-found',
    nextAction:
      'Check pnpm run release:status before taking any mutating step.',
  }
}

export function buildReleaseDiagnoseProbes(options: {
  version: string
  branch: string
  repo: string
  runId?: string | undefined
}): Array<{ name: string; command: string; args: string[] }> {
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const probes: Array<{ name: string; command: string; args: string[] }> = [
    { name: 'release-status', command: pnpm, args: ['run', 'release:status'] },
    {
      name: 'gh-workflow-runs',
      command: 'gh',
      args: [
        'run',
        'list',
        '--repo',
        options.repo,
        '--workflow',
        'publish-npm.yml',
        '--branch',
        options.branch,
        '--limit',
        '5',
        '--json',
        'databaseId,status,conclusion,url',
      ],
    },
    {
      name: 'gh-release',
      command: 'gh',
      args: ['release', 'view', `v${options.version}`, '--repo', options.repo],
    },
    {
      name: 'npm-view',
      command: 'npm',
      args: [
        'view',
        `nwsapi@${options.version}`,
        'version',
        'dist.integrity',
        '--json',
      ],
    },
    {
      name: 'npm-dist-tags',
      command: 'npm',
      args: ['dist-tag', 'ls', 'nwsapi', '--json'],
    },
  ]
  if (options.runId) {
    probes.push({
      name: 'gh-run-view',
      command: 'gh',
      args: [
        'run',
        'view',
        options.runId,
        '--repo',
        options.repo,
        '--log-failed',
      ],
    })
  }
  return probes
}

export function parseStagedCandidatesFromStatus(
  stdout: string,
  version: string,
): { stageCount: number; stageUuid?: string | undefined } {
  const trimmed = stdout.trim()
  if (!trimmed.startsWith('{')) {
    return { stageCount: 0 }
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      stages?: Array<{ id?: string; uuid?: string; version?: string }>
    }
    const allStages = Array.isArray(parsed.stages) ? parsed.stages : []
    const matching = allStages.filter(
      stage => !stage.version || stage.version === version,
    )
    const first = matching[0]
    return {
      stageCount: matching.length,
      stageUuid: first?.id ?? first?.uuid,
    }
  } catch {
    return { stageCount: 0 }
  }
}

export function evaluateReleaseProbes(
  probeDefs: ReadonlyArray<{ name: string; command: string; args: string[] }>,
  root: string,
  runProbe: ReleaseProbeRunner,
  version = '',
) {
  const results: ReleaseDiagnosisProbe[] = []
  const findings: ResultFinding[] = []
  let workflowRunning = false
  let workflowFailed = false
  let npmPublished = false
  let stageCount = 0
  let stageUuid: string | undefined
  let probeErrors = 0

  for (const probe of probeDefs) {
    const out = runProbe(probe.command, probe.args, root)
    results.push({ ...probe, ...out })
    if (probe.name === 'release-status' && out.status === 0) {
      const staged = parseStagedCandidatesFromStatus(out.stdout, version)
      stageCount = staged.stageCount
      stageUuid = staged.stageUuid
    } else if (probe.name === 'gh-workflow-runs') {
      if (out.status !== 0) {
        probeErrors += 1
        findings.push({
          severity: 'warning',
          code: 'DIAGNOSE_PROBE_FAILED',
          message: `Probe ${probe.name} failed: ${(out.stderr || out.stdout).trim()}`,
        })
      } else {
        try {
          const runs = JSON.parse(out.stdout || '[]') as Array<{
            status?: string
            conclusion?: string | null
          }>
          workflowRunning = runs.some(
            r => Boolean(r.status) && r.status !== 'completed',
          )
          workflowFailed = runs[0]?.conclusion === 'failure'
        } catch {
          probeErrors += 1
        }
      }
    } else if (
      probe.name === 'npm-view' &&
      out.status === 0 &&
      out.stdout.trim()
    ) {
      npmPublished = true
    }
  }
  return {
    results,
    findings,
    workflowRunning,
    workflowFailed,
    npmPublished,
    stageCount,
    stageUuid,
    probeErrors,
  }
}

export function runReleaseDiagnose(options: {
  root?: string | undefined
  version?: string | undefined
  branch?: string | undefined
  repo?: string | undefined
  runId?: string | undefined
  dryRun?: boolean | undefined
  runProbe?: ReleaseProbeRunner | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const version = options.version ?? '3.0.0-prerelease'
  const branch =
    options.branch ??
    (existsSync(path.join(root, 'rust/Cargo.toml'))
      ? 'prerelease/3-rs'
      : 'prerelease/3-ts')
  const repo = options.repo ?? 'dperini/nwsapi'
  const probeDefs = buildReleaseDiagnoseProbes({
    version,
    branch,
    repo,
    runId: options.runId,
  })
  if (options.dryRun) {
    return createResult({
      command: 'release:diagnose',
      status: 'preview',
      startedAt,
      data: { version, branch, repo, probes: probeDefs },
      nextAction: `pnpm run release:diagnose --version ${version}`,
    })
  }
  const evaluated = evaluateReleaseProbes(
    probeDefs,
    root,
    options.runProbe ?? defaultReleaseProbeRunner,
    version,
  )
  const classification = classifyReleaseState({
    workflowRunning: evaluated.workflowRunning,
    workflowFailed: evaluated.workflowFailed,
    stageCount: evaluated.stageCount,
    npmPublished: evaluated.npmPublished,
    probeErrors: evaluated.probeErrors,
    version,
    stageUuid: evaluated.stageUuid,
  })

  return createResult({
    command: 'release:diagnose',
    status: evaluated.probeErrors > 0 ? 'failed' : 'passed',
    startedAt,
    findings: evaluated.findings,
    data: {
      version,
      branch,
      repo,
      state: classification.state,
      probes: evaluated.results.map(r => ({
        name: r.name,
        status: r.status,
        hasOutput: r.stdout.trim().length > 0,
      })),
    },
    nextAction: classification.nextAction,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'release:diagnose',
      brief: message`Read-only release recovery probe inspecting GitHub runs, releases, and npm registry state.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        version: optional(option('--version', string())),
        branch: optional(option('--branch', string())),
        repo: optional(option('--repo', string())),
        runId: optional(option('--run-id', string())),
      },
      extraOptions: ['--version', '--branch', '--repo', '--run-id'],
    },
    args,
    values =>
      runReleaseDiagnose({
        root,
        version: values.version,
        branch: values.branch,
        repo: values.repo,
        runId: values.runId,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
