/*
 * Dependency-free static file server for the upstream WPT checkout.
 *
 * Document root: upstream/wpt — WPT pages use root-absolute paths such as
 * "/resources/testharness.js", so the checkout must be served from "/".
 * The repo itself is mounted under "/_repo/" so that "/_repo/dist/nwsapi.js"
 * and the legacy "/_repo/test/wpt" pages remain reachable from a browser.
 *
 * The port comes from process.env['PORT'] and falls
 * back to 8000, which is what .config/playwright.config.mts expects. PORT=0 asks
 * the OS for an ephemeral port. The server binds 127.0.0.1 only.
 */
import { createReadStream, existsSync, realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer } from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { stripTypeScriptTypes } from 'node:module'
import { readFile } from 'node:fs/promises'
import { REPO_ROOT as repoRoot } from './lib/paths.mts'
import { isMainModule } from './lib/run-node.mts'
const docRoot = path.join(repoRoot, 'upstream', 'wpt')

const realRepoRoot = realpathSync(repoRoot)
let realDocRoot = existsSync(docRoot) ? realpathSync(docRoot) : docRoot

export function resolvePort(raw: string | undefined) {
  // Env *presence* decides: PORT=0 is a valid request for an ephemeral port.
  if (raw === undefined || raw.trim() === '') {
    return 8000
  }
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    console.error(
      `Invalid PORT ${JSON.stringify(raw)}: expected an integer between 0 and 65535.`,
    )
    process.exit(1)
  }
  return parsed
}

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.xht': 'application/xhtml+xml; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.xml': 'text/xml; charset=utf-8',
}

export function send(
  res: ServerResponse,
  status: number,
  body: string,
  headers = {},
) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    ...headers,
  })
  res.end(body)
}

// oxlint-disable-next-line eslint/complexity -- Keep request validation and response handling together.
export async function serve(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'method not allowed')
    return
  }

  let pathname
  try {
    pathname = decodeURIComponent(
      new URL(req.url ?? '', 'http://localhost').pathname,
    )
  } catch {
    send(res, 400, 'bad request')
    return
  }

  // Mount /_repo/ -> repository root; everything else -> upstream/wpt.
  let base = docRoot
  let realBase = realDocRoot
  if (pathname === '/_repo' || pathname.startsWith('/_repo/')) {
    base = repoRoot
    realBase = realRepoRoot
    pathname = pathname.slice('/_repo'.length) || '/'
  }

  // Resolve and refuse anything that escapes the base directory.
  let filePath = path.resolve(base, '.' + path.posix.normalize('/' + pathname))
  if (filePath !== base && !filePath.startsWith(base + path.sep)) {
    send(res, 403, 'forbidden')
    return
  }

  try {
    // Resolve symlinks and re-check containment: a symlink placed inside a
    // mount must not be able to serve files from outside it. Escapes get the
    // same 404 as missing files so they don't leak path existence.
    filePath = await realpath(filePath)
    if (filePath !== realBase && !filePath.startsWith(realBase + path.sep)) {
      send(res, 404, `not found: ${pathname}`)
      return
    }
    let info = await stat(filePath)
    if (info.isDirectory()) {
      filePath = await realpath(path.join(filePath, 'index.html'))
      if (!filePath.startsWith(realBase + path.sep)) {
        send(res, 404, `not found: ${pathname}`)
        return
      }
      info = await stat(filePath)
    }
    // Shared browser fixtures use the same TypeScript source as Node tests.
    if (path.extname(filePath) === '.mts') {
      const code = stripTypeScriptTypes(await readFile(filePath, 'utf8'))
      send(res, 200, req.method === 'HEAD' ? '' : code, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache',
      })
      return
    }
    const type =
      CONTENT_TYPES[path.extname(filePath).toLowerCase()] ||
      'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'content-length': info.size,
      'cache-control': 'no-cache',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(filePath)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  } catch {
    send(res, 404, `not found: ${pathname}`)
  }
}

if (isMainModule(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: PORT=8000 pnpm run serve')
    process.exit(0)
  }
  if (!existsSync(docRoot)) {
    console.error('upstream/wpt missing — run: pnpm run upstream:clone')
    process.exit(1)
  }
  realDocRoot = realpathSync(docRoot)
  const port = resolvePort(process.env['PORT'])
  const server = createServer((req, res) => {
    serve(req, res).catch(error => res.destroy(error))
  })
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `Port ${port} is already in use — another scripts/serve.mts (or some other server) ` +
          'is likely running.\nStop it, or pick a different port: PORT=<port> node scripts/serve.mts',
      )
    } else {
      console.error(err)
    }
    process.exit(1)
  })
  server.listen(port, '127.0.0.1', () => {
    console.log(
      `WPT static server listening at http://localhost:${(server.address() as AddressInfo).port}/`,
    )
    console.log(`  document root: ${docRoot}`)
    console.log(`  /_repo/       -> ${repoRoot}`)
  })
}
