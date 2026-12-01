import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL('../..', import.meta.url)),
)

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
}

export function contentTypeFor(filePath: string) {
  return MIME_TYPES[path.extname(filePath)] ?? 'application/octet-stream'
}

export function resolveSpeedAsset(urlPath: string, root: string) {
  const clean = urlPath.split('?')[0] ?? '/'
  const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '')
  if (rel.split('/').includes('..')) {
    return undefined
  }
  const base = rel.startsWith('src/')
    ? path.join(root, 'src')
    : path.join(root, 'test/speed')
  const sub = rel.startsWith('src/') ? rel.slice('src/'.length) : rel
  const resolved = path.resolve(base, sub)
  if (!resolved.startsWith(path.resolve(base) + path.sep)) {
    return undefined
  }
  return existsSync(resolved) ? resolved : undefined
}

export function startSpeedServer(root: string, port: number) {
  const server = http.createServer((req, res) => {
    const file = resolveSpeedAsset(req.url ?? '/', root)
    if (!file) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'Content-Type': contentTypeFor(file) })
    res.end(readFileSync(file))
  })
  server.listen(port, '127.0.0.1', () => {
    console.log(`NWSAPI speed benchmark: http://127.0.0.1:${port}/`)
  })
  return server
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    help: { type: 'boolean', short: 'h', default: false },
    port: { type: 'string', default: '8005' },
    'dry-run': { type: 'boolean', default: false },
  },
  strict: true,
})

if (values.help) {
  console.log('Usage: node scripts/bench/speed.mts [--port <number>] [--dry-run]')
} else if (values['dry-run']) {
  console.log(
    `Would serve ${path.join(REPO_ROOT, 'test/speed')} at http://127.0.0.1:${Number(values.port)}/`,
  )
} else {
  startSpeedServer(REPO_ROOT, Number(values.port))
}
