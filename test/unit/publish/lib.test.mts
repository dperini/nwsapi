import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  nextVersion,
  packDetails,
  registryJson,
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

test('registryJson uses abbreviated packument, TTL/ETag cache, and Retry-After backoff', async () => {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-pub-cache-'))
  try {
    let calls = 0
    const seenHeaders: Record<string, string>[] = []
    const packument = { 'dist-tags': { latest: '2.2.28' }, versions: {} }
    const fetchImpl = async (_url: unknown, init?: RequestInit) => {
      calls += 1
      seenHeaders.push((init?.headers as Record<string, string>) ?? {})
      if (calls === 1) {
        return new Response(JSON.stringify(packument), {
          status: 200,
          headers: { etag: '"v1"' },
        })
      }
      if (calls === 2) {
        return new Response(null, { status: 304 })
      }
      if (calls === 3) {
        return new Response(null, { status: 429, headers: { 'retry-after': '1' } })
      }
      return new Response(JSON.stringify({ version: '2.2.29' }), { status: 200 })
    }
    const sleeps: number[] = []
    const sleep = async (ms: number) => {
      sleeps.push(ms)
    }

    const first = await registryJson('', { ttlMs: 60_000, cacheDir, fetchImpl, sleep })
    assert.deepEqual(first, packument)
    assert.equal(seenHeaders[0].accept, 'application/vnd.npm.install-v1+json')

    const ttlHit = await registryJson('', { ttlMs: 60_000, cacheDir, fetchImpl, sleep })
    assert.deepEqual(ttlHit, packument)
    assert.equal(calls, 1)

    const revalidated = await registryJson('', { ttlMs: 0, cacheDir, fetchImpl, sleep })
    assert.deepEqual(revalidated, packument)
    assert.equal(calls, 2)
    assert.equal(seenHeaders[1]['if-none-match'], '"v1"')

    const retried = await registryJson('/2.2.29', { ttlMs: 0, cacheDir, fetchImpl, sleep })
    assert.deepEqual(retried, { version: '2.2.29' })
    assert.equal(calls, 4)
    assert.deepEqual(sleeps, [1000])
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})
