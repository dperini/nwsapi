import { ensureAncestorBlooms } from '../core/cache/soa/bloom.mts'
import type { SoaSnapshot } from '../core/cache/soa/snapshot.mts'
import type {
  WasmSharedSoaBufferHandle,
  WasmSharedSoaExports,
  WasmSharedSoaOptions,
} from './wasm/types.mts'
import {
  buildWorkerTwinDescriptor,
  copyInt32ToUint32Raw,
  copyTagIdToU8,
  createDedicatedWasmMemory,
  createSeqlockHeader,
  endSeqlockWrite,
  isSharedWasmMemory,
  publishSeqlockMeta,
  SEQLOCK_SLOT_SEQ,
  WasmSharedSoaWorkerTwin,
} from './wasm/worker-twin.mts'
import type {
  DedicatedWasmMemoryOptions,
  WasmSharedSoaWorkerDescriptor,
} from './wasm/worker-twin.mts'

export { createDedicatedWasmMemory, WasmSharedSoaWorkerTwin }
export type {
  WasmSharedSoaBufferHandle,
  WasmSharedSoaExports,
  WasmSharedSoaOptions,
} from './wasm/types.mts'
export type {
  DedicatedWasmMemoryOptions,
  DedicatedWasmMemoryResult,
  WasmSharedSoaColumnPointers,
  WasmSharedSoaWorkerDescriptor,
} from './wasm/worker-twin.mts'

/**
 * JavaScript view over a Rust `SharedSoaBuffer` allocated inside WebAssembly
 * linear memory. Uses zero-copy aliasing on `SharedArrayBuffer` or dedicated
 * memory, and safe raw-column mirroring on shared non-SAB memory.
 */
export class WasmSharedSoa {
  private readonly memory: WebAssembly.Memory
  private readonly handle: WasmSharedSoaBufferHandle
  private readonly canAliasLinearMemory: boolean
  public readonly isZeroCopyAliased: boolean
  public readonly isSharedArrayBuffer: boolean
  private readonly seqlockBuffer: SharedArrayBuffer | null
  private readonly seqlock: Int32Array | null
  private buffer: ArrayBufferLike | null = null
  private lastSnap: SoaSnapshot | null = null
  private lastGen = -1
  private lastStructGen = -1
  private lastTagLen = -1
  private attachedSnap: SoaSnapshot | null = null

  public parentIdx!: Uint32Array
  public tagId!: Uint32Array
  public tagIdU8: Uint8Array | null = null
  public idId!: Uint32Array
  public classBits!: Uint32Array
  public classBitsHi: Uint32Array | null = null
  public bloomLo!: Uint32Array
  public bloomHi!: Uint32Array
  public results!: Uint32Array

  public constructor(
    exports: WasmSharedSoaExports,
    initialCapacity = 1024,
    options?: WasmSharedSoaOptions,
  ) {
    this.memory = exports.memory
    const shared = isSharedWasmMemory(exports.memory)
    this.isSharedArrayBuffer = shared
    this.canAliasLinearMemory = shared || options?.dedicatedMemory === true
    this.isZeroCopyAliased = this.canAliasLinearMemory
    const seqlock = createSeqlockHeader(shared)
    this.seqlockBuffer = seqlock ? seqlock.buffer : null
    this.seqlock = seqlock ? seqlock.view : null
    this.handle = new exports.SharedSoaBuffer(initialCapacity)
    this.rebindViews()
    publishSeqlockMeta(this.seqlock, 0, 0, this.handle)
  }

  public static fromDedicatedMemory(
    instantiate: (memory: WebAssembly.Memory) => WasmSharedSoaExports,
    options: DedicatedWasmMemoryOptions & { initialCapacity?: number } = {},
  ): WasmSharedSoa {
    const { memory } = createDedicatedWasmMemory(options)
    return new WasmSharedSoa(
      instantiate(memory),
      options.initialCapacity ?? 1024,
      {
        dedicatedMemory: true,
      },
    )
  }

  public static attachWorkerTwin(
    descriptor: WasmSharedSoaWorkerDescriptor,
  ): WasmSharedSoaWorkerTwin {
    return new WasmSharedSoaWorkerTwin(descriptor)
  }

  public beginWrite(): void {
    if (this.seqlock) {
      Atomics.add(this.seqlock, SEQLOCK_SLOT_SEQ, 1)
    }
  }

  public endWrite(len: number, generation: number): void {
    endSeqlockWrite(this.seqlock, len, generation, this.handle)
  }

  public exportWorkerTwinDescriptor(): WasmSharedSoaWorkerDescriptor {
    return buildWorkerTwinDescriptor(
      this.memory,
      this.isSharedArrayBuffer,
      this.seqlockBuffer,
      this.handle,
      this.lastGen,
    )
  }

