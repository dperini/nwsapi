import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'

const parser = object({
  port: optional(option('--port', string())),
  dryRun: withDefault(flag('--dry-run'), false),
  json: withDefault(flag('--json'), false),
})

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
  const rel = clean === '/' ? 'browser/index.html' : clean.replace(/^\/+/, '')
  if (rel.split('/').includes('..')) {
    return undefined
  }
  let base = path.join(root, 'bench')
  let sub = rel
  if (rel.startsWith('dist/')) {
    base = path.join(root, 'dist')
    sub = rel.slice('dist/'.length)
  } else if (rel === 'vendor/mitata.mjs') {
    base = path.join(root, 'node_modules', 'mitata', 'src')
    sub = 'main.mjs'
  } else if (rel.startsWith('vendor/')) {
    base = path.join(root, 'node_modules', 'mitata', 'src')
    sub = rel.slice('vendor/'.length)
  }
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
    res.writeHead(200, {
      'Content-Type': contentTypeFor(file),
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    })
    res.end(readFileSync(file))
  })
  server.listen(port, '127.0.0.1', () => {
    console.log(`NWSAPI speed benchmark: http://127.0.0.1:${port}/`)
  })
  return server
}

export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const values = runCli(
    parser,
    'bench:speed',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Serve bench/ over HTTP with Node.js (no PHP).`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const port = Number(values.port ?? 8005)
  if (values.dryRun) {
    console.log(
      values.json
        ? JSON.stringify({
            schemaVersion: 1,
            type: 'preview',
            command: 'bench:speed',
            port,
            root: path.join(root, 'bench'),
          })
        : `Would serve ${path.join(root, 'bench')} at http://127.0.0.1:${port}/`,
    )
    return 0
  }
  startSpeedServer(root, port)
  return 0
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
