import assert from 'node:assert/strict'
import { test } from 'vitest'
import { WasmSharedSoa } from '../../../../src/adapter/wasm-shared-soa.mts'
import type { SoaSnapshot } from '../../../../src/core/cache/soa/snapshot.mts'

function createMockBufferClass(memory: WebAssembly.Memory) {
  let cap = 16
  let activeLen = 0
  let compactCalls = 0
  let wideCalls = 0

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
    public tag_id_u8_ptr() {
      return cap * 28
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
      wideCalls++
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
    public filter_simd_compact(
      start: number,
      end: number,
      wantTag: number,
      wantClass: number,
      wantBlo: number,
      wantBhi: number,
    ) {
      compactCalls++
      const tags = new Uint8Array(memory.buffer, this.tag_id_u8_ptr(), cap)
      const cls = new Uint32Array(memory.buffer, this.class_bits_ptr(), cap)
      const blo = new Uint32Array(memory.buffer, this.bloom_lo_ptr(), cap)
      const bhi = new Uint32Array(memory.buffer, this.bloom_hi_ptr(), cap)
      const out = new Uint32Array(memory.buffer, this.result_ptr(), cap)
      let written = 0
      for (let i = start; i < Math.min(end, activeLen); i++) {
        if (
          tags[i] === wantTag &&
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

  return {
    MockSharedSoaBuffer,
    getCompactCalls: () => compactCalls,
    getWideCalls: () => wideCalls,
  }
}

test('WasmSharedSoa default non-SAB memory prevents detached-TypedArray silent write loss on memory.grow()', () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 8 })
  const { MockSharedSoaBuffer } = createMockBufferClass(memory)

  const shared = new WasmSharedSoa(
    { memory, SharedSoaBuffer: MockSharedSoaBuffer },
    16,
  )
  assert.equal(shared.isZeroCopyAliased, false)

  const snap = {
    nodes: Array.from({ length: 4 }),
    capacity: 16,
    parentIdx: new Int32Array([-1, 0, 0, 1]),
    tagId: new Int32Array([1, 2, 2, 3]),
    idId: new Int32Array([0, 0, 1, 0]),
    classBits: new Int32Array([0, 0b11, 0b01, 0b11]),
    ancestorBloomLo: new Uint32Array([0, 0b101, 0b101, 0b111]),
    ancestorBloomHi: new Uint32Array([0, 0, 0, 0]),
    generation: 1,
    structureGen: 1,
  } as unknown as SoaSnapshot

  shared.attachSnapshot(snap)
  // Snapshot stays on non-detachable JS ArrayBuffer, NOT wasm.memory.buffer.
  assert.notEqual(snap.tagId.buffer, memory.buffer)
  assert.deepEqual(Array.from(shared.filterSimd(0, 4, 2, 0b11, 0b101, 0)), [1])

  // Unrelated wasm.memory.grow() happens BEFORE JS mutates the snapshot!
  memory.grow(1)
  assert.ok(snap.tagId.buffer.byteLength > 0)
  snap.classBits[2] = 0b11
  snap.generation++

  // Because snap was NOT aliased onto detachable wasm.memory.buffer, the write
  // is preserved instead of silently no-oping in V8.
  shared.syncSnapshot(snap)
  assert.deepEqual(
    Array.from(shared.filterSimd(0, 4, 2, 0b11, 0b101, 0)),
    [1, 2],
  )

  // Larger snapshot triggers reserve() + memory.grow() cleanly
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

  shared.dispose()
})

test('WasmSharedSoa dedicatedMemory zero-copy aliasing rebinds clean grows and throws on detached writes', () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 8 })
  const { MockSharedSoaBuffer, getCompactCalls, getWideCalls } =
    createMockBufferClass(memory)

  const shared = new WasmSharedSoa(
    { memory, SharedSoaBuffer: MockSharedSoaBuffer },
    16,
    { dedicatedMemory: true },
  )
  assert.equal(shared.isZeroCopyAliased, true)

  const snap = {
    nodes: Array.from({ length: 4 }),
    capacity: 16,
    parentIdx: new Int32Array([-1, 0, 0, 1]),
    tagId: new Int32Array([1, 2, 255, 300]),
    idId: new Int32Array([0, 0, 0, 0]),
    classBits: new Int32Array([0, 1, 1, 1]),
    ancestorBloomLo: new Uint32Array([0, 1, 1, 1]),
    ancestorBloomHi: new Uint32Array([0, 0, 0, 0]),
    generation: 1,
    structureGen: 1,
  } as unknown as SoaSnapshot

  shared.attachSnapshot(snap)
  assert.equal(snap.tagId.buffer, memory.buffer)
  assert.deepEqual(Array.from(shared.filterSimd(0, 4, 2, 1, 1, 0)), [1])
  assert.equal(getCompactCalls(), 1)
  assert.deepEqual(Array.from(shared.filterSimd(0, 4, 255, 1, 1, 0)), [2])
  assert.deepEqual(Array.from(shared.filterSimd(0, 4, 300, 1, 1, 0)), [3])
  assert.equal(getWideCalls(), 2)

  // In-place mutation with NO intervening grow works zero-copy.
  snap.tagId[0] = 2
  snap.classBits[0] = 1
  snap.ancestorBloomLo[0] = 1
  snap.structureGen++
  snap.generation++
  shared.syncSnapshot(snap)
  assert.deepEqual(Array.from(shared.filterSimd(0, 4, 2, 1, 1, 0)), [0, 1])
  assert.equal(getCompactCalls(), 2)

  // Clean grow with NO intervening JS mutation rebinds views safely.
  memory.grow(1)
  assert.equal(snap.tagId.buffer.byteLength, 0)
  shared.syncSnapshot(snap)
  assert.equal(snap.tagId.buffer, memory.buffer)
  assert.deepEqual(Array.from(shared.filterSimd(0, 4, 2, 1, 1, 0)), [0, 1])

  // Grow followed by JS mutation (detached TypedArray write!) must throw
  // instead of silently swallowing lost writes.
  memory.grow(1)
  assert.equal(snap.tagId.buffer.byteLength, 0)
  snap.classBits[2] = 0 // silently no-ops in V8!
  snap.generation++
  assert.throws(
    () => shared.syncSnapshot(snap),
    /detached TypedArray mutated after WebAssembly\.Memory\.grow/,
  )

  shared.dispose()
})