  private rebindViews(): void {
    const buf = this.memory.buffer
    const cap = this.handle.capacity()
    this.parentIdx = new Uint32Array(buf, this.handle.parent_idx_ptr(), cap)
    this.tagId = new Uint32Array(buf, this.handle.tag_id_ptr(), cap)
    this.tagIdU8 =
      typeof this.handle.tag_id_u8_ptr === 'function'
        ? new Uint8Array(buf, this.handle.tag_id_u8_ptr(), cap)
        : null
    this.idId = new Uint32Array(buf, this.handle.id_id_ptr(), cap)
    this.classBits = new Uint32Array(buf, this.handle.class_bits_ptr(), cap)
    this.classBitsHi =
      typeof this.handle.class_bits_hi_ptr === 'function'
        ? new Uint32Array(buf, this.handle.class_bits_hi_ptr(), cap)
        : null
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
    if (typeof this.handle.class_bits_hi_ptr === 'function') {
      const clsHiBacking = new Int32Array(
        buf,
        this.handle.class_bits_hi_ptr(),
        cap,
      )
      snap._classBitsHi = clsHiBacking
      snap.classBitsHi = clsHiBacking.subarray(0, len)
    }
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

  private isSnapLiveInWasm(snap: SoaSnapshot): boolean {
    const buf = this.memory.buffer
    return (
      snap.tagId.buffer === buf &&
      snap.classBits.buffer === buf &&
      snap.ancestorBloomLo.buffer === buf &&
      snap.ancestorBloomHi.buffer === buf
    )
  }

  private assertNotMutatedWhileDetached(snap: SoaSnapshot): void {
    const detached =
      snap.tagId.buffer.byteLength === 0 ||
      snap.classBits.buffer.byteLength === 0 ||
      snap.ancestorBloomLo.buffer.byteLength === 0 ||
      snap.ancestorBloomHi.buffer.byteLength === 0
    if (detached && snap.generation !== this.lastGen) {
      throw new Error(
        'WasmSharedSoa: detached TypedArray mutated after WebAssembly.Memory.grow(); use a SharedArrayBuffer or non-aliased JS ArrayBuffer mode',
      )
    }
  }

  private syncAttachedTagU8(snap: SoaSnapshot): void {
    const len = snap.nodes.length
    const sGen = snap.structureGen
    const structChanged =
      sGen !== undefined
        ? sGen !== this.lastStructGen
        : snap.generation !== this.lastGen
    if (this.tagIdU8 !== null && (structChanged || len !== this.lastTagLen)) {
      copyTagIdToU8(this.tagIdU8, snap.tagId, len)
      this.lastStructGen = sGen ?? -1
      this.lastTagLen = len
    }
  }

  private mirrorSnapshotToWasm(snap: SoaSnapshot, targetCap: number): void {
    if (snap.ancestorBloomReady === false) {
      ensureAncestorBlooms(snap)
    }
    const len = snap.nodes.length
    this.beginWrite()
    try {
      this.ensureCapacity(targetCap)
      copyInt32ToUint32Raw(this.tagId, snap.tagId, len)
      copyTagIdToU8(this.tagIdU8, snap.tagId, len)
      copyInt32ToUint32Raw(this.classBits, snap.classBits, len)
      if (this.classBitsHi !== null) {
        copyInt32ToUint32Raw(this.classBitsHi, snap.classBitsHi, len)
      }
      this.bloomLo.set(snap.ancestorBloomLo.subarray(0, len), 0)
      this.bloomHi.set(snap.ancestorBloomHi.subarray(0, len), 0)
      this.handle.set_len(len)
    } finally {
      this.endWrite(len, snap.generation)
    }
    this.lastSnap = snap
    this.lastGen = snap.generation
    this.lastStructGen = snap.structureGen ?? -1
    this.lastTagLen = len
  }

  private syncAttachedSnapshot(snap: SoaSnapshot): void {
    const prevBuf = this.buffer
    if (this.buffer !== this.memory.buffer) {
      this.rebindViews()
    }
    if (this.isSnapLiveInWasm(snap)) {
      this.beginWrite()
      try {
        this.handle.set_len(snap.nodes.length)
        this.syncAttachedTagU8(snap)
      } finally {
        this.endWrite(snap.nodes.length, snap.generation)
      }
      this.lastGen = snap.generation
      return
    }
    if (this.isSnapDetachedOrWasmBacked(snap, prevBuf)) {
      this.assertNotMutatedWhileDetached(snap)
      this.beginWrite()
      try {
        this.handle.set_len(snap.nodes.length)
        this.rebindSnapshotViews(snap)
        this.syncAttachedTagU8(snap)
      } finally {
        this.endWrite(snap.nodes.length, snap.generation)
      }
      this.lastGen = snap.generation
      return
    }
    // Snapshot outgrew or reallocated its JS backing buffers; copy & re-attach.
    this.attachSnapshot(snap)
  }

  public attachSnapshot(snap: SoaSnapshot): void {
    if (!this.canAliasLinearMemory) {
      this.syncSnapshot(snap)
      return
    }
    const prevBuf = this.buffer
    const alreadyInWasm =
      this.attachedSnap === snap &&
      this.isSnapDetachedOrWasmBacked(snap, prevBuf)

    if (alreadyInWasm) {
      this.assertNotMutatedWhileDetached(snap)
      const len = snap.nodes.length
      this.beginWrite()
      try {
        if (len <= this.handle.capacity()) {
          this.handle.set_len(len)
        }
        this.ensureCapacity(Math.max(snap.capacity, len))
        this.handle.set_len(len)
        this.rebindSnapshotViews(snap)
        copyTagIdToU8(this.tagIdU8, snap.tagId, len)
      } finally {
        this.endWrite(len, snap.generation)
      }
      this.lastSnap = snap
      this.lastGen = snap.generation
      this.lastStructGen = snap.structureGen ?? -1
      this.lastTagLen = len
      return
    }

    const len = snap.nodes.length
    this.mirrorSnapshotToWasm(snap, Math.max(snap.capacity || len, len))
    this.rebindSnapshotViews(snap)
    this.attachedSnap = snap
  }

  /**
   * Synchronizes `snap` SIMD columns (`tagId`, `classBits`, `bloomLo`,
   * `bloomHi`) into WASM linear memory when the snapshot or its mutation
   * generation has changed.
   */
  public syncSnapshot(snap: SoaSnapshot): void {
    if (this.canAliasLinearMemory && this.attachedSnap === snap) {
      this.syncAttachedSnapshot(snap)
      return
    }
    if (this.lastSnap === snap && this.lastGen === snap.generation) {
      if (this.buffer !== this.memory.buffer) {
        this.rebindViews()
      }
      return
    }
    this.mirrorSnapshotToWasm(snap, snap.nodes.length)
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
    const useCompact =
      this.tagIdU8 !== null &&
      typeof this.handle.filter_simd_compact === 'function' &&
      wantTag > 0 &&
      wantTag < 255
    const count = useCompact
      ? this.handle.filter_simd_compact!(
          start,
          end,
          wantTag >>> 0,
          wantClassMask >>> 0,
          wantBloomLo >>> 0,
          wantBloomHi >>> 0,
        )
      : this.handle.filter_simd(
          start,
          end,
          wantTag >>> 0,
          wantClassMask >>> 0,
          wantBloomLo >>> 0,
          wantBloomHi >>> 0,
        )
    if (this.buffer !== this.memory.buffer) {
      this.rebindViews()
      if (this.canAliasLinearMemory && this.attachedSnap !== null) {
        this.rebindSnapshotViews(this.attachedSnap)
      }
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

  /**
   * Runs the 64-bit class bitmask (`classBits` + `classBitsHi`) WASM SIMD
   * pre-filter over `[start, end)` and returns ONLY the matched count.
   */
  public filterSimdV2Count(
    start: number,
    end: number,
    wantTag: number,
    wantClassLo: number,
    wantClassHi: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ): number {
    if (this.buffer !== this.memory.buffer) {
      this.rebindViews()
    }
    if (typeof this.handle.filter_simd_v2 !== 'function') {
      return this.filterSimdCount(
        start,
        end,
        wantTag,
        wantClassLo,
        wantBloomLo,
        wantBloomHi,
      )
    }
    const count = this.handle.filter_simd_v2(
      start,
      end,
      wantTag >>> 0,
      wantClassLo >>> 0,
      wantClassHi >>> 0,
      wantBloomLo >>> 0,
      wantBloomHi >>> 0,
    )
    if (this.buffer !== this.memory.buffer) {
      this.rebindViews()
      if (this.canAliasLinearMemory && this.attachedSnap !== null) {
        this.rebindSnapshotViews(this.attachedSnap)
      }
    }
    return count
  }

  /**
   * Runs the 64-bit class bitmask WASM SIMD pre-filter over `[start, end)`
   * and returns a zero-copy `Uint32Array` subarray view.
   */
  public filterSimdV2(
    start: number,
    end: number,
    wantTag: number,
    wantClassLo: number,
    wantClassHi: number,
    wantBloomLo: number,
    wantBloomHi: number,
  ): Uint32Array {
    const count = this.filterSimdV2Count(
      start,
      end,
      wantTag,
      wantClassLo,
      wantClassHi,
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
