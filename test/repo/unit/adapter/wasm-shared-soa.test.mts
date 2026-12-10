import assert from 'node:assert/strict'
import { test } from 'vitest'
import { WasmSharedSoa } from '../../../../src/adapter/wasm-shared-soa.mts'
import type { SoaSnapshot } from '../../../../src/core/cache/soa/snapshot.mts'

test('WasmSharedSoa binds zero-copy linear-memory views and rebinds on memory grow', () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 8 })
  let cap = 16
  let activeLen = 0

  class MockSharedSoaBuffer {
    public constructor(initialCap: number) {
      cap = Math.max(16, initialCap)
    }
    public capacity() {
      return cap
    }
    public len() {
      return activeLen
    }
    public reserve(minCap: number) {
      if (minCap > cap) {
        cap = minCap
        memory.grow(1)
      }
    }
    public set_len(n: number) {
      activeLen = n
    }
    public parent_idx_ptr() {
      return 0
    }
    public tag_id_ptr() {
      return cap * 4
    }
    public id_id_ptr() {
      return cap * 8
    }
    public class_bits_ptr() {
      return cap * 12
    }
    public bloom_lo_ptr() {
      return cap * 16
    }
    public bloom_hi_ptr() {
      return cap * 20
    }
    public result_ptr() {
      return cap * 24
    }
    public filter_simd(
      start: number,
      end: number,
      wantTag: number,
      wantClass: number,
      wantBlo: number,
      wantBhi: number,
    ) {
      const tags = new Uint32Array(memory.buffer, this.tag_id_ptr(), cap)
      const cls = new Uint32Array(memory.buffer, this.class_bits_ptr(), cap)
      const blo = new Uint32Array(memory.buffer, this.bloom_lo_ptr(), cap)
      const bhi = new Uint32Array(memory.buffer, this.bloom_hi_ptr(), cap)
      const out = new Uint32Array(memory.buffer, this.result_ptr(), cap)
      let written = 0
      for (let i = start; i < Math.min(end, activeLen); i++) {
        if (
          (wantTag === 0 || tags[i] === wantTag) &&
          (cls[i]! & wantClass) === wantClass &&
          (blo[i]! & wantBlo) === wantBlo &&
          (bhi[i]! & wantBhi) === wantBhi
        ) {
          out[written++] = i
        }
      }
      return written
    }
  }

  const shared = new WasmSharedSoa(
    { memory, SharedSoaBuffer: MockSharedSoaBuffer },
    16,
  )
  const snap = {
    nodes: Array.from({ length: 4 }),
    parentIdx: new Int32Array([-1, 0, 0, 1]),
    tagId: new Int32Array([1, 2, 2, 3]),
    idId: new Int32Array([0, 0, 1, 0]),
    classBits: new Int32Array([0, 0b11, 0b01, 0b11]),
    ancestorBloomLo: new Uint32Array([0, 0b101, 0b101, 0b111]),
    ancestorBloomHi: new Uint32Array([0, 0, 0, 0]),
    generation: 1,
  } as unknown as SoaSnapshot

  shared.syncSnapshot(snap)
  assert.deepEqual(Array.from(shared.filterSimd(0, 4, 2, 0b11, 0b101, 0)), [1])

  // Force memory.grow via larger snapshot and verify automatic view rebind
  const bigSnap = {
    nodes: Array.from({ length: 32 }),
    parentIdx: new Int32Array(32),
    tagId: new Int32Array(32).fill(5),
    idId: new Int32Array(32),
    classBits: new Int32Array(32).fill(0b10),
    ancestorBloomLo: new Uint32Array(32).fill(0b1),
    ancestorBloomHi: new Uint32Array(32),
    generation: 2,
  } as unknown as SoaSnapshot
  shared.syncSnapshot(bigSnap)
  assert.equal(shared.filterSimd(0, 32, 5, 0b10, 0b1, 0).length, 32)

  // Attach zero-copy views over wasm.memory.buffer, force memory.grow() detachment,
  // and confirm syncSnapshot rebinds cleanly without reading a detached buffer.
  const attached = {
    nodes: Array.from({ length: 4 }),
    capacity: 16,
    parentIdx: new Int32Array([-1, 0, 0, 1]),
    tagId: new Int32Array([1, 2, 2, 3]),
    idId: new Int32Array([0, 0, 1, 0]),
    classBits: new Int32Array([0, 0b11, 0b01, 0b11]),
    ancestorBloomLo: new Uint32Array([0, 0b101, 0b101, 0b111]),
    ancestorBloomHi: new Uint32Array([0, 0, 0, 0]),
    generation: 3,
  } as unknown as SoaSnapshot
  shared.attachSnapshot(attached)
  assert.equal(attached.tagId.buffer, memory.buffer)
  attached.classBits[2] = 0b11
  attached.generation++
  memory.grow(1)
  assert.equal(attached.tagId.buffer.byteLength, 0)
  shared.syncSnapshot(attached)
  assert.equal(attached.tagId.buffer, memory.buffer)
  assert.deepEqual(
    Array.from(shared.filterSimd(0, 4, 2, 0b11, 0b101, 0)),
    [1, 2],
  )
  shared.dispose()
})
