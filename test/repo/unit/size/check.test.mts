import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { checkSizeBudgets } from '../../../../scripts/size/check.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkSizeBudgets enforces raw, gzip, brotli, and tarball ceilings', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-size-budget-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, 'dist'), { recursive: true })
  writeFileSync(path.join(root, 'dist/nwsapi.js'), 'var a = 1;\n'.repeat(20))
  writeFileSync(path.join(root, 'bundle.tgz'), 'x'.repeat(120))

  const passing = checkSizeBudgets(root, {
    tarball: 'bundle.tgz',
    budget: {
      schemaVersion: 1,
      artifacts: [
        {
          path: 'dist/nwsapi.js',
          maxBytes: 1000,
          maxGzip: 500,
          maxBrotli: 500,
        },
      ],
      tarball: { maxBytes: 500 },
    },
  })
  expect(passing.status).toBe('passed')
  expect(passing.artifacts).toHaveLength(2)

  const failing = checkSizeBudgets(root, {
    tarball: 'bundle.tgz',
    budget: {
      schemaVersion: 1,
      artifacts: [
        { path: 'dist/nwsapi.js', maxBytes: 10, maxGzip: 5, maxBrotli: 5 },
      ],
      tarball: { maxBytes: 50 },
    },
  })
  expect(failing.status).toBe('failed')
  expect(failing.findings.map(item => item.code)).toEqual([
    'RAW_SIZE_BUDGET_EXCEEDED',
    'GZIP_SIZE_BUDGET_EXCEEDED',
    'BROTLI_SIZE_BUDGET_EXCEEDED',
    'TARBALL_SIZE_BUDGET_EXCEEDED',
  ])
})
