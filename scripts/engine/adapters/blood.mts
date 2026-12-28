import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { BLOOD_BIN, BLOOD_DIR, runBlood } from '../../blood/env.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import type { EngineAction, EngineAdapter } from '../adapter.mts'
import { runRepoScript } from '../adapter.mts'
import { formatWasmShakeSummary, runWasmShakePipeline } from '../wasm.mts'

export function resolveLlvmWasmToolchain(): {
  clang: string
  extraPath: string
} | null {
  const envWasmLd = process.env['BLOOD_WASM_LD']
  if (envWasmLd && existsSync(envWasmLd)) {
    const ldDir = path.dirname(envWasmLd)
    const clang =
      process.env['BLOOD_WASM_CC'] ??
      (existsSync(path.join(ldDir, 'clang'))
        ? path.join(ldDir, 'clang')
        : (process.env['BLOOD_CC'] ?? '/usr/bin/clang'))
    if (existsSync(clang)) {
      return { clang, extraPath: `${path.dirname(clang)}:${ldDir}` }
    }
  }
  const candidateBins = [
    '/opt/homebrew/opt/llvm@22/bin',
    '/opt/homebrew/Cellar/llvm@22/22.1.8/bin',
    '/opt/homebrew/opt/emscripten/libexec/llvm/bin',
  ]
  for (const binDir of candidateBins) {
    const clang = path.join(binDir, 'clang')
    const wasmLd = path.join(binDir, 'wasm-ld')
    if (existsSync(clang) && existsSync(wasmLd)) {
      return { clang, extraPath: binDir }
    }
  }
  return null
}

export const adapter: EngineAdapter = {
  name: 'blood',
  capabilities: {
    wasm: true,
    warmCache: true,
  },
  runAction(action: Exclude<EngineAction, 'all'>): number {
    switch (action) {
      case 'check':
        if (!existsSync(BLOOD_BIN)) {
          console.log(
            '[engine:blood] skipped: blood toolchain not installed on host',
          )
          return 0
        }
        return runBlood(['check'])
      case 'test':
        return runBlood(['test', '--release'])
      case 'cover':
        return runRepoScript('scripts/blood/cover.mts')
      case 'bench': {
        const outBin = '/tmp/nwsapi_blood_bench'
        const buildCode = runBlood([
          'build',
          'bench/main.blood',
          '--release',
          '--opt',
          '3',
          '--lto',
          'full',
          '-o',
          outBin,
        ])
        if (buildCode !== 0) {
          return buildCode
        }
        const runRes = spawnSync(outBin, [], {
          cwd: BLOOD_DIR,
          stdio: 'inherit',
        })
        return runRes.status ?? 1
      }
      case 'build':
        return runBlood([
          'build',
          'node',
          '--release',
          '--emit',
          'cdylib',
          '--opt',
          '3',
          '--lto',
          'full',
        ])
      case 'wasm': {
        const tc = resolveLlvmWasmToolchain()
        if (!tc) {
          console.log(
            '[engine:blood] wasm: skipped (requires llvm@22 wasm-ld or BLOOD_WASM_LD)',
          )
          return 0
        }
        const pkgDir = path.join(REPO_ROOT, 'pkg-blood')
        mkdirSync(pkgDir, { recursive: true })
        for (const pkg of ['wasm', 'stream_wasm'] as const) {
          const outWasm = path.join(pkgDir, `nwsapi_blood_${pkg}.wasm`)
          const buildCode = runBlood(
            [
              'build',
              pkg,
              '--release',
              '--emit',
              'cdylib',
              '--target',
              'wasm32-unknown-unknown',
              '-o',
              outWasm,
            ],
            tc.extraPath,
            tc.clang,
          )
          if (buildCode !== 0) {
            return buildCode
          }
          const shaken = runWasmShakePipeline({
            root: REPO_ROOT,
            wasmPath: outWasm,
            verify: true,
          })
          console.log(formatWasmShakeSummary('blood', pkg, shaken))
        }
        return 0
      }
      default:
        throw new Error(`Unsupported Blood engine action: ${String(action)}`)
    }
  },
}
