import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { syncCoverageBadge } from '../lib/coverage-badge.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { testFiles } from '../test/run.mts'

function measureLineCoveragePct(): number {
  const args = [
    '--test',
    '--experimental-test-coverage',
    '--test-coverage-include=src/nwsapi.js',
    ...testFiles(),
  ]
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status !== 0) {
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    throw new Error(`Coverage run failed with exit code ${String(result.status)}`)
  }
  const output = `${result.stdout || ''}\n${result.stderr || ''}`
  const match = /all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/.exec(
    output,
  )
  if (!match) {
    throw new Error('Could not parse coverage summary from node --test output.')
  }
  return Number(match[1])
}

const args = process.argv.slice(2)
const check = args.includes('--check')
const pctIndex = args.indexOf('--pct')
const pct =
  pctIndex >= 0 && args[pctIndex + 1] !== undefined
    ? Number(args[pctIndex + 1])
    : measureLineCoveragePct()

if (!Number.isFinite(pct)) {
  console.error('Invalid --pct value.')
  process.exit(1)
}

const res = syncCoverageBadge({ repoRoot: REPO_ROOT, pct, check })
if (res.status === 'stale') {
  console.error(
    `Coverage badge is stale (${Math.round(pct)}%). Run npm run cover:badge.`,
  )
  process.exit(1)
}
console.log(
  `Coverage badge ${res.status} at ${Math.round(pct)}% (assets/coverage.svg).`,
)