test('WasmSharedSoa SharedArrayBuffer memory enables zero-copy aliasing and survives memory.grow()', () => {
  if (typeof SharedArrayBuffer !== 'function') {
    return
  }
  const memory = new WebAssembly.Memory({
    initial: 2,
    maximum: 8,
    shared: true,
  })
  const { MockSharedSoaBuffer } = createMockBufferClass(memory)

  const shared = new WasmSharedSoa(
    { memory, SharedSoaBuffer: MockSharedSoaBuffer },
    16,
  )
  assert.equal(shared.isZeroCopyAliased, true)

  const snap = {
    nodes: Array.from({ length: 4 }),
    capacity: 16,
    parentIdx: new Int32Array([-1, 0, 0, 1]),
    tagId: new Int32Array([1, 2, 2, 3]),
    idId: new Int32Array([0, 0, 1, 0]),
    classBits: new Int32Array([0, 0b11, 0b01, 0b11]),
    ancestorBloomLo: new Uint32Array([0, 0b101, 0b101, 0b111]),
    ancestorBloomHi: new Uint32Array([0, 0, 0, 0]),
    generation: 1,
    structureGen: 1,
  } as unknown as SoaSnapshot

  shared.attachSnapshot(snap)
  const attachedBuf: ArrayBufferLike = snap.tagId.buffer
  assert.equal(attachedBuf, memory.buffer)
  assert.ok(attachedBuf instanceof SharedArrayBuffer)

  // Grow SAB memory and mutate AFTER grow: SAB views NEVER detach!
  memory.grow(1)
  assert.ok((snap.tagId.buffer as ArrayBufferLike).byteLength > 0)
  snap.classBits[2] = 0b11
  snap.generation++
  shared.syncSnapshot(snap)
  assert.deepEqual(
    Array.from(shared.filterSimd(0, 4, 2, 0b11, 0b101, 0)),
    [1, 2],
  )
  shared.dispose()
})

