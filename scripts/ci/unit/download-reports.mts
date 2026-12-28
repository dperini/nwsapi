import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { isMainModule } from '../../lib/run-node.mts'

const RETRYABLE_HTTP_RE = /HTTP (?:429|502|503)/

export function sleepSeconds(seconds: number): void {
  const view = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(view, 0, 0, seconds * 1000)
}

export function downloadUnitReports(options: {
  runId: string
  runAttempt: string
  directory: string
  maxAttempts?: number | undefined
  runGh?: (
    args: readonly string[],
  ) => { status: number | null; stderr: string } | undefined
  sleep?: ((seconds: number) => void) | undefined
}): number {
  const maxAttempts = options.maxAttempts ?? 5
  const sleep = options.sleep ?? sleepSeconds
  const runGh =
    options.runGh ??
    (args => {
      const result = spawnSync('gh', [...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'inherit', 'pipe'],
      })
      return { status: result.status, stderr: result.stderr ?? '' }
    })
  const pattern = `unit-shard-${options.runId}-${options.runAttempt}-*`
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    rmSync(options.directory, { recursive: true, force: true })
    mkdirSync(options.directory, { recursive: true })
    const outcome = runGh([
      'run',
      'download',
      options.runId,
      '--pattern',
      pattern,
      '--dir',
      options.directory,
    ])
    if (outcome && outcome.status === 0) {
      return 0
    }
    const stderr = outcome?.stderr ?? ''
    if (stderr) {
      process.stderr.write(stderr)
    }
    if (attempt >= maxAttempts || !RETRYABLE_HTTP_RE.test(stderr)) {
      return outcome?.status ?? 1
    }
    const delay = attempt * 10
    console.log(
      `Artifact service returned a retryable status. Retrying in ${delay}s (attempt ${attempt + 1}/${maxAttempts}).`,
    )
    sleep(delay)
  }
  return 1
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      'Usage: node scripts/ci/unit/download-reports.mts\nDownloads unit shard report artifacts with retry on HTTP 429/502/503.',
    )
  } else {
    const runId = process.env['GITHUB_RUN_ID'] ?? ''
    const runAttempt = process.env['GITHUB_RUN_ATTEMPT'] ?? '1'
    const runnerTemp = process.env['RUNNER_TEMP'] ?? '.tmp'
    if (!runId) {
      console.error('GITHUB_RUN_ID is required.')
      process.exitCode = 1
    } else {
      process.exitCode = downloadUnitReports({
        runId,
        runAttempt,
        directory: path.join(runnerTemp, 'unit-reports'),
      })
    }
  }
}
