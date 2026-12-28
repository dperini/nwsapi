import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'

interface OnboardingPhase {
  status?: string
  command?: string
  code?: number | null
  durationMs?: number | null
}

interface OnboardingSummary {
  scenario?: string
  status?: string
  entryNodeVersion?: string
  commit?: string
  phases?: OnboardingPhase[]
}

export function formatOnboardingSummaryFile(file: string): string[] {
  const summary = JSON.parse(readFileSync(file, 'utf8')) as OnboardingSummary
  const lines = [
    `### ${summary.scenario ?? 'unknown'}: ${summary.status ?? 'unknown'}`,
    `entry_node=${summary.entryNodeVersion ?? 'unknown'} commit=${summary.commit ?? 'unknown'}`,
  ]
  for (const phase of summary.phases ?? []) {
    const duration =
      phase.durationMs !== undefined && phase.durationMs !== null
        ? `${phase.durationMs}ms`
        : 'n/a'
    lines.push(
      `- ${phase.status ?? 'unknown'}: ${phase.command ?? ''} (exit ${phase.code ?? 'n/a'}, ${duration})`,
    )
  }
  return lines
}

export function renderOnboardingSummary(options: {
  root?: string | undefined
  entryManager: string
  platform: string
  jobStatus: string
}): string {
  const root = options.root ?? REPO_ROOT
  const workflow =
    options.entryManager === 'npm'
      ? 'npm entry -> pnpm workflow'
      : 'pnpm workflow'
  const lines = [
    `platform=${options.platform} entry=${options.entryManager} workflow=${workflow} status=${options.jobStatus}`,
  ]
  const dir = path.join(root, '.cache/onboarding')
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter(name => name.endsWith('.summary.json'))
        .map(name => path.join(dir, name))
        .toSorted((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
    : []
  if (files.length === 0) {
    lines.push('Runner summary unavailable.')
    return `${lines.join('\n')}\n`
  }
  for (const file of files) {
    lines.push(...formatOnboardingSummaryFile(file))
  }
  return `${lines.join('\n')}\n`
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      'Usage: node scripts/test/onboarding/summarize.mts\nAppends onboarding journey diagnostics to GITHUB_STEP_SUMMARY.',
    )
  } else {
    const markdown = renderOnboardingSummary({
      entryManager: process.env['ENTRY_MANAGER'] ?? 'pnpm',
      platform: process.env['PLATFORM'] ?? process.platform,
      jobStatus: process.env['JOB_STATUS'] ?? 'unknown',
    })
    const summaryPath = process.env['GITHUB_STEP_SUMMARY']
    if (summaryPath) {
      appendFileSync(summaryPath, markdown, 'utf8')
    } else {
      process.stdout.write(markdown)
    }
  }
}
