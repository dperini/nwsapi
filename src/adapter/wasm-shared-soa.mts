import { ensureAncestorBlooms } from '../core/cache/soa/bloom.mts'
import type { SoaSnapshot } from '../core/cache/soa/snapshot.mts'

export interface WasmSharedSoaExports {
  memory: WebAssembly.Memory
  SharedSoaBuffer: new (capacity: number) => WasmSharedSoaBufferHandle
}

export interface WasmSharedSoaBufferHandle {
  capacity: () => number
  len: () => number
  reserve: (minCapacity: number) => void
  set_len: (len: number) => void
  slab_ptr?: () => number
  column_stride?: () => number
  parent_idx_ptr: () => number
  tag_id_ptr: () => number
  id_id_ptr: () => number
  class_bits_ptr: () => number
  bloom_lo_ptr: () => number
  bloom_hi_ptr: () => number
  result_ptr: () => number
  filter_simd: (
    start: number,
    end: number,
    wantTag: number,
    wantClassMask: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ) => number
  free?: () => void
}

/**
 * Zero-copy memcpy helper viewing an `Int32Array` slice as a `Uint32Array`
 * over the exact same `ArrayBuffer` byte range so V8 lowers `TypedArray.set`
 * to a raw `memcpy` instead of element-by-element signed->unsigned conversion.
 */
function copyInt32ToUint32Raw(dst: Uint32Array, src: Int32Array): void {
  const view = new Uint32Array(src.buffer, src.byteOffset, src.length)
  dst.set(view, 0)
}

/**
 * Zero-copy JavaScript view over a Rust `SharedSoaBuffer` allocated directly
 * inside WebAssembly linear memory (single contiguous 64-byte-aligned slab).
 * Automatically re-binds `Uint32Array`/`Int32Array` views only when
 * `wasm.memory.buffer` grows/detaches.
 */
export class WasmSharedSoa {
  private readonly memory: WebAssembly.Memory
  private readonly handle: WasmSharedSoaBufferHandle
  private buffer: ArrayBufferLike | null = null
  private lastSnap: SoaSnapshot | null = null
  private lastGen = -1
  private attachedSnap: SoaSnapshot | null = null

  public parentIdx!: Uint32Array
  public tagId!: Uint32Array
  public idId!: Uint32Array
  public classBits!: Uint32Array
  public bloomLo!: Uint32Array
  public bloomHi!: Uint32Array
  public results!: Uint32Array

  public constructor(exports: WasmSharedSoaExports, initialCapacity = 1024) {
    this.memory = exports.memory
    this.handle = new exports.SharedSoaBuffer(initialCapacity)
    this.rebindViews()
  }

  private rebindViews(): void {
    const buf = this.memory.buffer
    const cap = this.handle.capacity()
    this.parentIdx = new Uint32Array(buf, this.handle.parent_idx_ptr(), cap)
    this.tagId = new Uint32Array(buf, this.handle.tag_id_ptr(), cap)
    this.idId = new Uint32Array(buf, this.handle.id_id_ptr(), cap)
    this.classBits = new Uint32Array(buf, this.handle.class_bits_ptr(), cap)
    this.bloomLo = new Uint32Array(buf, this.handle.bloom_lo_ptr(), cap)
    this.bloomHi = new Uint32Array(buf, this.handle.bloom_hi_ptr(), cap)
    this.results = new Uint32Array(buf, this.handle.result_ptr(), cap)
    this.buffer = buf
  }

  private rebindSnapshotViews(snap: SoaSnapshot): void {
    const buf = this.memory.buffer
    const cap = this.handle.capacity()
    const len = snap.nodes.length
    const tagBacking = new Int32Array(buf, this.handle.tag_id_ptr(), cap)
    const clsBacking = new Int32Array(buf, this.handle.class_bits_ptr(), cap)
    snap._tagId = tagBacking
    snap.tagId = tagBacking.subarray(0, len)
    snap._classBits = clsBacking
    snap.classBits = clsBacking.subarray(0, len)
    snap._bloomLo = this.bloomLo
    snap.ancestorBloomLo = this.bloomLo.subarray(0, len)
    snap._bloomHi = this.bloomHi
    snap.ancestorBloomHi = this.bloomHi.subarray(0, len)
    snap.capacity = Math.min(snap.capacity, cap)
  }

  private ensureCapacity(len: number): void {
    if (len > this.handle.capacity()) {
      this.handle.reserve(len)
      this.rebindViews()
      return
    }
    if (this.buffer !== this.memory.buffer) {
      this.rebindViews()
    }
  }

  private isSnapDetachedOrWasmBacked(
    snap: SoaSnapshot,
    prevBuf: ArrayBufferLike | null,
  ): boolean {
    const tagBuf = snap.tagId.buffer
    return (
      tagBuf === this.memory.buffer ||
      tagBuf === prevBuf ||
      tagBuf.byteLength === 0
    )
  }

