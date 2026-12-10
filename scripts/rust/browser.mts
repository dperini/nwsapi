import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  commandOnPath,
  readRustToolchainChannel,
} from '../setup/rust/toolchain.mts'

const parser = object({
  port: optional(option('--port', string())),
  debug: withDefault(flag('--debug'), false),
  skipBuild: withDefault(flag('--skip-build'), false),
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
  '.wasm': 'application/wasm',
}

export function resolveWasmBindgen() {
  if (commandOnPath('wasm-bindgen')) {
    return 'wasm-bindgen'
  }
  const cargoBin = path.join(
    os.homedir(),
    '.cargo/bin',
    process.platform === 'win32' ? 'wasm-bindgen.exe' : 'wasm-bindgen',
  )
  return existsSync(cargoBin) ? cargoBin : 'wasm-bindgen'
}

export function wasmBuildSteps(
  channel: string,
  outDir: string,
  hasRustup = commandOnPath('rustup'),
  debug = false,
) {
  const prefix = hasRustup ? ['run', channel, 'cargo'] : []
  const profileArgs = debug ? [] : ['--release']
  const targetDir = debug ? 'debug' : 'release'
  const existingWasmFlags =
    process.env['CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS'] ?? ''
  const simdFlag = '-C target-feature=+simd128'
  const wasmRustflags = existingWasmFlags.includes('simd128')
    ? existingWasmFlags
    : existingWasmFlags
      ? `${existingWasmFlags} ${simdFlag}`
      : simdFlag
  return [
    {
      command: hasRustup ? 'rustup' : 'cargo',
      args: [
        ...prefix,
        'build',
        ...profileArgs,
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '-p',
        'nwsapi-wasm',
        '--target',
        'wasm32-unknown-unknown',
      ],
      env: {
        CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: wasmRustflags,
      },
    },
    {
      command: resolveWasmBindgen(),
      args: [
        '--target',
        'web',
        '--out-dir',
        outDir,
        `rust/target/wasm32-unknown-unknown/${targetDir}/nwsapi_wasm.wasm`,
      ],
    },
  ]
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
      brief: message`Build nwsapi-wasm and serve bench/ over HTTP.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const port = Number(values.port ?? 8005)
  const wasmDir = path.join(root, '.tmp/nwsapi-web')
  const steps = wasmBuildSteps(
    readRustToolchainChannel(root),
    wasmDir,
    commandOnPath('rustup'),
    values.debug,
  )
  if (values.dryRun) {
    console.log(
      values.json
        ? JSON.stringify({
            schemaVersion: 1,
            type: 'preview',
            command: 'bench:speed',
            port,
            wasmDir,
            steps,
          })
        : `Would build nwsapi-wasm into ${wasmDir} and serve http://127.0.0.1:${port}/`,
    )
    return 0
  }
  if (!values.skipBuild) {
    mkdirSync(wasmDir, { recursive: true })
    for (const step of steps) {
      const status =
        spawnSync(step.command, step.args, {
          cwd: root,
          env: step.env ? { ...process.env, ...step.env } : process.env,
          stdio: 'inherit',
        }).status ?? 1
      if (status !== 0) {
        return status
      }
    }
  }
  startSpeedServer(root, wasmDir, port)
  return 0
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
