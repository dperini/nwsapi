import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  artifactExpiration,
  readArtifactService,
  requireHttps,
} from '../../../scripts/ci/artifact/service.mts'
import { collectFiles, uploadArtifact } from '../../../scripts/ci/artifact/upload.mts'
import {
  computeCacheVersion,
  expandCachePath,
  parseInputLines,
} from '../../../scripts/ci/cache/archive.mts'
import { runCacheRestore, runCacheSave } from '../../../scripts/ci/cache/action.mts'
import {
  compareSemverDesc,
  findInToolCache,
  matchesNodeSpec,
  parseShasums,
} from '../../../scripts/ci/setup-node.mts'

test('setup-node semver matching, toolcache lookup, and SHASUMS parsing work cleanly', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-setup-node-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  assert.equal(matchesNodeSpec('22.18.0', '22'), true)
  assert.equal(matchesNodeSpec('22.18.0', '22.18'), true)
  assert.equal(matchesNodeSpec('22.18.0', '22.18.0'), true)
  assert.equal(matchesNodeSpec('22.18.0', '24'), false)
  assert.equal(compareSemverDesc('22.19.0', '22.18.0') < 0, true)

  const binDir = path.join(tmp, 'node', '22.19.0', process.arch, process.platform === 'win32' ? '' : 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(path.join(binDir, process.platform === 'win32' ? 'node.exe' : 'node'), '')
  const found = findInToolCache('22', tmp)
  assert.equal(found, path.join(tmp, 'node', '22.19.0', process.arch))

  const sums =
    'a'.repeat(64) + '  node-v26.11.0-linux-x64.tar.xz\r\n' +
    'b'.repeat(64) + '  node-v26.11.0-darwin-arm64.tar.gz\n'
  assert.equal(parseShasums(sums, 'node-v26.11.0-linux-x64.tar.xz'), 'a'.repeat(64))
  assert.throws(() => parseShasums(sums, 'missing.tar.xz'), /not found/)
})

test('cache helpers expand home paths, compute deterministic versions, and round-trip restore/save', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-cache-test-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  assert.deepEqual(parseInputLines('a\r\n\n  b  \n'), ['a', 'b'])
  assert.equal(expandCachePath('~/.npm', '/work', '/home/test'), path.join('/home/test', '.npm'))
  assert.equal(
    computeCacheVersion(['~/.npm'], 'gzip', 'linux'),
    computeCacheVersion(['~/.npm'], 'gzip', 'linux'),
  )

  const cachedDir = path.join(tmp, 'cached')
  mkdirSync(cachedDir, { recursive: true })
  writeFileSync(path.join(cachedDir, 'data.txt'), 'hello-cache\n')

  const stateFile = path.join(tmp, 'state.txt')
  const outputFile = path.join(tmp, 'output.txt')
  writeFileSync(stateFile, '')
  writeFileSync(outputFile, '')

  let uploadedBytes: Uint8Array | undefined
  const calls: string[] = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    if (url.endsWith('/GetCacheEntryDownloadURL')) {
      return new Response(JSON.stringify({ ok: false }), { status: 200 })
    }
    if (url.endsWith('/CreateCacheEntry')) {
      return new Response(
        JSON.stringify({ ok: true, signed_upload_url: 'https://blob.example/upload?sig=1' }),
        { status: 200 },
      )
    }
    if (url.startsWith('https://blob.example/upload')) {
      const chunks: Uint8Array[] = []
      if (init?.body) {
        for await (const chunk of init.body as AsyncIterable<Uint8Array>) {
          chunks.push(Buffer.from(chunk))
        }
      }
      uploadedBytes = Buffer.concat(chunks)
      return new Response('', { status: 201 })
    }
    if (url.endsWith('/FinalizeCacheEntryUpload')) {
      return new Response(JSON.stringify({ ok: true, entry_id: '42' }), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }) as typeof fetch

  const restore = await runCacheRestore(
    {
      INPUT_PATH: cachedDir,
      INPUT_KEY: 'test-key-1',
      'INPUT_RESTORE-KEYS': 'test-key-',
      ACTIONS_RESULTS_URL: 'https://results.example',
      ACTIONS_RUNTIME_TOKEN: 'tok',
      GITHUB_STATE: stateFile,
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: tmp,
    },
    mockFetch,
  )
  assert.equal(restore.hit, false)
  assert.ok(readFileSync(outputFile, 'utf8').includes('false'))

  const saved = await runCacheSave(
    {
      STATE_CACHE_PRIMARY_KEY: 'test-key-1',
      STATE_CACHE_VERSION: computeCacheVersion([cachedDir], 'gzip'),
      STATE_CACHE_COMPRESSION: 'gzip',
      STATE_CACHE_PATHS: JSON.stringify([cachedDir]),
      ACTIONS_RESULTS_URL: 'https://results.example',
      ACTIONS_RUNTIME_TOKEN: 'tok',
      RUNNER_TEMP: tmp,
    },
    mockFetch,
  )
  assert.equal(saved, true)
  assert.ok(uploadedBytes && uploadedBytes.byteLength > 0)
  assert.equal(calls.some(c => c.includes('FinalizeCacheEntryUpload')), true)
})

test('upload-artifact validates runtime tokens, packages regular files, and uploads via Twirp', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-artifact-test-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  assert.throws(() => requireHttps('http://insecure.example'), /HTTPS/)
  const payload = Buffer.from(JSON.stringify({ scp: 'Actions.Results:run1:job2' })).toString('base64url')
  const token = `hdr.${payload}.sig`
  const svc = readArtifactService({
    ACTIONS_RESULTS_URL: 'https://results.example',
    ACTIONS_RUNTIME_TOKEN: token,
  })
  assert.equal(svc.workflow_run_backend_id, 'run1')
  assert.equal(svc.workflow_job_run_backend_id, 'job2')
  assert.ok(artifactExpiration(14, { GITHUB_RETENTION_DAYS: '7' }).endsWith('Z'))

  const dir = path.join(tmp, 'diag')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'summary.json'), '{"ok":true}\n')
  const entries = collectFiles(dir)
  assert.equal(entries.length, 1)

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/CreateArtifact')) {
      return new Response(
        JSON.stringify({ ok: true, signed_upload_url: 'https://blob.example/art?sig=1' }),
        { status: 200 },
      )
    }
    if (url.startsWith('https://blob.example/art')) {
      return new Response('', { status: 201 })
    }
    if (url.endsWith('/FinalizeArtifact')) {
      return new Response(JSON.stringify({ ok: true, artifact_id: '99' }), { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }) as typeof fetch

  const id = await uploadArtifact(
    'diag-artifact',
    entries,
    14,
    {
      ACTIONS_RESULTS_URL: 'https://results.example',
      ACTIONS_RUNTIME_TOKEN: token,
      RUNNER_TEMP: tmp,
    },
    mockFetch,
  )
  assert.equal(id, '99')
})
