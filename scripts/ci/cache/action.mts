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

function writeActionFile(filePath: string | undefined, key: string, value: string) {
  if (!filePath) return
  const delimiter = `nwsapi_${crypto.randomUUID()}`
  appendFileSync(filePath, `${key}<<${delimiter}\n${value}\n${delimiter}\n`)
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
    const config = readCacheService(env)
    const result = await cacheTwirpPost(
      config,
      'GetCacheEntryDownloadURL',
      {
        key: primaryKey,
        restore_keys: restoreKeys,
        version,
      },
      request,
    )
    const downloadUrl =
      result['signed_download_url'] ?? result['signedDownloadUrl']
    const matchedKey = String(
      result['matched_key'] ?? result['matchedKey'] ?? '',
    )
    if (result['ok'] !== true || typeof downloadUrl !== 'string' || !downloadUrl) {
      console.log(`Cache not found for key: ${primaryKey}`)
      writeActionFile(outputFile, 'cache-hit', 'false')
      return { hit: false }
    }
    mkdirSync(tempDir, { recursive: true })
    const archivePath = path.join(
      tempDir,
      compression === 'zstd' ? 'cache.tar.zst' : 'cache.tar.gz',
    )
    await downloadCacheArchive(downloadUrl, archivePath, request)
    const sizeMb = (statSync(archivePath).size / (1024 * 1024)).toFixed(1)
    extractCacheArchive(archivePath, compression)
    const exactHit = matchedKey === primaryKey
    writeActionFile(stateFile, 'CACHE_MATCHED_KEY', matchedKey)
    writeActionFile(outputFile, 'cache-hit', exactHit ? 'true' : 'false')
    console.log(`Cache restored from key ${matchedKey} (${sizeMb} MB)`)
    return { hit: exactHit, matchedKey }
  } catch (error) {
    console.warn(
      `::warning::Cache restore skipped: ${error instanceof Error ? error.message : String(error)}`,
    )
    writeActionFile(outputFile, 'cache-hit', 'false')
    return { hit: false }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function runCacheSave(
  env = process.env,
  request: typeof fetch = fetch,
): Promise<boolean> {
  const primaryKey = env['STATE_CACHE_PRIMARY_KEY']?.trim() ?? ''
  const matchedKey = env['STATE_CACHE_MATCHED_KEY']?.trim() ?? ''
  const version = env['STATE_CACHE_VERSION']?.trim() ?? ''
  const compression = (env['STATE_CACHE_COMPRESSION']?.trim() || 'gzip') as CacheCompression
  const rawPaths = env['STATE_CACHE_PATHS']
  if (!primaryKey || !version || !rawPaths) {
    return false
  }
  if (matchedKey && matchedKey === primaryKey) {
    console.log(
      `Cache hit occurred on primary key ${primaryKey}, not saving cache.`,
    )
    return false
  }
  const resolvedPaths = JSON.parse(rawPaths) as string[]
  const tempDir = path.join(
    env['RUNNER_TEMP'] ?? os.tmpdir(),
    `nwsapi-cache-save-${crypto.randomUUID()}`,
  )
  try {
    mkdirSync(tempDir, { recursive: true })
    const archivePath = path.join(
      tempDir,
      compression === 'zstd' ? 'cache.tar.zst' : 'cache.tar.gz',
    )
    if (!packCacheArchive(resolvedPaths, archivePath, compression)) {
      console.log('No cache paths exist on disk; skipping cache save.')
      return false
    }
    const sizeBytes = statSync(archivePath).size
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1)
    const config = readCacheService(env)
    const created = await cacheTwirpPost(
      config,
      'CreateCacheEntry',
      { key: primaryKey, version },
      request,
    )
    const uploadUrl =
      created['signed_upload_url'] ?? created['signedUploadUrl']
    if (created['ok'] !== true || typeof uploadUrl !== 'string' || !uploadUrl) {
      console.log(
        `Cache entry was not reserved for ${primaryKey}: ${String(created['message'] ?? 'already exists')}`,
      )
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
  } catch (error) {
    console.warn(
      `::warning::Cache save skipped: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
