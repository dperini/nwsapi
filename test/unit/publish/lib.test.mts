import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  nextVersion,
  packDetails,
  resolveTag,
} from '../../../scripts/publish/lib.mjs'

test('npm pack metadata supports old and current JSON shapes with a useful invalid-output error', () => {
  const packed = { filename: 'nwsapi.tgz', files: [{ path: 'LICENSE' }] }
  for (const response of [[packed], { nwsapi: packed }, packed]) {
    assert.equal(packDetails(response), packed)
  }
  for (const response of [
    undefined,
    [],
    [packed, packed],
    { nwsapi: { files: [{}] } },
  ]) {
    assert.throws(() => packDetails(response), /invalid package metadata/)
  }
})

test('nextVersion and resolveTag support already-bumped versions and smart defaults', () => {
  const unpublished = {
    'dist-tags': { latest: '2.2.28' },
    versions: { '2.2.28': {} },
  }
  const alreadyPublished = {
    'dist-tags': { latest: '2.2.29' },
    versions: { '2.2.28': {}, '2.2.29': {} },
  }
  assert.equal(nextVersion('2.2.29', 'auto', unpublished), '2.2.29')
  assert.equal(nextVersion('2.2.29', 'auto', alreadyPublished), '2.2.30')
  assert.equal(nextVersion('2.2.29', 'current', unpublished), '2.2.29')
  assert.equal(nextVersion('2.2.29', '2.2.29', unpublished), '2.2.29')
  assert.throws(() => nextVersion('2.2.29', '2.2.29', alreadyPublished))
  assert.equal(resolveTag(unpublished, 'auto'), 'latest')
  assert.equal(
    resolveTag({ 'dist-tags': { latest: '3.0.0' } }, 'auto'),
    'v2',
  )
  assert.equal(resolveTag(unpublished, 'v2'), 'v2')
})
