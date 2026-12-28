import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { syncCoverageBadge } from './lib/coverage-badge.mts'
import { testFiles } from './test/run.mts'

const args = [
  '--test',
  '--experimental-test-coverage',
  '--test-coverage-include=src/nwsapi.js',
  '--test-coverage-lines=99',
  '--test-coverage-functions=99',
  '--test-coverage-branches=99',
  ...testFiles(),
]

const result = spawnSync(process.execPath, args, {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
})

if (result.stdout) process.stdout.write(result.stdout)
if (result.stderr) process.stderr.write(result.stderr)

const output = `${result.stdout || ''}\n${result.stderr || ''}`
const match = /all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/.exec(output)
let failed = !match
if (match) {
  const [, linePct, branchPct, funcPct] = match
  for (const [label, pct] of [
    ['lines', Number(linePct)],
    ['branches', Number(branchPct)],
    ['functions', Number(funcPct)],
  ]) {
    if (pct < 99) {
      failed = true
      console.log(`[coverage] FLAG: ${label} ${pct}% is below 99% target`)
    }
  }
  if (!failed) {
    const badge = syncCoverageBadge({
      repoRoot: process.cwd(),
      pct: Number(linePct),
      check: process.argv.includes('--check'),
    })
    if (badge.status === 'stale') {
      failed = true
      console.log('[coverage] FLAG: assets/coverage.svg or README.md badge is stale')
    }
  }
}

process.exit(result.status || (failed ? 1 : 0))
