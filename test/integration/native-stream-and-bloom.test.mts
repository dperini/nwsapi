import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'vitest'
import { hashBloomBits } from '../../src/core/cache/soa/bloom.mts'
import { requireNativeAddon } from '../common/native-env.mts'

const require = createRequire(import.meta.url)
const addon = requireNativeAddon()

interface StreamAndBloomBinding {
  bloomHashToken(prefix: number, token: string): number[]
  streamDistillHtml(
    html: string,
    maxElements?: number,
    maxTextLength?: number,
    includeLandmarks?: boolean,
  ): string
  streamDistillBytes(
    htmlUtf8: Uint8Array,
    maxElements?: number,
    maxTextLength?: number,
    includeLandmarks?: boolean,
  ): string
  streamDistillerCreate(
    maxElements?: number,
    maxTextLength?: number,
    includeLandmarks?: boolean,
  ): number
  streamDistillerWrite(id: number, chunk: Uint8Array): boolean
  streamDistillerFinish(id: number): string
  streamDistillerRelease(id?: number): void
  streamRewriterCreate(): number
  streamRewriterOn(
    id: number,
    selector: string,
    actionKind: string,
    arg1?: string,
    arg2?: string,
  ): void
  streamRewriterWriteBytes(id: number, chunk: Uint8Array): Uint8Array
  streamRewriterFinishBytes(id: number): Uint8Array
  streamRewriterRelease(id?: number): void
}

test.skipIf(!addon)(
  'JS bloom.mts and Rust simd::bloom_hash_token match bit-for-bit on ASCII and non-ASCII UTF-16 tokens',
  () => {
    const binding = require(addon!) as StreamAndBloomBinding
    const samples = [
      'div',
      'active',
      'btn-primary',
      'café',
      'über-nav',
      '日本語',
      '🚀',
      'btn-🔥-ok',
      'αβγδ',
    ]
    const prefixes = [
      0, 35 /* '#' */, 46 /* '.' */, 99 /* 'c' */, 105 /* 'i' */, 116 /* 't' */,
    ]
    for (const prefix of prefixes) {
      for (const token of samples) {
        const [jsLo, jsHi] = hashBloomBits(prefix, token)
        const [rsLo, rsHi] = binding.bloomHashToken(prefix, token)
        assert.equal(
          rsLo,
          jsLo,
          `lo mismatch for prefix=${prefix} token=${token}`,
        )
        assert.equal(
          rsHi,
          jsHi,
          `hi mismatch for prefix=${prefix} token=${token}`,
        )
      }
    }
  },
)

test.skipIf(!addon)(
  'Native ChunkedRewriter and StreamingDistiller handle chunk boundaries, foreign />, EOF appends, and early abort',
  () => {
    const binding = require(addon!) as StreamAndBloomBinding
    const rwId = binding.streamRewriterCreate()
    try {
      binding.streamRewriterOn(rwId, 'div > span.hit', 'addClass', 'ok')
      binding.streamRewriterOn(
        rwId,
        'svg > rect.shape',
        'setAttr',
        'fill',
        'red',
      )
      binding.streamRewriterOn(rwId, 'p', 'appendInner', '[P]')
      const html =
        '<div /><span class="hit">Café</span></div><svg><path /><rect class="shape" /></svg><p>one<p>two'
      const bytes = Buffer.from(html, 'utf8')
      const chunks: Buffer[] = []
      for (let i = 0; i < bytes.length; i += 7) {
        chunks.push(
          Buffer.from(
            binding.streamRewriterWriteBytes(rwId, bytes.subarray(i, i + 7)),
          ),
        )
      }
      chunks.push(Buffer.from(binding.streamRewriterFinishBytes(rwId)))
      const out = Buffer.concat(chunks).toString('utf8')
      assert.ok(out.includes('<span class="hit ok">Café</span>'))
      assert.ok(out.includes('fill="red"'))
      assert.ok(out.endsWith('<p>one[P]<p>two[P]'))
    } finally {
      binding.streamRewriterRelease(rwId)
    }

    const html =
      '<main id="app"><div hidden><button>Secret</button></div>' +
      Array.from(
        { length: 30 },
        (_, i) => `<button>Btn &amp; ${i}</button>`,
      ).join('') +
      '</main>'
    const distId = binding.streamDistillerCreate(4, 40, false)
    try {
      const buf = Buffer.from(html, 'utf8')
      let aborted = false
      for (let i = 0; i < buf.length; i += 3) {
        if (binding.streamDistillerWrite(distId, buf.subarray(i, i + 3))) {
          aborted = true
          break
        }
      }
      assert.equal(aborted, true)
      const parsed = JSON.parse(binding.streamDistillerFinish(distId)) as {
        elements: Array<{ label: string; selector: string }>
        truncated: boolean
      }
      assert.equal(parsed.truncated, true)
      assert.equal(parsed.elements.length, 4)
      assert.equal(parsed.elements[0]!.label, 'Btn & 0')
      assert.equal(parsed.elements[3]!.label, 'Btn & 3')
    } finally {
      binding.streamDistillerRelease(distId)
    }
  },
)

