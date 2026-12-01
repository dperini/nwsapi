import { expect, test, vi } from 'vitest'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type * as RepoPaths from '../../../../scripts/lib/paths.mts'
import type * as NodeRunner from '../../../../scripts/lib/run-node.mts'

import { checkNaming } from '../../../../scripts/naming/check.mts'

const state = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  return {
    root: mkdtempSync(join(tmpdir(), 'nwsapi-naming-test-')),
    main: false,
  }
})
vi.mock('../../../../scripts/lib/paths.mts', async importOriginal => ({
  ...(await importOriginal<typeof RepoPaths>()),
  REPO_ROOT: state.root,
  SOURCE_DIR: path.join(state.root, 'src'),
  REPO_SCRIPT_DIR: path.join(state.root, 'scripts'),
}))
vi.mock('../../../../scripts/lib/run-node.mts', async importOriginal => ({
  ...(await importOriginal<typeof NodeRunner>()),
  isMainModule: (url: string) =>
    state.main && url.endsWith('/naming/check.mts'),
}))

test('default naming discovery visits nested source and script trees and ignores symlinks', async t => {
  t.onTestFinished(() => rmSync(state.root, { recursive: true, force: true }))
  mkdirSync(path.join(state.root, 'src/core/compile'), { recursive: true })
  mkdirSync(path.join(state.root, 'scripts/tool'), { recursive: true })
  writeFileSync(path.join(state.root, 'src/core/compile/display.mts'), '')
  writeFileSync(path.join(state.root, 'scripts/tool/run.mts'), '')
  symlinkSync('core', path.join(state.root, 'src/ignored'))
  expect(() => checkNaming()).not.toThrow()
  state.main = true
  try {
    vi.resetModules()
    await import('../../../../scripts/naming/check.mts')
  } finally {
    state.main = false
  }
})

test('naming review detects prefix families whose destination already exists', () => {
  expect(() =>
    checkNaming([
      'src/core/compile-class.mts',
      'src/core/compile-id.mts',
      'src/core/compile-token.mts',
      'src/core/compile/class.mts',
    ]),
  ).toThrow()
})

test('accepts grouped source modules', () => {
  expect(() =>
    checkNaming([
      'src/core/compile/class.mts',
      'src/core/compile/id.mts',
      'src/core/compile/token.mts',
    ]),
  ).not.toThrow()
})

test('rejects an ungrouped source module family', () => {
  expect(() =>
    checkNaming([
      'src/core/compile-class.mts',
      'src/core/compile-id.mts',
      'src/core/compile-token.mts',
    ]),
  ).toThrow()
})

test('rejects a loose module even without a shared filename prefix', () => {
  expect(() => checkNaming(['src/core/factory.mts'])).toThrow()
})

test('rejects a module beside its category directory', () => {
  expect(() =>
    checkNaming([
      'src/core/compile/pseudo.mts',
      'src/core/compile/pseudo/display.mts',
    ]),
  ).toThrow()
})

test('rejects internal declaration files', () => {
  expect(() => checkNaming(['src/core/state/types.d.ts'])).toThrow()
})

test('rejects an ungrouped repository script family', () => {
  expect(() =>
    checkNaming([
      'scripts/bench/query-browser.mts',
      'scripts/bench/query-memory.mts',
      'scripts/bench/query-timing.mts',
    ]),
  ).toThrow()
})
