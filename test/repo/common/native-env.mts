import path from 'node:path'

export function isNativeRequired(): boolean {
  return process.env['NWSAPI_NATIVE_REQUIRED'] === '1'
}

export function requireNativeAddon(): string | undefined {
  const value = process.env['NWSAPI_NODE_ADDON']
  if (!value && isNativeRequired()) {
    throw new Error(
      'NWSAPI_NATIVE_REQUIRED=1 but NWSAPI_NODE_ADDON is not set. Run pnpm run test:native.',
    )
  }
  return value
}

export function requireNativeWasmDir(): string | undefined {
  const value = process.env['NWSAPI_WASM_DIR']
  if (!value && isNativeRequired()) {
    throw new Error(
      'NWSAPI_NATIVE_REQUIRED=1 but NWSAPI_WASM_DIR is not set. Run pnpm run test:native.',
    )
  }
  return value
}

export function requireNativeStreamWasmDir(): string | undefined {
  const wasmDir = process.env['NWSAPI_WASM_DIR']
  const value =
    process.env['NWSAPI_STREAM_WASM_DIR'] ??
    (wasmDir ? path.resolve(wasmDir, '..', 'pkg-stream') : undefined)
  if (!value && isNativeRequired()) {
    throw new Error(
      'NWSAPI_NATIVE_REQUIRED=1 but NWSAPI_STREAM_WASM_DIR is not set. Run pnpm run test:native.',
    )
  }
  return value
}

export function resolveNativeChromium(): string | undefined {
  return process.env['NWSAPI_CHROMIUM']
}
