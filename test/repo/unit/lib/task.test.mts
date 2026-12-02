import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, expect, test, vi } from 'vitest'
import { discoverTasks, runTasks } from '../../../../scripts/lib/task.mts'
import { runNode } from '../../../../scripts/lib/run-node.mts'
import type * as RepoPaths from '../../../../scripts/lib/paths.mts'
import type * as NodeRunner from '../../../../scripts/lib/run-node.mts'

const state = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  return {
    root: mkdtempSync(join(tmpdir(), 'nwsapi-task-test-')),
  }
})
vi.mock('../../../../scripts/lib/paths.mts', async importOriginal => ({
  ...(await importOriginal<typeof RepoPaths>()),
  REPO_ROOT: state.root,
}))
vi.mock('../../../../scripts/lib/run-node.mts', async importOriginal => ({
  ...(await importOriginal<typeof NodeRunner>()),
  runNode: vi.fn(),
}))
afterAll(() => rmSync(state.root, { recursive: true, force: true }))

function fixture(scripts: Record<string, string> = {}) {
  rmSync(state.root, { recursive: true, force: true })
  mkdirSync(path.join(state.root, 'scripts/lint'), { recursive: true })
  writeFileSync(
    path.join(state.root, 'package.json'),
    JSON.stringify({ scripts }),
  )
  writeFileSync(path.join(state.root, 'scripts/lint/check.mts'), '')
}

test('task discovery combines package-owned lanes with nested shared tasks and excludes root delegates', () => {
  fixture({
    'lint:check': 'node scripts/run.mts scripts/lint/check.mts --strict',
    unrelated: 'ignored',
    'setup:check': 'node scripts/setup/doctor.mts',
    'commit:check': 'node scripts/run.mts scripts/git/staged-check.mts',
  })
  writeFileSync(path.join(state.root, 'scripts/check.mts'), '')
  writeFileSync(path.join(state.root, 'scripts/lint/other.mts'), '')
  symlinkSync('lint', path.join(state.root, 'scripts/link'))
  expect(discoverTasks('check')).toEqual([
    {
      name: 'lint:check',
      entry: path.join(state.root, 'scripts/lint/check.mts'),
      args: ['--strict'],
    },
  ])
  mkdirSync(path.join(state.root, 'scripts/contracts'), {
    recursive: true,
  })
  writeFileSync(path.join(state.root, 'scripts/contracts/check.mts'), '')
  expect(discoverTasks('check').map(task => task.name)).toEqual([
    'contracts',
    'lint:check',
  ])
})

test('task discovery rejects malformed commands and missing subject entrypoints', () => {
  const commands = [
    'pnpm run lint',
    'node scripts/run.mts ../outside/check.mts',
    'node scripts/run.mts scripts/missing/check.mts',
  ]
  for (let i = 0, length = commands.length; i < length; i += 1) {
    fixture({ 'lint:check': commands[i]! })
    expect(() => discoverTasks('check')).toThrow()
  }
})

test('task discovery resolves the root once before combining package and filesystem entries', () => {
  fixture({
    'lint:check': 'node scripts/run.mts scripts/lint/check.mts --strict',
  })
  const relativeRoot = path.relative(process.cwd(), state.root)
  expect(discoverTasks('check', relativeRoot)).toEqual([
    {
      name: 'lint:check',
      entry: path.join(state.root, 'scripts/lint/check.mts'),
      args: ['--strict'],
    },
  ])
})

test('update tasks run dependency refresh first and native WPT qualification last', () => {
  fixture({
    'wpt-native:update': 'node scripts/run.mts scripts/wpt/native/update.mts',
    'dependency:update': 'node scripts/run.mts scripts/dependency/update.mts',
  })
  const files = [
    'scripts/wpt/native/update.mts',
    'scripts/dependency/update.mts',
    'scripts/chrome/update.mts',
  ]
  files.forEach(file => {
    mkdirSync(path.dirname(path.join(state.root, file)), { recursive: true })
    writeFileSync(path.join(state.root, file), '')
  })
  expect(discoverTasks('update').map(task => task.name)).toEqual([
    'dependency:update',
    'chrome',
    'wpt-native:update',
  ])
})

test('check lanes collect failures, update lanes stop immediately and runners receive arguments', () => {
  fixture({
    'lint:check': 'node scripts/run.mts scripts/lint/check.mts --strict',
  })
  mkdirSync(path.join(state.root, 'scripts/other'), { recursive: true })
  writeFileSync(path.join(state.root, 'scripts/other/check.mts'), '')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const run = vi.fn()
  runTasks('check', ['--all'], run)
  expect(run).toHaveBeenCalledWith(
    path.join(state.root, 'scripts/lint/check.mts'),
    ['--strict', '--all'],
  )
  runTasks('check')
  expect(runNode).toHaveBeenCalled()
  const failure = Object.assign(new Error('Failure'), { code: 'TEST_FAILURE' })
  const failing = vi.fn(() => {
    throw failure
  })
  expect(() => runTasks('check', [], failing)).toThrow(AggregateError)
  expect(failing).toHaveBeenCalledTimes(2)
  writeFileSync(path.join(state.root, 'scripts/lint/update.mts'), '')
  writeFileSync(path.join(state.root, 'scripts/other/update.mts'), '')
  failing.mockClear()
  expect(() => runTasks('update', [], failing)).toThrow(
    expect.objectContaining({ code: 'TEST_FAILURE' }),
  )
  expect(failing).toHaveBeenCalledOnce()
})
