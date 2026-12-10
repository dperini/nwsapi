try {
  const wasm = await import('/wasm/nwsapi_wasm.js')
  if (typeof wasm.default === 'function') {
    await wasm.default()
  }
  window.NWSAPI_WASM = wasm
  if (window.NW?.Dom?.createWasmInstalledQuery) {
    const installed = window.NW.Dom.createWasmInstalledQuery(wasm)
    if (typeof window.NW.Dom.install === 'function') {
      window.NW.Dom.install(true, installed)
    }
  }
} catch {
  // WASM bundle is optional when serving test/speed without pnpm run bench:speed.
}
