import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import { test } from 'vitest'
import { queryNativeHost } from '../../../src/adapter/native-query.mts'
import type { NativeQueryBinding } from '../../../src/adapter/native/types.mts'
import {
  requireNativeAddon,
  requireNativeStreamWasmDir,
  requireNativeWasmDir,
} from '../common/native-env.mts'

const require = createRequire(import.meta.url)
const addon = requireNativeAddon()
const wasmDir = requireNativeWasmDir()
const streamWasmDir = requireNativeStreamWasmDir()

interface Wave24Binding extends NativeQueryBinding {
  simdBackend(): string
  streamRewriterCreate(): number
  streamRewriterOn(
    id: number,
    selector: string,
    action: string,
    arg1?: string,
    arg2?: string,
  ): void
  streamRewriterWrite(id: number, chunk: string): string
  streamRewriterFinish(id: number): string
  streamRewriterRelease(id?: number): void
}

test.skipIf(!addon)(
  'filterSharedSoaV2 filters 64-bit class bitmasks and rejects aliased output',
  () => {
    const binding = require(addon!) as Wave24Binding
    assert.ok(binding.simdBackend().length > 0)
    const tagId = new Uint32Array([1, 2, 1, 1, 1, 3, 1, 1])
    const classBits = new Uint32Array([
      0b101, 0b101, 0b001, 0b111, 0b111, 0b111, 0b101, 0b101,
    ])
    const classBitsHi = new Uint32Array([
      0b10, 0b10, 0b10, 0b01, 0b10, 0b10, 0b10, 0b00,
    ])
    const bloomLo = new Uint32Array([
      0b11, 0b11, 0b11, 0b11, 0b11, 0b11, 0b10, 0b11,
    ])
    const bloomHi = new Uint32Array(8)
    const out = new Uint32Array(8)

    const count = binding.filterSharedSoaV2!(
      tagId,
      classBits,
      classBitsHi,
      bloomLo,
      bloomHi,
      0,
      8,
      1,
      0b101,
      0b10,
      0b11,
      0,
      out,
    )
    assert.deepEqual(Array.from(out.subarray(0, count)), [0, 4])

    assert.throws(() => {
      binding.filterSharedSoaV2!(
        tagId,
        classBits,
        classBitsHi,
        bloomLo,
        bloomHi,
        0,
        8,
        1,
        0b101,
        0b10,
        0b11,
        0,
        classBitsHi,
      )
    }, /alias/)
  },
)

test.skipIf(!addon)(
  'persistent host snapshot uses compileHostPlan + queryHostSnapshotInto and chunked rewriter supports 256-state Wide NFA',
  () => {
    const binding = require(addon!) as Wave24Binding
    const dom = new JSDOM(
      '<!DOCTYPE html><html><body><section id="s"><div class="a">1</div><div class="b">2</div></section></body></html>',
    )
    const doc = dom.window.document
    const res1 = queryNativeHost(binding, doc, 'select', 'div.a', doc)
    const res2 = queryNativeHost(binding, doc, 'select', 'div.a', doc)
    assert.equal(res1?.length, 1)
    assert.equal(res2?.length, 1)
    assert.equal(res2![0]!.textContent, '1')

    // 75 rules in ChunkedRewriter auto-promotes to 256-state WideNfaProgram
    const rw = binding.streamRewriterCreate()
    try {
      for (let i = 0; i < 75; i++) {
        binding.streamRewriterOn(rw, `div.r${i}`, 'addClass', `hit${i}`)
      }
      binding.streamRewriterOn(
        rw,
        '.sm\\:flex[data-label="café"]',
        'addClass',
        'tw',
      )
      const html =
        '<!-- hide --!><div class="r0">0</div><div class="r74">74</div><div class="sm:flex" data-label="café">ok</div>'
      const out =
        binding.streamRewriterWrite(rw, html) + binding.streamRewriterFinish(rw)
      assert.ok(out.includes('class="r0 hit0"'))
      assert.ok(out.includes('class="r74 hit74"'))
      assert.ok(out.includes('class="sm:flex tw"'))
    } finally {
      binding.streamRewriterRelease(rw)
    }
  },
)