const streamWasmPath = resolve(
  process.cwd(),
  'pkg-stream/nwsapi_stream_wasm_bg.wasm',
)
test.skipIf(!existsSync(streamWasmPath))(
  'Standalone nwsapi-stream-wasm binary is < 130 KB and runs ChunkedRewriter + StreamingDistiller',
  async () => {
    const wasmBytes = readFileSync(streamWasmPath)
    assert.ok(
      wasmBytes.byteLength < 130 * 1024,
      `expected standalone stream WASM < 130 KiB, got ${wasmBytes.byteLength} B`,
    )

    const mod = (await import(
      resolve(process.cwd(), 'pkg-stream/nwsapi_stream_wasm.js')
    )) as {
      default: (init: { module_or_path: BufferSource }) => Promise<unknown>
      WasmChunkedRewriter: new () => {
        on_add_class(selector: string, className: string): void
        on_append_inner(selector: string, html: string): void
        write(chunk: string): string
        finish(): string
        free(): void
      }
      WasmStreamingDistiller: new (
        maxElements: number,
        maxTextLength: number,
        includeLandmarks: boolean,
      ) => {
        write_str(chunk: string): boolean
        finish_json(): string
        free(): void
      }
      stream_count_selector(html: string, selector: string): number
    }
    await mod.default({ module_or_path: wasmBytes })

    assert.equal(
      mod.stream_count_selector(
        '<svg><path /><rect class="a" /></svg>',
        'svg > rect.a',
      ),
      1,
    )

    const rw = new mod.WasmChunkedRewriter()
    try {
      rw.on_add_class('button.cta', 'tracked')
      rw.on_append_inner('p', '!')
      const part1 = rw.write('<button class="cta">Go')
      const part2 = rw.write('</button><p>Hi')
      const tail = rw.finish()
      assert.equal(
        part1 + part2 + tail,
        '<button class="cta tracked">Go</button><p>Hi!',
      )
    } finally {
      rw.free()
    }

    const dist = new mod.WasmStreamingDistiller(2, 50, false)
    try {
      const aborted = dist.write_str(
        '<div hidden><button>No</button></div><button id="b1">One</button><button id="b2">Two</button><button id="b3">Three</button>',
      )
      assert.equal(aborted, true)
      const parsed = JSON.parse(dist.finish_json()) as {
        elements: Array<{ selector: string; label: string }>
        truncated: boolean
      }
      assert.equal(parsed.truncated, true)
      assert.deepEqual(
        parsed.elements.map(e => [e.selector, e.label]),
        [
          ['#b1', 'One'],
          ['#b2', 'Two'],
        ],
      )
    } finally {
      dist.free()
    }
  },
)
