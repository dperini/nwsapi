import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'vitest'
import { packHostNodesFlat } from '../../../src/adapter/native-query-host/flat-pack.mts'
import type {
  HostNode,
  NativeQueryBinding,
} from '../../../src/adapter/native-query.mts'
import { requireNativeAddon } from '../common/native-env.mts'

const require = createRequire(import.meta.url)
const addon = requireNativeAddon()

interface Wave22StreamBinding extends NativeQueryBinding {
  streamCompile(selectors: string[]): number
  streamRelease(matcherId?: number): void
  streamCountBytesPrepared(matcherId: number, htmlUtf8: Uint8Array): Uint32Array
}

function toUtf16(value: string): Uint16Array {
  const out = new Uint16Array(value.length)
  for (let i = 0; i < value.length; i++) {
    out[i] = value.charCodeAt(i)
  }
  return out
}

test.skipIf(!addon)(
  'compileHostPlan and queryHostSnapshotInto write matches into caller buffer',
  () => {
    const binding = require(addon!) as Wave22StreamBinding
    const nodes: HostNode[] = [
      { document: true },
      { parent: 0, tag: 'html', namespace: 'http://www.w3.org/1999/xhtml' },
      { parent: 1, tag: 'body', namespace: 'http://www.w3.org/1999/xhtml' },
      { parent: 2, tag: 'div', namespace: 'http://www.w3.org/1999/xhtml' },
      { parent: 3, tag: 'span', namespace: 'http://www.w3.org/1999/xhtml' },
      { parent: 2, tag: 'div', namespace: 'http://www.w3.org/1999/xhtml' },
      { parent: 5, tag: 'span', namespace: 'http://www.w3.org/1999/xhtml' },
      { parent: 5, tag: 'em', namespace: 'http://www.w3.org/1999/xhtml' },
    ]
    const packed = packHostNodesFlat(nodes)
    const attrStr = 'classab'
    const attrUnits = toUtf16(attrStr)
    const u32Max = 0xff_ff_ff_ff
    const attrMeta = new Uint32Array([
      4,
      u32Max,
      0,
      0,
      5,
      5,
      1,
      6,
      u32Max,
      0,
      0,
      5,
      5,
      1,
      7,
      u32Max,
      0,
      0,
      5,
      6,
      1,
    ])
    const snapId = binding.createHostSnapshotFlat!(
      packed.meta,
      packed.stringsUtf8,
      attrMeta,
      attrUnits,
      new Uint32Array(0),
      false,
      false,
      true,
      false,
    )
    const planAll = binding.compileHostPlan!(toUtf16('div'))!
    const planMultiHas = binding.compileHostPlan!(
      toUtf16('div:has(> .a):has(> .b)'),
    )!
    try {
      const tiny = new Uint32Array(1)
      assert.equal(
        binding.queryHostSnapshotInto!(snapId, 0, planAll, 0, tiny),
        -2,
      )
      const out = new Uint32Array(8)
      const count = binding.queryHostSnapshotInto!(snapId, 0, planAll, 0, out)
      assert.equal(count, 2)
      assert.deepEqual(Array.from(out.subarray(0, count)), [3, 5])
      const firstCount = binding.queryHostSnapshotInto!(
        snapId,
        1,
        planAll,
        0,
        out,
      )
      assert.equal(firstCount, 1)
      assert.equal(out[0], 3)
      const hasCount = binding.queryHostSnapshotInto!(
        snapId,
        0,
        planMultiHas,
        0,
        out,
      )
      assert.equal(hasCount, 1)
      assert.deepEqual(Array.from(out.subarray(0, hasCount)), [5])
      assert.equal(
        binding.queryHostSnapshotInto!(snapId, 99, planAll, 0, out),
        -1,
      )
      // Trigger -2 overflow, then interleave a different query (invalidating pending overflow).
      assert.equal(
        binding.queryHostSnapshotInto!(snapId, 0, planAll, 0, tiny),
        -2,
      )
      const interleaved = binding.queryHostSnapshotInto!(
        snapId,
        0,
        planMultiHas,
        0,
        out,
      )
      assert.equal(interleaved, 1)
      assert.deepEqual(Array.from(out.subarray(0, interleaved)), [5])
      // Trigger -2 overflow again, then mutate an attribute via patchHostSnapshotAttribute before retry.
      const planClassA = binding.compileHostPlan!(toUtf16('.a'))!
      try {
        assert.equal(
          binding.queryHostSnapshotInto!(snapId, 0, planClassA, 0, tiny),
          -2,
        )
        assert.equal(
          binding.patchHostSnapshotAttribute!(snapId, 4, 'class', 'z'),
          true,
        )
        const afterPatch = binding.queryHostSnapshotInto!(
          snapId,
          0,
          planClassA,
          0,
          out,
        )
        assert.equal(afterPatch, 1)
        assert.deepEqual(Array.from(out.subarray(0, afterPatch)), [6])
      } finally {
        binding.releaseHostPlan!(planClassA)
      }
    } finally {
      binding.releaseHostPlan!(planAll)
      binding.releaseHostPlan!(planMultiHas)
      binding.releaseHostSnapshot!(snapId)
    }
  },
)

test.skipIf(!addon)(
  'streamCompile and streamCountBytesPrepared reuse compiled matcher across UTF-8 buffers',
  () => {
    const binding = require(addon!) as Wave22StreamBinding
    const matcherId = binding.streamCompile([
      'div.card',
      'a[href]',
      'div > span',
    ])
    try {
      const html1 = Buffer.from(
        '<div class="card"><span>ok</span><a href="/1">x</a></div>',
        'utf8',
      )
      const html2 = Buffer.from(
        '<div><span>a</span></div><div class="card"><a href="/2">b</a><a href="/3">c</a></div>',
        'utf8',
      )
      assert.deepEqual(
        Array.from(binding.streamCountBytesPrepared(matcherId, html1)),
        [1, 1, 1],
      )
      assert.deepEqual(
        Array.from(binding.streamCountBytesPrepared(matcherId, html2)),
        [1, 2, 1],
      )
    } finally {
      binding.streamRelease(matcherId)
    }
  },
)
