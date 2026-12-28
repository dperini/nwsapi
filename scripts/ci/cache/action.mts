import crypto from 'node:crypto'
import { appendFileSync, mkdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  computeCacheVersion,
  detectCompression,
  expandCachePath,
  extractCacheArchive,
  packCacheArchive,
  parseInputLines,
  type CacheCompression,
} from './archive.mts'
import {
  cacheTwirpPost,
  downloadCacheArchive,
  readCacheService,
  uploadCacheArchive,
} from './service.mts'

export function writeActionFile(
  filePath: string | undefined,
  key: string,
  value: string,
) {
  if (!filePath) {
    return
  }
  const delimiter = `nwsapi_${crypto.randomUUID()}`
  appendFileSync(filePath, `${key}<<${delimiter}\n${value}\n${delimiter}\n`)
}

export function readStringField(
  record: Record<string, unknown>,
  snake: string,
  camel: string,
): string {
  const value = record[snake] ?? record[camel]
  return typeof value === 'string' ? value : ''
}

export function archiveFilename(compression: CacheCompression): string {
  return compression === 'zstd' ? 'cache.tar.zst' : 'cache.tar.gz'
}

export async function restoreFromService(
  env: NodeJS.ProcessEnv,
  primaryKey: string,
  restoreKeys: string[],
  version: string,
  compression: CacheCompression,
  tempDir: string,
  request: typeof fetch,
): Promise<{ hit: boolean; matchedKey?: string }> {
  const config = readCacheService(env)
  const result = await cacheTwirpPost(
    config,
    'GetCacheEntryDownloadURL',
    { key: primaryKey, restore_keys: restoreKeys, version },
    request,
  )
  const downloadUrl = readStringField(
    result,
    'signed_download_url',
    'signedDownloadUrl',
  )
  const matchedKey = readStringField(result, 'matched_key', 'matchedKey')
  if (result['ok'] !== true || !downloadUrl) {
    console.log(`Cache not found for key: ${primaryKey}`)
    return { hit: false }
  }
  mkdirSync(tempDir, { recursive: true })
  const archivePath = path.join(tempDir, archiveFilename(compression))
  await downloadCacheArchive(downloadUrl, archivePath, request)
  const sizeMb = (statSync(archivePath).size / (1024 * 1024)).toFixed(1)
  extractCacheArchive(archivePath, compression)
  const exactHit = matchedKey === primaryKey
  writeActionFile(env['GITHUB_STATE'], 'CACHE_MATCHED_KEY', matchedKey)
  console.log(`Cache restored from key ${matchedKey} (${sizeMb} MB)`)
  return { hit: exactHit, matchedKey }
}

export async function runCacheRestore(
  env = process.env,
  request: typeof fetch = fetch,
): Promise<{ hit: boolean; matchedKey?: string }> {
  const rawPaths = parseInputLines(env['INPUT_PATH'])
  const primaryKey = env['INPUT_KEY']?.trim() ?? ''
  const restoreKeys = parseInputLines(env['INPUT_RESTORE-KEYS'])
  if (!primaryKey || rawPaths.length === 0) {
    throw new Error('Cache action requires both `path` and `key` inputs.')
  }
  const resolvedPaths = rawPaths.map(entry => expandCachePath(entry))
  const compression = detectCompression()
  const version = computeCacheVersion(rawPaths, compression)
  const stateFile = env['GITHUB_STATE']
  const outputFile = env['GITHUB_OUTPUT']

  writeActionFile(stateFile, 'CACHE_PATHS', JSON.stringify(resolvedPaths))
  writeActionFile(stateFile, 'CACHE_PRIMARY_KEY', primaryKey)
  writeActionFile(stateFile, 'CACHE_VERSION', version)
  writeActionFile(stateFile, 'CACHE_COMPRESSION', compression)

  const tempDir = path.join(
    env['RUNNER_TEMP'] ?? os.tmpdir(),
    `nwsapi-cache-${crypto.randomUUID()}`,
  )
  try {
    const outcome = await restoreFromService(
      env,
      primaryKey,
      restoreKeys,
      version,
      compression,
      tempDir,
      request,
    )
    writeActionFile(outputFile, 'cache-hit', outcome.hit ? 'true' : 'false')
    return outcome
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.warn(`::warning::Cache restore skipped: ${detail}`)
    writeActionFile(outputFile, 'cache-hit', 'false')
    return { hit: false }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function saveToService(
  env: NodeJS.ProcessEnv,
  primaryKey: string,
  version: string,
  archivePath: string,
  request: typeof fetch,
): Promise<boolean> {
  const sizeBytes = statSync(archivePath).size
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1)
  const config = readCacheService(env)
  const created = await cacheTwirpPost(
    config,
    'CreateCacheEntry',
    { key: primaryKey, version },
    request,
  )
  const uploadUrl = readStringField(
    created,
    'signed_upload_url',
    'signedUploadUrl',
  )
  if (created['ok'] !== true || !uploadUrl) {
    const reason =
      typeof created['message'] === 'string'
        ? created['message']
        : 'already exists'
    console.log(`Cache entry was not reserved for ${primaryKey}: ${reason}`)
    return false
  }
  await uploadCacheArchive(uploadUrl, archivePath, sizeBytes, request)
  await cacheTwirpPost(
    config,
    'FinalizeCacheEntryUpload',
    { key: primaryKey, version, size_bytes: String(sizeBytes) },
    request,
  )
  console.log(`Cache saved with key ${primaryKey} (${sizeMb} MB)`)
  return true
}

interface CacheSaveState {
  primaryKey: string
  version: string
  compression: CacheCompression
  resolvedPaths: string[]
}

export function readSaveState(env: NodeJS.ProcessEnv): CacheSaveState | null {
  const primaryKey = env['STATE_CACHE_PRIMARY_KEY']?.trim() ?? ''
  const matchedKey = env['STATE_CACHE_MATCHED_KEY']?.trim() ?? ''
  const version = env['STATE_CACHE_VERSION']?.trim() ?? ''
  const rawPaths = env['STATE_CACHE_PATHS']
  if (!primaryKey || !version || !rawPaths) {
    return null
  }
  if (matchedKey && matchedKey === primaryKey) {
    console.log(
      `Cache hit occurred on primary key ${primaryKey}, not saving cache.`,
    )
    return null
  }
  const compression = (env['STATE_CACHE_COMPRESSION']?.trim() ||
    'gzip') as CacheCompression
  return {
    primaryKey,
    version,
    compression,
    resolvedPaths: JSON.parse(rawPaths) as string[],
  }
}

export async function runCacheSave(
  env = process.env,
  request: typeof fetch = fetch,
): Promise<boolean> {
  const state = readSaveState(env)
  if (!state) {
    return false
  }
  const tempDir = path.join(
    env['RUNNER_TEMP'] ?? os.tmpdir(),
    `nwsapi-cache-save-${crypto.randomUUID()}`,
  )
  try {
    mkdirSync(tempDir, { recursive: true })
    const archivePath = path.join(tempDir, archiveFilename(state.compression))
    if (
      !packCacheArchive(state.resolvedPaths, archivePath, state.compression)
    ) {
      console.log('No cache paths exist on disk; skipping cache save.')
      return false
    }
    return await saveToService(
      env,
      state.primaryKey,
      state.version,
      archivePath,
      request,
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.warn(`::warning::Cache save skipped: ${detail}`)
    return false
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
