import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BLOOD_BIN, BLOOD_DIR, bloodEnv } from './env.mts'

const BLOOD_COVERAGE_MINIMUM = 99
const bloodDir = BLOOD_DIR
const bloodBin = BLOOD_BIN
const env = bloodEnv()

const tmpDir = mkdtempSync(join(tmpdir(), 'blood-cover-'))

try {
  const binPath = join(tmpDir, 'cover-bin')
  console.log(
    `[cover] building cover/main.blood with PGO instrumentation -> ${tmpDir}`,
  )
  const buildRes = spawnSync(
    bloodBin,
    [
      'build',
      'cover/main.blood',
      '-o',
      binPath,
      '--release',
      '--opt',
      '0',
      `--pgo=generate=${tmpDir}`,
    ],
    { cwd: bloodDir, env, stdio: 'inherit' },
  )
  if (buildRes.status !== 0) {
    process.exit(buildRes.status ?? 1)
  }

  console.log('[cover] running instrumented binary...')
  const runRes = spawnSync(binPath, [], {
    cwd: bloodDir,
    env,
    stdio: 'inherit',
  })
  if (runRes.status !== 0) {
    process.exit(runRes.status ?? 1)
  }

  const profraws = readdirSync(tmpDir)
    .filter(f => f.endsWith('.profraw'))
    .map(f => join(tmpDir, f))

  if (profraws.length === 0) {
    console.error(`[cover] ERROR: no .profraw files found in ${tmpDir}`)
    process.exit(1)
  }

  const profdataPath = join(tmpDir, 'default.profdata')
  const mergeRes = spawnSync(
    'xcrun',
    ['llvm-profdata', 'merge', '-sparse', ...profraws, '-o', profdataPath],
    {
      stdio: 'inherit',
    },
  )
  if (mergeRes.status !== 0) {
    process.exit(mergeRes.status ?? 1)
  }

  const showRes = spawnSync(
    'xcrun',
    ['llvm-profdata', 'show', '--all-functions', '--counts', profdataPath],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  if (showRes.status !== 0) {
    console.error(showRes.stderr)
    process.exit(showRes.status ?? 1)
  }

  const lines = showRes.stdout.split(/\r?\n/)
  const wsFnRe =
    /^\s*(?:blood;)?(blood\$(?:has|stream|dom|node|wasm|stream_wasm)_\S+):$/
  let currentFn: string | null = null
  let totalFns = 0
  let coveredFns = 0
  let totalBlocks = 0
  let coveredBlocks = 0
  const uncoveredFns: string[] = []
  const partialFns: Array<{ name: string; covered: number; total: number }> = []

  for (const line of lines) {
    const fnMatch = wsFnRe.exec(line)
    if (fnMatch) {
      currentFn = fnMatch[1] ?? null
      totalFns++
      continue
    }
    if (currentFn !== null) {
      const fnCountMatch = /^\s*(?:Maximum )?[Ff]unction count:\s*(\d+)/.exec(
        line,
      )
      if (fnCountMatch) {
        const count = Number(fnCountMatch[1])
        totalBlocks += 1
        if (count > 0) {
          coveredFns++
          coveredBlocks += 1
        } else {
          uncoveredFns.push(currentFn)
        }
        currentFn = null
        continue
      }
      const blockMatch = /^\s*Block counts:\s*\[(.*)\]/.exec(line)
      if (blockMatch) {
        const raw = (blockMatch[1] ?? '').trim()
        const counts =
          raw.length === 0 ? [] : raw.split(',').map(s => Number(s.trim()))
        totalBlocks += counts.length
        const innerCovered = counts.filter(c => c > 0).length
        coveredBlocks += innerCovered
        if (innerCovered > 0) {
          coveredFns++
          if (innerCovered < counts.length) {
            partialFns.push({
              name: currentFn,
              covered: innerCovered,
              total: counts.length,
            })
          }
        } else {
          uncoveredFns.push(currentFn)
        }
        currentFn = null
        continue
      }
    }
  }

  const fnPct = totalFns === 0 ? 100 : (coveredFns / totalFns) * 100
  const blkPct = totalBlocks === 0 ? 100 : (coveredBlocks / totalBlocks) * 100

  console.log(
    `\n[cover] Functions: ${coveredFns}/${totalFns} (${fnPct.toFixed(2)}%)`,
  )
  console.log(
    `[cover] Blocks:    ${coveredBlocks}/${totalBlocks} (${blkPct.toFixed(2)}%)`,
  )

  if (uncoveredFns.length > 0) {
    console.log(`\n[cover] Uncovered functions (${uncoveredFns.length}):`)
    for (const f of uncoveredFns.slice(0, 50)) {
      console.log(`  - ${f}`)
    }
    if (uncoveredFns.length > 50) {
      console.log(`  ... and ${uncoveredFns.length - 50} more`)
    }
  }

  if (partialFns.length > 0) {
    console.log(`\n[cover] Partially covered functions (${partialFns.length}):`)
    for (const f of partialFns.slice(0, 50)) {
      console.log(`  - ${f.name} (${f.covered}/${f.total} blocks)`)
    }
    if (partialFns.length > 50) {
      console.log(`  ... and ${partialFns.length - 50} more`)
    }
  }

  console.log('\n[cover] running blood lint --dead...')
  const lintRes = spawnSync(bloodBin, ['lint', '--dead'], {
    cwd: bloodDir,
    env,
    encoding: 'utf8',
  })
  const lintOut = (lintRes.stdout ?? '') + (lintRes.stderr ?? '')
  const deadLines = lintOut
    .split(/\r?\n/)
    .filter(l => l.includes('dead:') || l.includes('total:'))
  for (const l of deadLines) {
    console.log(`[lint] ${l}`)
  }
  if (fnPct < BLOOD_COVERAGE_MINIMUM || blkPct < BLOOD_COVERAGE_MINIMUM) {
    console.error(
      `[cover] ERROR: coverage below ${BLOOD_COVERAGE_MINIMUM}% threshold (functions=${fnPct.toFixed(2)}%, blocks=${blkPct.toFixed(2)}%)`,
    )
    process.exit(1)
  }
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
