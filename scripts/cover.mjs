import { spawnSync } from 'node:child_process'
import process from 'node:process'

const args = [
  '--test',
  '--experimental-test-coverage',
  '--test-coverage-include=src/nwsapi.js',
  '--test-coverage-lines=100',
  '--test-coverage-functions=100',
  '--test-coverage-branches=100',
  'test/repo/integration/*.test.mjs',
  'test/repo/integration/fastpaths/*.test.mjs',
  'test/repo/integration/setup/*.test.mjs',
  'test/repo/release/*.test.mjs',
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
    if (pct < 100) {
      failed = true
      console.log(`[coverage] FLAG: ${label} ${pct}% is below 100% target`)
    }
  }
}

process.exit(result.status || (failed ? 1 : 0))
