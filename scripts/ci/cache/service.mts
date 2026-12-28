import {
  closeSync,
  createReadStream,
  createWriteStream,
  openSync,
  readSync,
} from 'node:fs'
import { Readable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { setTimeout } from 'node:timers/promises'
import { requireHttps } from '../artifact/service.mts'

export interface CacheServiceConfig {
  url: string
  token: string
}

const BLOCK_SIZE_BYTES = 32 * 1024 * 1024
const UPLOAD_CONCURRENCY = 4

export function readCacheService(env = process.env): CacheServiceConfig {
  const url = env['ACTIONS_RESULTS_URL'] ?? ''
  const token = env['ACTIONS_RUNTIME_TOKEN'] ?? ''
  requireHttps(url)
  if (!token) {
    throw new Error('The Actions cache runtime token is missing.')
  }
  return { url, token }
}

export async function cacheTwirpPost(
  config: CacheServiceConfig,
  method:
    | 'GetCacheEntryDownloadURL'
    | 'CreateCacheEntry'
    | 'FinalizeCacheEntryUpload',
  body: object,
  request: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const url = new URL(
    `/twirp/github.actions.results.api.v1.CacheService/${method}`,
    requireHttps(config.url),
  )
  for (let attempt = 0; ; attempt += 1) {
    let response: Response
    try {
      response = await request(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
        headers: {
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    } catch {
      if (attempt === 2) {
        throw new Error(`Cache ${method} request failed.`)
      }
      await setTimeout(1000 * (attempt + 1))
      continue
    }
    if (!response.ok) {
      if (response.status >= 500 && attempt < 2) {
        await response.body?.cancel()
        await setTimeout(1000 * (attempt + 1))
        continue
      }
      await response.body?.cancel()
      throw new Error(`Cache ${method} failed: HTTP ${response.status}.`)
    }
    return (await response.json()) as Record<string, unknown>
  }
}

export async function downloadCacheArchive(
  signedUrl: string,
  destPath: string,
  request: typeof fetch = fetch,
): Promise<void> {
  try {
    const response = await request(requireHttps(signedUrl), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15 * 60_000),
    })
    if (!response.ok || !response.body) {
      throw new Error('Download failed')
    }
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      createWriteStream(destPath),
    )
  } catch {
    throw new Error('Cache archive download failed.')
  }
}

export async function uploadSingleBlob(
  signedUrl: string,
  filePath: string,
  sizeBytes: number,
  request: typeof fetch,
): Promise<void> {
  const stream = createReadStream(filePath)
  try {
    const options: RequestInit & { duplex: 'half' } = {
      method: 'PUT',
      redirect: 'error',
      signal: AbortSignal.timeout(30 * 60_000),
      headers: {
        'Content-Length': String(sizeBytes),
        'x-ms-blob-type': 'BlockBlob',
      },
      body: stream as unknown as BodyInit,
      duplex: 'half',
    }
    const response = await request(requireHttps(signedUrl), options)
    if (!response.ok) {
      throw new Error('Upload failed')
    }
    await response.body?.cancel()
  } catch {
    throw new Error('Cache archive upload failed.')
  } finally {
    stream.destroy()
    await finished(stream, { cleanup: true }).catch(() => {})
  }
}

export function blockUrl(
  signedUrl: string,
  params: Record<string, string>,
): URL {
  const parsed = requireHttps(signedUrl)
  for (const [k, v] of Object.entries(params)) {
    parsed.searchParams.set(k, v)
  }
  return parsed
}

export function readChunkSync(
  fd: number,
  offset: number,
  length: number,
): Buffer {
  const buffer = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const bytesRead = readSync(
      fd,
      buffer,
      filled,
      length - filled,
      offset + filled,
    )
    if (!bytesRead) {
      break
    }
    filled += bytesRead
  }
  return filled === length ? buffer : buffer.subarray(0, filled)
}

export async function uploadChunkedBlob(
  signedUrl: string,
  filePath: string,
  sizeBytes: number,
  request: typeof fetch,
): Promise<void> {
  const blockCount = Math.ceil(sizeBytes / BLOCK_SIZE_BYTES)
  const blockIds: string[] = Array.from({ length: blockCount }, (_, i) =>
    Buffer.from(String(i).padStart(12, '0')).toString('base64'),
  )
  const fd = openSync(filePath, 'r')
  try {
    let nextIndex = 0
    const worker = async () => {
      while (nextIndex < blockCount) {
        const index = nextIndex
        nextIndex += 1
        const offset = index * BLOCK_SIZE_BYTES
        const length = Math.min(BLOCK_SIZE_BYTES, sizeBytes - offset)
        const chunk = readChunkSync(fd, offset, length)
        const url = blockUrl(signedUrl, {
          comp: 'block',
          blockid: blockIds[index]!,
        })
        const res = await request(url, {
          method: 'PUT',
          redirect: 'error',
          signal: AbortSignal.timeout(10 * 60_000),
          headers: { 'Content-Length': String(chunk.length) },
          body: chunk as unknown as BodyInit,
        })
        if (!res.ok) {
          await res.body?.cancel()
          throw new Error('Block upload failed')
        }
        await res.body?.cancel()
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(UPLOAD_CONCURRENCY, blockCount) }, () =>
        worker(),
      ),
    )
    const xml =
      '<?xml version="1.0" encoding="utf-8"?><BlockList>' +
      blockIds.map(id => `<Latest>${id}</Latest>`).join('') +
      '</BlockList>'
    const commitRes = await request(
      blockUrl(signedUrl, { comp: 'blocklist' }),
      {
        method: 'PUT',
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
        headers: {
          'Content-Type': 'application/xml',
          'Content-Length': String(Buffer.byteLength(xml)),
        },
        body: xml,
      },
    )
    if (!commitRes.ok) {
      await commitRes.body?.cancel()
      throw new Error('Block list commit failed')
    }
    await commitRes.body?.cancel()
  } catch {
    throw new Error('Chunked cache archive upload failed.')
  } finally {
    closeSync(fd)
  }
}

export async function uploadCacheArchive(
  signedUrl: string,
  filePath: string,
  sizeBytes: number,
  request: typeof fetch = fetch,
): Promise<void> {
  if (sizeBytes <= BLOCK_SIZE_BYTES) {
    return uploadSingleBlob(signedUrl, filePath, sizeBytes, request)
  }
  return uploadChunkedBlob(signedUrl, filePath, sizeBytes, request)
}
