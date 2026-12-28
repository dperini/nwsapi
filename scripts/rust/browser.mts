import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { executeRustBuild } from './build.mts'
import { readRustBudgets } from './pipeline.mts'

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
}

export function contentTypeFor(filePath: string) {
  return MIME_TYPES[path.extname(filePath)] ?? 'application/octet-stream'
}

export function resolveSpeedAsset(
  urlPath: string,
  root: string,
  wasmDir: string,
) {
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
  } else if (rel.startsWith('wasm/')) {
    base = wasmDir
    sub = rel.slice('wasm/'.length)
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

export function startSpeedServer(root: string, wasmDir: string, port: number) {
  const server = http.createServer((req, res) => {
    const file = resolveSpeedAsset(req.url ?? '/', root, wasmDir)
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
    console.log(`NWSAPI browser benchmark: http://127.0.0.1:${port}/`)
  })
  return server
}

export function runBenchBrowser(options: {
  root?: string | undefined
  port?: number | undefined
  skipBuild?: boolean | undefined
  dryRun?: boolean | undefined
  quiet?: boolean | undefined
  build?: typeof executeRustBuild | undefined
  startServer?: typeof startSpeedServer | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const port = options.port ?? 8005
  const budgets = readRustBudgets(root)
  const wasmDir = path.join(root, budgets.targets.wasm.outDir)
  const build = options.build ?? executeRustBuild
  if (options.dryRun) {
    const buildPreview = build({ target: 'wasm', dryRun: true, root })
    return createResult({
      command: 'bench:browser',
      status: 'preview',
      startedAt,
      data: { port, wasmDir, build: buildPreview.data },
      nextAction: 'pnpm run bench:browser',
    })
  }
  if (!options.skipBuild) {
    const buildResult = build({
      target: 'wasm',
      root,
      quiet: options.quiet,
    })
    if (buildResult.status === 'failed') {
      return createResult({
        command: 'bench:browser',
        status: 'failed',
        startedAt,
        findings: buildResult.findings,
        data: { port, wasmDir },
        nextAction: buildResult.nextAction,
      })
    }
  }
  const startServer = options.startServer ?? startSpeedServer
  startServer(root, wasmDir, port)
  return createResult({
    command: 'bench:browser',
    status: 'passed',
    startedAt,
    data: { port, wasmDir, url: `http://127.0.0.1:${port}/` },
    nextAction: null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'bench:browser',
      brief: message`Build nwsapi-wasm via rust:build and serve bench/ over HTTP.`,
      description: 'Build browser WASM artifact and serve benchmark harness.',
      mutates: false,
      extraParsers: {
        port: optional(option('--port', string())),
        skipBuild: withDefault(flag('--skip-build'), false),
      },
      extraOptions: ['--port', '--skip-build'],
    },
    args,
    values =>
      runBenchBrowser({
        root,
        port: values.port ? Number(values.port) : 8005,
        skipBuild: values.skipBuild,
        dryRun: values.dryRun,
        quiet: values.json,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
