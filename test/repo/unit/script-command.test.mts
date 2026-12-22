import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import path from 'node:path'
import type * as NodeFs from 'node:fs'

const state = vi.hoisted(() => ({
  target: '',
  coverage: false,
  node: vi.fn(),
  tasks: vi.fn(),
  tool: vi.fn(),
  check: vi.fn(),
}))
vi.mock('../../../scripts/lib/run-node.mts', () => ({
  isMainModule: (url: string) => url === state.target,
  runNode: state.node,
}))
vi.mock('../../../scripts/lib/task.mts', () => ({ runTasks: state.tasks }))
vi.mock('../../../scripts/lib/run-tool.mts', () => ({
  runTool: state.tool,
}))
vi.mock('../../../scripts/lib/tooling-scope.mts', () => ({
  toolingFiles: () => ['src/fixture.mts'],
}))
vi.mock('../../../scripts/check/run.mts', () => ({
  checkCode: state.check,
}))
vi.mock('../../../scripts/dependency/update.mts', () => ({
  updateArgs: vi.fn(),
  updateDependencies: vi.fn(),
  updateReferences: vi.fn(),
}))
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof NodeFs>()
  return {
    ...actual,
    globSync: () => ['.config/fixture.json'],
    existsSync: () => state.coverage,
    readFileSync: ((filePath: unknown, ...rest: unknown[]) =>
      typeof filePath === 'string' &&
      filePath.endsWith('coverage-summary.json') &&
      state.coverage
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

function argv(args: string[]) {
  vi.stubGlobal(
    'process',
    new Proxy(process, {
      get(target, property) {
        return property === 'argv'
          ? ['node', 'command.mts', ...args]
          : Reflect.get(target, property)
      },
    }),
  )
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  state.target = ''
  state.coverage = false
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => vi.unstubAllGlobals())

test('compatibility entrypoints forward arguments only when directly invoked', async () => {
  argv(['--check'])
  await import('../../../scripts/check.mts')
  await import('../../../scripts/update.mts')
  expect(state.node).not.toHaveBeenCalled()
  vi.resetModules()
  state.target = new URL('../../../scripts/check.mts', import.meta.url).href
  await import('../../../scripts/check.mts')
  expect(state.node).toHaveBeenLastCalledWith(expect.any(String), ['--check'])
  expect(state.node.mock.calls.at(-1)![0].split(path.sep).slice(-2)).toEqual([
    'check',
    'run.mts',
  ])
  vi.resetModules()
  state.target = new URL('../../../scripts/update.mts', import.meta.url).href
  await import('../../../scripts/update.mts')
  expect(state.node).toHaveBeenLastCalledWith(expect.any(String), ['--check'])
  expect(state.node.mock.calls.at(-1)![0].split(path.sep).slice(-2)).toEqual([
    'update',
    'run.mts',
  ])
})

test('the updater handles ordinary runs, check mode, help, and invalid arguments', async () => {
  await import('../../../scripts/update/run.mts')
  expect(state.tasks).not.toHaveBeenCalled()
  const inputs = [[], ['--check'], ['--help'], ['--invalid']]
  for (let i = 0, length = inputs.length; i < length; i += 1) {
    vi.resetModules()
    state.target = new URL(
      '../../../scripts/update/run.mts',
      import.meta.url,
    ).href
    argv(inputs[i]!)
    const loading = import('../../../scripts/update/run.mts')
    if (i === 3) {
      await expect(loading).rejects.toBeInstanceOf(Error)
    } else {
      await loading
    }
  }
  expect(state.tasks.mock.calls).toEqual([
    ['update', []],
    ['update', ['--check']],
  ])
})

test('format forwards discovered inputs and command options to the pinned formatter', async () => {
  state.target = new URL('../../../scripts/format.mts', import.meta.url).href
  argv(['--check'])
  await import('../../../scripts/format.mts')
  expect(state.tool).toHaveBeenCalledWith([
    'node_modules/oxfmt/bin/oxfmt',
    '--config',
    '.config/oxfmt.json',
    'src/fixture.mts',
    '.config/fixture.json',
    '--check',
  ])
})

test('fix runs formatting and final checks even when lint fixes initially report errors', async () => {
  const { fixCode } = await import('../../../scripts/fix.mts')
  const run = vi.fn()
  run.mockImplementationOnce(() => {
    throw new Error('fixture')
  })
  fixCode(run)
  expect(run.mock.calls.map(call => call[1])).toEqual([
    ['--fix'],
    [],
    [],
    ['--fix'],
  ])
  expect(state.check).toHaveBeenCalledWith(run)
  fixCode()
  expect(state.check).toHaveBeenLastCalledWith(state.node)
})

test('fix accepts its compatibility flag and rejects unrelated command options', async () => {
  state.target = new URL('../../../scripts/fix.mts', import.meta.url).href
  argv(['--all'])
  await import('../../../scripts/fix.mts')
  expect(state.check).toHaveBeenCalledOnce()
  vi.resetModules()
  argv(['--invalid'])
  await expect(import('../../../scripts/fix.mts')).rejects.toBeInstanceOf(Error)
})

test('type checking shows help without launching the compiler and otherwise forwards its pinned configuration', async () => {
  await import('../../../scripts/type/check.mts')
  const inputs = [['--help'], []]
  for (let i = 0, length = inputs.length; i < length; i += 1) {
    vi.resetModules()
    state.target = new URL(
      '../../../scripts/type/check.mts',
      import.meta.url,
    ).href
    argv(inputs[i]!)
    await import('../../../scripts/type/check.mts')
  }
  expect(state.node).toHaveBeenCalledOnce()
  expect(state.node).toHaveBeenCalledWith(expect.any(String), [
    '--noEmit',
    '-p',
    expect.any(String),
  ])
})

test('coverage badge validation launches only when a saved report exists', async () => {
  await import('../../../scripts/coverage/check.mts')
  const inputs = [['--help'], [], []]
  for (let i = 0, length = inputs.length; i < length; i += 1) {
    vi.resetModules()
    state.target = new URL(
      '../../../scripts/coverage/check.mts',
      import.meta.url,
    ).href
    state.coverage = i === 2
    argv(inputs[i]!)
    await import('../../../scripts/coverage/check.mts')
  }
  expect(state.node).toHaveBeenCalledOnce()
  expect(state.node).toHaveBeenCalledWith(expect.any(String), ['--check'])
})