test.skipIf(!wasmDir)(
  'WASM SharedSoaBuffer v2 filter_simd_v2 and stream-wasm zero-copy output slab work end-to-end',
  async () => {
    const wasmMod = (await import(
      pathToFileURL(path.join(wasmDir!, 'nwsapi_wasm.js')).href
    )) as {
      default: (bytes: Uint8Array) => Promise<{ memory: WebAssembly.Memory }>
      SharedSoaBuffer: new (cap: number) => {
        set_len(n: number): void
        tag_id_ptr(): number
        class_bits_ptr(): number
        class_bits_hi_ptr(): number
        bloom_lo_ptr(): number
        bloom_hi_ptr(): number
        result_ptr(): number
        filter_simd_v2(
          start: number,
          end: number,
          wantTag: number,
          wantClsLo: number,
          wantClsHi: number,
          wantBlo: number,
          wantBhi: number,
        ): number
        free(): void
      }
    }
    const wasmBytes = readFileSync(path.join(wasmDir!, 'nwsapi_wasm_bg.wasm'))
    const wasmInst = await wasmMod.default(wasmBytes)
    const buf = new wasmMod.SharedSoaBuffer(16)
    try {
      buf.set_len(4)
      const mem = wasmInst.memory.buffer
      new Uint32Array(mem, buf.tag_id_ptr(), 4).set([1, 1, 2, 1])
      new Uint32Array(mem, buf.class_bits_ptr(), 4).set([1, 1, 1, 1])
      new Uint32Array(mem, buf.class_bits_hi_ptr(), 4).set([0, 4, 4, 4])
      new Uint32Array(mem, buf.bloom_lo_ptr(), 4).set([7, 7, 7, 7])
      new Uint32Array(mem, buf.bloom_hi_ptr(), 4).set([0, 0, 0, 0])
      const count = buf.filter_simd_v2(0, 4, 1, 1, 4, 7, 0)
      assert.equal(count, 2)
      const matched = Array.from(
        new Uint32Array(wasmInst.memory.buffer, buf.result_ptr(), count),
      )
      assert.deepEqual(matched, [1, 3])
    } finally {
      buf.free()
    }

    if (streamWasmDir) {
      const streamMod = (await import(
        pathToFileURL(path.join(streamWasmDir, 'nwsapi_stream_wasm.js')).href
      )) as {
        default: (bytes: Uint8Array) => Promise<{ memory: WebAssembly.Memory }>
        WasmChunkedRewriter: new () => {
          on_add_class(sel: string, cls: string): void
          write_into_slab(chunk: Uint8Array): number
          finish_into_slab(): number
          slab_ptr(): number
          slab_len(): number
          free(): void
        }
        stream_count_selector(html: string, sel: string): number
      }
      const streamBytes = readFileSync(
        path.join(streamWasmDir, 'nwsapi_stream_wasm_bg.wasm'),
      )
      const streamInst = await streamMod.default(streamBytes)
      assert.equal(
        streamMod.stream_count_selector(
          '<main><a class="ext" href="/1">1</a><a href="/2">2</a></main>',
          'main > a.ext',
        ),
        1,
      )
      const rw = new streamMod.WasmChunkedRewriter()
      try {
        rw.on_add_class('a.ext', 'tracked')
        const enc = new TextEncoder()
        const dec = new TextDecoder()
        const n1 = rw.write_into_slab(
          enc.encode('<a class="ext" href="/x">hi</a>'),
        )
        const s1 = dec.decode(
          new Uint8Array(streamInst.memory.buffer, rw.slab_ptr(), n1),
        )
        const n2 = rw.finish_into_slab()
        const s2 = dec.decode(
          new Uint8Array(streamInst.memory.buffer, rw.slab_ptr(), n2),
        )
        assert.equal(s1 + s2, '<a class="ext tracked" href="/x">hi</a>')
      } finally {
        rw.free()
      }
    }
  },
)
