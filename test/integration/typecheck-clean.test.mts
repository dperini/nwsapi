import { afterAll, beforeAll, test, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO_ROOT, TSRS_CLI_PATH } from '../../scripts/lib/paths.mts'
import { localCiInvocation } from '../../scripts/ci/local/run.mts'

test('local CI selects the workflow explicitly on feature branches', () => {
  const pkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  )
  const entrypoint = pkg.scripts['ci:local'].split(' ').at(-1)
  expect(entrypoint).toBe('scripts/ci/local/run.mts')
  expect(entrypoint).toBeDefined()
  expect(existsSync(path.join(REPO_ROOT, entrypoint!))).toBe(true)
  const args = localCiInvocation().args
  const workflowIndex = args.indexOf('--workflow')
  expect(workflowIndex).toBeGreaterThan(0)
  const workflow = args[workflowIndex + 1]
  expect(workflow).toBe('.github/workflows/ci.yml')
  expect(existsSync(path.join(REPO_ROOT, workflow!))).toBe(true)
})

let root: string

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-typecheck-'))
  const files = globSync(
    [
      'src/**/*.mts',
      'src/external/*.js',
      'src/**/*.d.ts',
      'scripts/**/*.mts',
      'docs/**/*.mts',
      'docs/**/*.json',
      'assets/model-guide/**/*.json',
      'test/**/*.mts',
      '.config/*.mts',
      '.config/generated/*.mts',
      '.config/**/*.mts',
      '.config/**/*.d.ts',
      '.config/*.json',
      '.config/**/*.json',
      'bench/**/*.mjs',
      'test/common/fixture/**/*.html',
      'test/common/fixture/**/*.json',
      'test/e2e/fixture/**/*.html',
      'assets/bench/**/*.json',
      'assets/bench/guide-rendering-2026-10-08/*',
      '.github/workflows/*.yml',
      'docs/perf/benchmarks.md',
      'assets/pytorch/model/*.json',
      'assets/model-guide/icons/*.svg',
      'assets/model-guide/narration/*.json',
      'package.json',
    ],
    { cwd: REPO_ROOT },
  )
  for (let i = 0, length = files.length; i < length; i += 1) {
    const file = files[i]!
    const destination = path.join(root, file)
    mkdirSync(path.dirname(destination), { recursive: true })
    copyFileSync(path.join(REPO_ROOT, file), destination)
  }
  symlinkSync(
    realpathSync(path.join(REPO_ROOT, 'node_modules')),
    path.join(root, 'node_modules'),
    'junction',
  )
  expect(existsSync(path.join(root, 'dist/nwsapi.js'))).toBe(false)
  expect(existsSync(path.join(root, '.cache'))).toBe(false)
})

afterAll(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true })
  }
})

test('type checks pass without build outputs or an incremental cache', () => {
  const checked = spawnSync(
    process.execPath,
    [
      TSRS_CLI_PATH,
      '--noEmit',
      '--incremental',
      'false',
      '-p',
      '.config/tsconfig.check.json',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  expect(checked.status, checked.stdout + checked.stderr).toBe(0)
})

test('lint checks pass without build outputs or an incremental cache', () => {
  const lint = spawnSync(process.execPath, ['scripts/lint.mts'], {
    cwd: root,
    encoding: 'utf8',
  })
  expect(lint.status, lint.stdout + lint.stderr).toBe(0)
})
