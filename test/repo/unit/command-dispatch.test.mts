import type * as NodeFs from 'node:fs'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import path from 'node:path'
import {
  REPO_ROOT,
  TSRS_CLI_PATH,
  TSC_CLI_PATH,
  TYPECHECK_CONFIG_PATH,
} from '../../../scripts/lib/paths.mts'

const state = vi.hoisted(() => ({
  main: true,
  entry: '',
  run: vi.fn(),
  task: vi.fn(),
  exists: true,
  argv: ['node', 'fixture.mts'],
}))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    existsSync: () => state.exists,
    readFileSync: ((filePath: unknown, ...rest: unknown[]) =>
      typeof filePath === 'string' &&
      filePath.endsWith('coverage-summary.json') &&
      state.exists
        ? JSON.stringify({
            total: {
              statements: { pct: 99.5 },
              branches: { pct: 99.2 },
              functions: { pct: 99.4 },
              lines: { pct: 99.6 },
            },
          })
        : (actual.readFileSync as (...args: unknown[]) => unknown)(
            filePath,
            ...rest,
          )) as typeof actual.readFileSync,
  }
})
vi.mock('../../../scripts/gen/ai/favicon.mts', () => ({
  generateAgentFavicon: (check: boolean) => state.task('ai/favicon', check),
}))
vi.mock('../../../scripts/build/manifest.mts', () => ({
  checkPackageManifest: () => state.task('build'),
}))
vi.mock('../../../scripts/check/catalog.mts', () => ({
  checkCatalog: () => state.task('catalog'),
}))
vi.mock('../../../scripts/external-tools.mts', () => ({
  checkExternalTools: () => state.task('external-tools'),
}))
vi.mock('../../../scripts/schema/run.mts', () => ({
  generateSchemas: (check: boolean) => state.task('schema', check),
}))
vi.mock('../../../scripts/check/workflows.mts', () => ({
  checkInlineWorkflows: () => state.task('workflows'),
  checkInlineWorkflowsResult: () => {
    state.task('workflows')
    return {
      schemaVersion: 1,
      command: 'workflows:check',
      status: 'passed',
      durationMs: 0,
      findings: [],
      artifacts: [],
      nextAction: null,
    }
  },
}))
vi.mock('../../../scripts/lib/run-node.mts', () => ({
  isMainModule: (url: string) =>
    state.main && new URL(url).pathname.endsWith(state.entry),
  runNode: state.run,
}))

const routes = [
  ['api', 'gen/api/markdown.mts', ['--check']],
  ['format', 'format.mts', ['--check']],
  ['lint', 'lint.mts', []],
  ['memory', 'gen/memory-performance.mts', ['--check']],
  ['soak', 'soak.mts', ['--check']],
  ['wpt/candidates', 'check/wpt/candidates.mts', [], { externalGit: true }],
  ['wpt/inventory', 'check/wpt/inventory.mts', [], { externalGit: true }],
  [
    'wpt/native/contract',
    'check/wpt/native/contract.mts',
    ['--check'],
    { externalGit: true },
  ],
  ['wpt/scope', 'check/wpt/scope.mts', [], { externalGit: true }],
] as const

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  state.main = true
  state.exists = true
  state.argv = ['node', 'fixture.mts']
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.stubGlobal(
    'process',
    new Proxy(process, {
      get(target, property) {
        return property === 'argv' ? state.argv : Reflect.get(target, property)
      },
    }),
  )
})

const direct = [
  ['ai/favicon', true],
  ['build'],
  ['catalog'],
  ['external-tools'],
  ['schema', true],
  ['workflows'],
] as const
for (let i = 0, length = direct.length; i < length; i += 1) {
  const [name, check] = direct[i]!
  test(`${name} runs its owning validation operation`, async () => {
    state.entry = `/scripts/${name}/check.mts`
    const entry = `../../../scripts/${name}/check.mts`
    await import(entry)
    expect(state.task).toHaveBeenCalledExactlyOnceWith(
      ...(check === undefined ? [name] : [name, check]),
    )
  })
  test(`${name} help and imports avoid validation side effects`, async () => {
    state.entry = `/scripts/${name}/check.mts`
    state.argv.push('--help')
    const entry = `../../../scripts/${name}/check.mts`
    await import(entry)
    vi.resetModules()
    state.main = false
    state.argv.pop()
    await import(entry)
    expect(state.task).not.toHaveBeenCalled()
  })
}

test('coverage checks only run when execution evidence exists', async () => {
  state.entry = '/scripts/coverage/check.mts'
  state.exists = false
  await import('../../../scripts/coverage/check.mts')
  expect(state.run).not.toHaveBeenCalled()
  vi.resetModules()
  state.exists = true
  await import('../../../scripts/coverage/check.mts')
  expect(state.run).toHaveBeenCalledExactlyOnceWith(
    path.join(REPO_ROOT, 'scripts/gen/coverage-badge.mts'),
    ['--check'],
  )
  vi.resetModules()
  state.argv.push('--help')
  await import('../../../scripts/coverage/check.mts')
  expect(state.run).toHaveBeenCalledOnce()
})
afterEach(() => vi.unstubAllGlobals())

for (let i = 0, length = routes.length; i < length; i += 1) {
  const [name, target, args, options] = routes[i]!
  test(`${name} delegates to its validator in check mode`, async () => {
    const entry = `../../../scripts/${name}/check.mts`
    state.entry = `/scripts/${name}/check.mts`
    await import(entry)
    const call = [
      path.join(REPO_ROOT, 'scripts', target),
      args,
      ...(options ? [options] : []),
    ]
    expect(state.run).toHaveBeenCalledExactlyOnceWith(...call)
  })
  test(`${name} help and library imports never start a validator`, async () => {
    process.argv.push('--help')
    const entry = `../../../scripts/${name}/check.mts`
    state.entry = `/scripts/${name}/check.mts`
    await import(entry)
    expect(state.run).not.toHaveBeenCalled()
    vi.resetModules()
    state.main = false
    await import(entry)
    expect(state.run).not.toHaveBeenCalled()
  })
}

test('type checking uses the pinned compiler and repository config', async () => {
  state.entry = '/scripts/type/check.mts'
  await import('../../../scripts/type/check.mts')
  expect(state.run).toHaveBeenCalledExactlyOnceWith(
    process.platform === 'win32' ? TSC_CLI_PATH : TSRS_CLI_PATH,
    ['--noEmit', '-p', TYPECHECK_CONFIG_PATH],
  )
  vi.resetModules()
  process.argv.push('--help')
  await import('../../../scripts/type/check.mts')
  expect(state.run).toHaveBeenCalledOnce()
})