  /**
   * True zero-copy linear-memory attachment: backs `snap`'s hot SIMD columns
   * (`tagId`, `classBits`, `ancestorBloomLo`, `ancestorBloomHi`) DIRECTLY over
   * `wasm.memory.buffer` so incremental JS mutations patch WASM linear memory
   * in place with **0 bytes copied** on subsequent queries!
   */
  public attachSnapshot(snap: SoaSnapshot): void {
    const prevBuf = this.buffer
    const alreadyInWasm =
      this.attachedSnap === snap &&
      this.isSnapDetachedOrWasmBacked(snap, prevBuf)

    if (alreadyInWasm) {
      // Preserve any tail-appended elements in WASM linear memory before reserve()
      const len = snap.nodes.length
      if (len <= this.handle.capacity()) {
        this.handle.set_len(len)
      }
      this.ensureCapacity(Math.max(snap.capacity, len))
      this.handle.set_len(len)
      this.rebindSnapshotViews(snap)
      this.lastSnap = snap
      this.lastGen = snap.generation
      return
    }

    if (snap.ancestorBloomReady === false) {
      ensureAncestorBlooms(snap)
    }
    const len = snap.nodes.length
    const targetCap = Math.max(snap.capacity || len, len)
    this.ensureCapacity(targetCap)

    copyInt32ToUint32Raw(this.tagId, snap.tagId)
    copyInt32ToUint32Raw(this.classBits, snap.classBits)
    this.bloomLo.set(snap.ancestorBloomLo, 0)
    this.bloomHi.set(snap.ancestorBloomHi, 0)
    this.handle.set_len(len)

    this.rebindSnapshotViews(snap)
    this.attachedSnap = snap
    this.lastSnap = snap
    this.lastGen = snap.generation
  }

  /**
   * Mirrors `snap` SIMD columns (`tagId`, `classBits`, `bloomLo`, `bloomHi`)
   * into WASM linear memory using raw `Uint32Array` `memcpy` views only when
   * the snapshot or its mutation generation has changed. When `snap` is
   * already zero-copy attached via `attachSnapshot()`, copies **0 bytes** and
   * safely rebinds views after `wasm.memory.grow()` without touching detached
   * `ArrayBuffer`s!
   */
  public syncSnapshot(snap: SoaSnapshot): void {
    if (this.attachedSnap === snap) {
      const prevBuf = this.buffer
      if (this.buffer !== this.memory.buffer) {
        this.rebindViews()
      }
      if (
        snap.tagId.buffer === this.memory.buffer &&
        snap.classBits.buffer === this.memory.buffer &&
        snap.ancestorBloomLo.buffer === this.memory.buffer &&
        snap.ancestorBloomHi.buffer === this.memory.buffer
      ) {
        this.handle.set_len(snap.nodes.length)
        this.lastGen = snap.generation
        return
      }
      if (this.isSnapDetachedOrWasmBacked(snap, prevBuf)) {
        // wasm.memory.grow() detached the old views; column data is already live
        // in WASM linear memory, so only rebind views without copying.
        this.handle.set_len(snap.nodes.length)
        this.rebindSnapshotViews(snap)
        this.lastGen = snap.generation
        return
      }
      // Snapshot outgrew or reallocated its JS backing buffers; copy & re-attach.
      this.attachSnapshot(snap)
      return
    }
    if (this.lastSnap === snap && this.lastGen === snap.generation) {
      if (this.buffer !== this.memory.buffer) {
        this.rebindViews()
      }
      return
    }
    if (snap.ancestorBloomReady === false) {
      ensureAncestorBlooms(snap)
    }
    const len = snap.nodes.length
    this.ensureCapacity(len)
    copyInt32ToUint32Raw(this.tagId, snap.tagId)
    copyInt32ToUint32Raw(this.classBits, snap.classBits)
    this.bloomLo.set(snap.ancestorBloomLo, 0)
    this.bloomHi.set(snap.ancestorBloomHi, 0)
    this.handle.set_len(len)
    this.lastSnap = snap
    this.lastGen = snap.generation
  }

  /**
   * Runs the in-place WASM SIMD pre-filter over `[start, end)` and returns
   * ONLY the matched count (zero `.subarray()` allocation). Callers can read
   * `this.results[0..count]` directly.
   */
  public filterSimdCount(
    start: number,
    end: number,
    wantTag: number,
    wantClassMask: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ): number {
    if (this.buffer !== this.memory.buffer) {
      this.rebindViews()
    }
    const count = this.handle.filter_simd(
      start,
      end,
      wantTag >>> 0,
      wantClassMask >>> 0,
      wantBloomLo >>> 0,
      wantBloomHi >>> 0,
    )
    if (this.buffer !== this.memory.buffer) {
      this.rebindViews()
    }
    return count
  }

  /**
   * Runs the in-place WASM SIMD pre-filter over `[start, end)` and returns a
   * zero-copy `Uint32Array` subarray view into the matched dense indices.
   */
  public filterSimd(
    start: number,
    end: number,
    wantTag: number,
    wantClassMask: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ): Uint32Array {
    const count = this.filterSimdCount(
      start,
      end,
      wantTag,
      wantClassMask,
      wantBloomLo,
      wantBloomHi,
    )
    return this.results.subarray(0, count)
  }

  public dispose(): void {
    this.handle.free?.()
    this.attachedSnap = null
    this.lastSnap = null
    this.lastGen = -1
  }
}