test('WasmSharedSoa slices to snap.nodes.length when backing columns exceed WASM capacity', () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 8 })
  const { MockSharedSoaBuffer } = createMockBufferClass(memory)
  const shared = new WasmSharedSoa(
    { memory, SharedSoaBuffer: MockSharedSoaBuffer },
    16,
  )

  const tagId = new Int32Array(64)
  tagId[0] = 1
  tagId[1] = 2
  tagId[2] = 2
  const classBits = new Int32Array(64)
  classBits[1] = 0b11
  classBits[2] = 0b01
  const bloomLo = new Uint32Array(64)
  bloomLo[1] = 0b101
  bloomLo[2] = 0b101
  const bloomHi = new Uint32Array(64)

  const snap = {
    nodes: Array.from({ length: 3 }),
    capacity: 64,
    parentIdx: new Int32Array(64),
    tagId,
    idId: new Int32Array(64),
    classBits,
    ancestorBloomLo: bloomLo,
    ancestorBloomHi: bloomHi,
    generation: 1,
  } as unknown as SoaSnapshot

  shared.syncSnapshot(snap)
  assert.deepEqual(Array.from(shared.filterSimd(0, 3, 2, 0b11, 0b101, 0)), [1])
  shared.dispose()
})

test('WasmSharedSoa dedicated memory factory and SharedArrayBuffer Worker twin seqlock handoff', () => {
  const shared = WasmSharedSoa.fromDedicatedMemory(
    memory => {
      const { MockSharedSoaBuffer } = createMockBufferClass(memory)
      return { memory, SharedSoaBuffer: MockSharedSoaBuffer }
    },
    { initialPages: 2, maximumPages: 8, shared: true, initialCapacity: 16 },
  )
  assert.equal(shared.isZeroCopyAliased, true)
  assert.equal(shared.isSharedArrayBuffer, true)

  const snap = {
    nodes: Array.from({ length: 4 }),
    capacity: 16,
    parentIdx: new Int32Array([-1, 0, 0, 1]),
    tagId: new Int32Array([1, 2, 2, 3]),
    idId: new Int32Array([0, 0, 1, 0]),
    classBits: new Int32Array([0, 0b11, 0b01, 0b11]),
    classBitsHi: new Int32Array([0, 0, 0, 0]),
    ancestorBloomLo: new Uint32Array([0, 0b101, 0b101, 0b111]),
    ancestorBloomHi: new Uint32Array([0, 0, 0, 0]),
    generation: 5,
    structureGen: 1,
  } as unknown as SoaSnapshot

  shared.attachSnapshot(snap)
  const desc = shared.exportWorkerTwinDescriptor()
  assert.equal(desc.schemaVersion, 1)
  assert.equal(desc.shared, true)
  assert.ok(desc.seqlockBuffer instanceof SharedArrayBuffer)

  const twin = WasmSharedSoa.attachWorkerTwin(desc)
  assert.equal(twin.isShared, true)
  const tags = twin.readConsistent(t => [
    t.len,
    t.generation,
    t.tagId[0],
    t.tagId[1],
    t.classBits[1],
  ])
  assert.deepEqual(tags, [4, 5, 1, 2, 0b11])

  // Seqlock detects in-flight writer holding odd sequence number.
  shared.beginWrite()
  assert.throws(() => twin.readConsistent(() => true, 4), /exceeded maxRetries/)
  shared.endWrite(4, 6)
  assert.equal(
    twin.readConsistent(t => t.generation),
    6,
  )

  // In-place syncSnapshot on attached SAB snapshot updates worker seqlock metadata.
  snap.tagId[0] = 99
  snap.generation = 7
  shared.syncSnapshot(snap)
  assert.deepEqual(
    twin.readConsistent(t => [t.generation, t.tagId[0]]),
    [7, 99],
  )

  // Growing slab capacity via reserve() relocates column pointers; worker twin
  // must rebind to the new live pointers automatically with zero stale reads.
  const bigSnap = {
    nodes: Array.from({ length: 32 }),
    capacity: 32,
    parentIdx: new Int32Array(32),
    tagId: new Int32Array(32).fill(77),
    idId: new Int32Array(32),
    classBits: new Int32Array(32).fill(0b11),
    classBitsHi: new Int32Array(32),
    ancestorBloomLo: new Uint32Array(32).fill(1),
    ancestorBloomHi: new Uint32Array(32),
    generation: 8,
    structureGen: 2,
  } as unknown as SoaSnapshot
  shared.attachSnapshot(bigSnap)
  assert.deepEqual(
    twin.readConsistent(t => [
      t.len,
      t.generation,
      t.tagId.length,
      t.tagId[0],
      t.tagId[31],
    ]),
    [32, 8, 32, 77, 77],
  )
  shared.dispose()
})
