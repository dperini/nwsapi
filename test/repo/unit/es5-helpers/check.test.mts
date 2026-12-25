import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  checkEs5Helpers,
  findEs5Helpers,
} from '../../../../scripts/build/es5-helpers.mts'
import { inspectEs5Helpers } from '../../../../scripts/es5-helpers/check.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findEs5Helpers detects SWC ES5 runtime helper bindings and ignores clean ES5', () => {
  expect(findEs5Helpers('var x = 1; function select(a) { return a; }')).toEqual(
    [],
  )
  expect(
    findEs5Helpers(
      'function _sliced_to_array(a, i) { return a; } var _ts_spread_array = function() {};',
    ),
  ).toEqual(['_sliced_to_array', '_ts_spread_array'])
  expect(() =>
    checkEs5Helpers(
      'function _create_for_of_iterator_helper() {}',
      'fixture.js',
    ),
  ).toThrow('_create_for_of_iterator_helper')
})

test('inspectEs5Helpers reports missing artifacts and SWC helper violations', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-es5-helpers-'))
  tempDirs.push(root)
  const missing = inspectEs5Helpers(root, ['dist/nwsapi.js'])
  expect(missing.status).toBe('failed')
  expect(missing.findings[0]?.code).toBe('MISSING_ARTIFACT')

  mkdirSync(path.join(root, 'dist'), { recursive: true })
  writeFileSync(
    path.join(root, 'dist/nwsapi.js'),
    'function _to_consumable_array(a) { return a; }\n',
  )
  const dirty = inspectEs5Helpers(root, ['dist/nwsapi.js'])
  expect(dirty.status).toBe('failed')
  expect(dirty.findings[0]?.code).toBe('SWC_ES5_HELPER')

  writeFileSync(path.join(root, 'dist/nwsapi.js'), 'var clean = 1;\n')
  const clean = inspectEs5Helpers(root, ['dist/nwsapi.js'])
  expect(clean.status).toBe('passed')
  expect(clean.findings).toEqual([])
})
