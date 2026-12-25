import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'

export interface WasmShakeOptions {
  root: string
  wasmPath: string
  wasmOpt?: string | undefined
  wasmOptFlags?: readonly string[] | undefined
  exports?: readonly string[] | undefined
  verify?: boolean | undefined
}

export interface WasmShakeResult {
  wasmPath: string
  rawBytes: number
  postOptBytes: number
  shakenBytes: number
  brotliBytes: number
  verifyShake: 'passed' | 'skipped' | 'failed'
}

export function resolveWasmShakeBinary(root: string): string | null {
  const candidates = [
    path.join(root, 'node_modules/.bin/wasmshake'),
    path.join(root, '.cache/bin/wasmshake'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

export function brotliSize(filePath: string): number {
  const data = readFileSync(filePath)
  return brotliCompressSync(data, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  }).length
}

export function formatWasmShakeSummary(
  engine: string,
  pkg: string,
  res: WasmShakeResult,
  beforeBytes: number = res.rawBytes,
): string {
  return `[engine:${engine}] wasmshake ${pkg}: ${beforeBytes} B -> ${res.shakenBytes} B (br ${res.brotliBytes} B, verify=${res.verifyShake})`
}

export function runWasmShakePipeline(opts: WasmShakeOptions): WasmShakeResult {
  if (!existsSync(opts.wasmPath)) {
    throw new Error(`WASM artifact not found: ${opts.wasmPath}`)
  }
  const rawBytes = statSync(opts.wasmPath).size

  if (opts.wasmOpt && opts.wasmOptFlags && opts.wasmOptFlags.length > 0) {
    const optRes = spawnSync(
      opts.wasmOpt,
      [...opts.wasmOptFlags, opts.wasmPath, '-o', opts.wasmPath],
      { cwd: opts.root, stdio: 'inherit' },
    )
    if (optRes.status !== 0) {
      throw new Error(`wasm-opt failed on ${opts.wasmPath}`)
    }
  }
  const postOptBytes = statSync(opts.wasmPath).size

  const wasmshake = resolveWasmShakeBinary(opts.root)
  if (!wasmshake) {
    return {
      wasmPath: opts.wasmPath,
      rawBytes,
      postOptBytes,
      shakenBytes: postOptBytes,
      brotliBytes: brotliSize(opts.wasmPath),
      verifyShake: 'skipped',
    }
  }

  const preShakePath = `${opts.wasmPath}.preshake.tmp`
  copyFileSync(opts.wasmPath, preShakePath)
  try {
    const shakeArgs = [
      'shake',
      preShakePath,
      '-o',
      opts.wasmPath,
      '--icf=safe',
      '--trim-data-zeros',
      '--strip-custom',
      '--quiet',
    ]
    if (opts.exports && opts.exports.length > 0) {
      shakeArgs.push(`--exports=${opts.exports.join(',')}`)
    }
    const shakeRes = spawnSync(wasmshake, shakeArgs, {
      cwd: opts.root,
      stdio: 'inherit',
    })
    if (shakeRes.status !== 0) {
      throw new Error(`wasmshake shake failed on ${opts.wasmPath}`)
    }

    let verifyShake: 'passed' | 'skipped' | 'failed' = 'skipped'
    if (opts.verify !== false) {
      const verifyRes = spawnSync(wasmshake, ['check', opts.wasmPath], {
        cwd: opts.root,
        stdio: 'inherit',
      })
      if (verifyRes.status !== 0) {
        verifyShake = 'failed'
        throw new Error(`wasmshake check failed on ${opts.wasmPath}`)
      }
      verifyShake = 'passed'
    }

    const shakenBytes = statSync(opts.wasmPath).size
    return {
      wasmPath: opts.wasmPath,
      rawBytes,
      postOptBytes,
      shakenBytes,
      brotliBytes: brotliSize(opts.wasmPath),
      verifyShake,
    }
  } finally {
    if (existsSync(preShakePath)) {
      unlinkSync(preShakePath)
    }
  }
}
