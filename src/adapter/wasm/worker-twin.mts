import {
  SHARED_SOA_COLUMN_COUNT,
  SHARED_SOA_COL_BLOOM_HI,
  SHARED_SOA_COL_BLOOM_LO,
  SHARED_SOA_COL_CLASS_BITS,
  SHARED_SOA_COL_CLASS_BITS_HI,
  SHARED_SOA_COL_RESULTS,
  SHARED_SOA_COL_TAG_ID,
} from '../../core/unicode/constants.generated.mts'
import type { WasmSharedSoaBufferHandle } from './types.mts'

export function isSharedWasmMemory(memory: WebAssembly.Memory): boolean {
  return (
    typeof SharedArrayBuffer === 'function' &&
    memory.buffer instanceof SharedArrayBuffer
  )
}

export const SEQLOCK_SLOT_SEQ = 0
export const SEQLOCK_SLOT_LEN = 1
export const SEQLOCK_SLOT_GEN = 2
export const SEQLOCK_SLOT_CAP = 3
export const SEQLOCK_SLOT_PARENT_PTR = 4
export const SEQLOCK_SLOT_TAG_PTR = 5
export const SEQLOCK_SLOT_TAG_U8_PTR = 6
export const SEQLOCK_SLOT_ID_PTR = 7
export const SEQLOCK_SLOT_CLS_PTR = 8
export const SEQLOCK_SLOT_CLS_HI_PTR = 9
export const SEQLOCK_SLOT_BLOOM_LO_PTR = 10
export const SEQLOCK_SLOT_BLOOM_HI_PTR = 11
export const SEQLOCK_SLOT_RESULTS_PTR = 12
export const SEQLOCK_HEADER_BYTES = 64

export interface DedicatedWasmMemoryOptions {
  initialPages?: number
  maximumPages?: number
  shared?: boolean
}

export interface DedicatedWasmMemoryResult {
  memory: WebAssembly.Memory
  shared: boolean
}

export interface WasmSharedSoaColumnPointers {
  parentIdx: number
  tagId: number
  tagIdU8: number | null
  idId: number
  classBits: number
  classBitsHi: number | null
  bloomLo: number
  bloomHi: number
  results: number
}

export interface WasmSharedSoaWorkerDescriptor {
  schemaVersion: 1
  memory: WebAssembly.Memory
  shared: boolean
  seqlockBuffer: SharedArrayBuffer | null
  pointers: WasmSharedSoaColumnPointers
  capacity: number
  len: number
  generation: number
}

/**
 * Creates a dedicated `WebAssembly.Memory` for an isolated DOM SoA twin slab.
 * When `shared: true` is requested, attempts a `SharedArrayBuffer`-backed
 * memory for Web Worker sharing and falls back to a dedicated non-shared
 * `WebAssembly.Memory` if the host lacks cross-origin isolation.
 */
export function createDedicatedWasmMemory(
  options: DedicatedWasmMemoryOptions = {},
): DedicatedWasmMemoryResult {
  const initial = options.initialPages ?? 16
  const maximum = Math.max(initial, options.maximumPages ?? 1024)
  if (options.shared === true && typeof SharedArrayBuffer === 'function') {
    try {
      const memory = new WebAssembly.Memory({ initial, maximum, shared: true })
      if (memory.buffer instanceof SharedArrayBuffer) {
        return { memory, shared: true }
      }
    } catch {
      // Fall through to non-shared dedicated WebAssembly.Memory.
    }
  }
  return {
    memory: new WebAssembly.Memory({ initial, maximum }),
    shared: false,
  }
}

export function createSeqlockHeader(
  shared: boolean,
): { buffer: SharedArrayBuffer; view: Int32Array } | null {
  if (!shared || typeof SharedArrayBuffer !== 'function') {
    return null
  }
  const buffer = new SharedArrayBuffer(SEQLOCK_HEADER_BYTES)
  const view = new Int32Array(buffer)
  return { buffer, view }
}

export function copyTagIdToU8(
  dst: Uint8Array | null,
  src: Int32Array,
  len: number,
): void {
  if (dst === null) {
    return
  }
  for (let i = 0; i < len; i++) {
    const t = src[i]!
    dst[i] = t > 0 && t < 255 ? t : t === 0 ? 0 : 255
  }
}

export function copyInt32ToUint32Raw(
  dst: Uint32Array,
  src: Int32Array,
  len: number,
): void {
  const view = new Uint32Array(src.buffer, src.byteOffset, len)
  dst.set(view, 0)
}

export function publishSeqlockMeta(
  seqlock: Int32Array | null,
  len: number,
  generation: number,
  handle: WasmSharedSoaBufferHandle,
): void {
  if (!seqlock) {
    return
  }
  Atomics.store(seqlock, SEQLOCK_SLOT_LEN, len)
  Atomics.store(seqlock, SEQLOCK_SLOT_GEN, generation)
  Atomics.store(seqlock, SEQLOCK_SLOT_CAP, handle.capacity())
  Atomics.store(seqlock, SEQLOCK_SLOT_PARENT_PTR, handle.parent_idx_ptr())
  Atomics.store(seqlock, SEQLOCK_SLOT_TAG_PTR, handle.tag_id_ptr())
  Atomics.store(
    seqlock,
    SEQLOCK_SLOT_TAG_U8_PTR,
    typeof handle.tag_id_u8_ptr === 'function' ? handle.tag_id_u8_ptr() : -1,
  )
  Atomics.store(seqlock, SEQLOCK_SLOT_ID_PTR, handle.id_id_ptr())
  Atomics.store(seqlock, SEQLOCK_SLOT_CLS_PTR, handle.class_bits_ptr())
  Atomics.store(
    seqlock,
    SEQLOCK_SLOT_CLS_HI_PTR,
    typeof handle.class_bits_hi_ptr === 'function'
      ? handle.class_bits_hi_ptr()
      : -1,
  )
  Atomics.store(seqlock, SEQLOCK_SLOT_BLOOM_LO_PTR, handle.bloom_lo_ptr())
  Atomics.store(seqlock, SEQLOCK_SLOT_BLOOM_HI_PTR, handle.bloom_hi_ptr())
  Atomics.store(seqlock, SEQLOCK_SLOT_RESULTS_PTR, handle.result_ptr())
}

export function endSeqlockWrite(
  seqlock: Int32Array | null,
  len: number,
  generation: number,
  handle: WasmSharedSoaBufferHandle,
): void {
  if (!seqlock) {
    return
  }
  publishSeqlockMeta(seqlock, len, generation, handle)
  Atomics.add(seqlock, SEQLOCK_SLOT_SEQ, 1)
  if (typeof Atomics.notify === 'function') {
    Atomics.notify(seqlock, SEQLOCK_SLOT_SEQ)
  }
}

export function buildWorkerTwinDescriptor(
  memory: WebAssembly.Memory,
  shared: boolean,
  seqlockBuffer: SharedArrayBuffer | null,
  handle: WasmSharedSoaBufferHandle,
  generation: number,
): WasmSharedSoaWorkerDescriptor {
  return {
    schemaVersion: 1,
    memory,
    shared,
    seqlockBuffer,
    pointers: {
      parentIdx: handle.parent_idx_ptr(),
      tagId: handle.tag_id_ptr(),
      tagIdU8:
        typeof handle.tag_id_u8_ptr === 'function'
          ? handle.tag_id_u8_ptr()
          : null,
      idId: handle.id_id_ptr(),
      classBits: handle.class_bits_ptr(),
      classBitsHi:
        typeof handle.class_bits_hi_ptr === 'function'
          ? handle.class_bits_hi_ptr()
          : null,
      bloomLo: handle.bloom_lo_ptr(),
      bloomHi: handle.bloom_hi_ptr(),
      results: handle.result_ptr(),
    },
    capacity: handle.capacity(),
    len: handle.len(),
    generation: generation < 0 ? 0 : generation,
  }
}

/**
 * Worker-side zero-copy reader over a `WasmSharedSoa` `SharedArrayBuffer`
 * `WebAssembly.Memory` slab with seqlock torn-read protection via `Atomics`.
 */
export class WasmSharedSoaWorkerTwin {
  private readonly descriptor: WasmSharedSoaWorkerDescriptor
  private readonly seqlock: Int32Array | null
  private buffer: ArrayBufferLike | null = null
  private boundCap = -1
  private boundTagPtr = -1

  public parentIdx!: Uint32Array
  public tagId!: Uint32Array
  public tagIdU8: Uint8Array | null = null
  public idId!: Uint32Array
  public classBits!: Uint32Array
  public classBitsHi: Uint32Array | null = null
  public bloomLo!: Uint32Array
  public bloomHi!: Uint32Array
  public results!: Uint32Array

  public constructor(descriptor: WasmSharedSoaWorkerDescriptor) {
    this.descriptor = descriptor
    this.seqlock = descriptor.seqlockBuffer
      ? new Int32Array(descriptor.seqlockBuffer)
      : null
    this.rebindViews()
  }

  public get isShared(): boolean {
    return this.descriptor.shared
  }

  public get len(): number {
    return this.seqlock
      ? Atomics.load(this.seqlock, SEQLOCK_SLOT_LEN)
      : this.descriptor.len
  }

  public get generation(): number {
    return this.seqlock
      ? Atomics.load(this.seqlock, SEQLOCK_SLOT_GEN)
      : this.descriptor.generation
  }

  public get capacity(): number {
    return this.seqlock
      ? Atomics.load(this.seqlock, SEQLOCK_SLOT_CAP) || this.descriptor.capacity
      : this.descriptor.capacity
  }

  private readLivePointers(): WasmSharedSoaColumnPointers {
    if (!this.seqlock) {
      return this.descriptor.pointers
    }
    const tagU8 = Atomics.load(this.seqlock, SEQLOCK_SLOT_TAG_U8_PTR)
    const clsHi = Atomics.load(this.seqlock, SEQLOCK_SLOT_CLS_HI_PTR)
    return {
      parentIdx: Atomics.load(this.seqlock, SEQLOCK_SLOT_PARENT_PTR),
      tagId: Atomics.load(this.seqlock, SEQLOCK_SLOT_TAG_PTR),
      tagIdU8: tagU8 >= 0 ? tagU8 : null,
      idId: Atomics.load(this.seqlock, SEQLOCK_SLOT_ID_PTR),
      classBits: Atomics.load(this.seqlock, SEQLOCK_SLOT_CLS_PTR),
      classBitsHi: clsHi >= 0 ? clsHi : null,
      bloomLo: Atomics.load(this.seqlock, SEQLOCK_SLOT_BLOOM_LO_PTR),
      bloomHi: Atomics.load(this.seqlock, SEQLOCK_SLOT_BLOOM_HI_PTR),
      results: Atomics.load(this.seqlock, SEQLOCK_SLOT_RESULTS_PTR),
    }
  }

  public rebindViews(): void {
    const buf = this.descriptor.memory.buffer
    const cap = this.capacity
    const ptrs = this.readLivePointers()
    this.parentIdx = new Uint32Array(buf, ptrs.parentIdx, cap)
    this.tagId = new Uint32Array(buf, ptrs.tagId, cap)
    this.tagIdU8 =
      ptrs.tagIdU8 !== null ? new Uint8Array(buf, ptrs.tagIdU8, cap) : null
    this.idId = new Uint32Array(buf, ptrs.idId, cap)
    this.classBits = new Uint32Array(buf, ptrs.classBits, cap)
    this.classBitsHi =
      ptrs.classBitsHi !== null
        ? new Uint32Array(buf, ptrs.classBitsHi, cap)
        : null
    this.bloomLo = new Uint32Array(buf, ptrs.bloomLo, cap)
    this.bloomHi = new Uint32Array(buf, ptrs.bloomHi, cap)
    this.results = new Uint32Array(buf, ptrs.results, cap)
    this.buffer = buf
    this.boundCap = cap
    this.boundTagPtr = ptrs.tagId
  }

  private needsRebind(): boolean {
    if (this.buffer !== this.descriptor.memory.buffer) {
      return true
    }
    if (!this.seqlock) {
      return false
    }
    return (
      this.boundCap !== this.capacity ||
      this.boundTagPtr !== Atomics.load(this.seqlock, SEQLOCK_SLOT_TAG_PTR)
    )
  }

  /**
   * Executes `reader` under seqlock verification, retrying if the main thread
   * commits a concurrent SoA mutation mid-read.
   */
  public readConsistent<T>(
    reader: (twin: WasmSharedSoaWorkerTwin) => T,
    maxRetries = 16,
  ): T {
    if (!this.seqlock) {
      if (this.needsRebind()) {
        this.rebindViews()
      }
      return reader(this)
    }
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const seq0 = Atomics.load(this.seqlock, SEQLOCK_SLOT_SEQ)
      if ((seq0 & 1) !== 0) {
        continue
      }
      if (this.needsRebind()) {
        this.rebindViews()
      }
      const value = reader(this)
      const seq1 = Atomics.load(this.seqlock, SEQLOCK_SLOT_SEQ)
      if (seq0 === seq1) {
        return value
      }
    }
    throw new Error(
      'WasmSharedSoaWorkerTwin: exceeded maxRetries while main thread held seqlock',
    )
  }
}

const EMPTY_U32 = new Uint32Array(0)

export interface BoundSharedSoaViews {
  parentIdx: Uint32Array
  tagId: Uint32Array
  tagIdU8: Uint8Array | null
  idId: Uint32Array
  classBits: Uint32Array
  classBitsHi: Uint32Array | null
  bloomLo: Uint32Array
  bloomHi: Uint32Array
  results: Uint32Array
}

/**
 * Binds JS TypedArray views over `SharedSoaBuffer` linear memory using the
 * 2-call fast path (`capacity()` + `slab_ptr()`) when available, falling back
 * to individual pointer getters for legacy/mock handles.
 */
export function bindSharedSoaViews(
  buf: ArrayBufferLike,
  handle: WasmSharedSoaBufferHandle,
  bindAuxColumns: boolean,
): BoundSharedSoaViews {
  const cap = handle.capacity()
  if (typeof handle.slab_ptr === 'function') {
    const base = handle.slab_ptr()
    const strideBytes = cap * 4
    return {
      tagId: new Uint32Array(
        buf,
        base + strideBytes * SHARED_SOA_COL_TAG_ID,
        cap,
      ),
      classBits: new Uint32Array(
        buf,
        base + strideBytes * SHARED_SOA_COL_CLASS_BITS,
        cap,
      ),
      classBitsHi: new Uint32Array(
        buf,
        base + strideBytes * SHARED_SOA_COL_CLASS_BITS_HI,
        cap,
      ),
      bloomLo: new Uint32Array(
        buf,
        base + strideBytes * SHARED_SOA_COL_BLOOM_LO,
        cap,
      ),
      bloomHi: new Uint32Array(
        buf,
        base + strideBytes * SHARED_SOA_COL_BLOOM_HI,
        cap,
      ),
      results: new Uint32Array(
        buf,
        base + strideBytes * SHARED_SOA_COL_RESULTS,
        cap,
      ),
      tagIdU8:
        typeof handle.tag_id_u8_ptr === 'function'
          ? new Uint8Array(
              buf,
              base + strideBytes * SHARED_SOA_COLUMN_COUNT,
              cap,
            )
          : null,
      parentIdx: bindAuxColumns
        ? new Uint32Array(buf, handle.parent_idx_ptr(), cap)
        : EMPTY_U32,
      idId: bindAuxColumns
        ? new Uint32Array(buf, handle.id_id_ptr(), cap)
        : EMPTY_U32,
    }
  }
  return {
    parentIdx: new Uint32Array(buf, handle.parent_idx_ptr(), cap),
    tagId: new Uint32Array(buf, handle.tag_id_ptr(), cap),
    tagIdU8:
      typeof handle.tag_id_u8_ptr === 'function'
        ? new Uint8Array(buf, handle.tag_id_u8_ptr(), cap)
        : null,
    idId: new Uint32Array(buf, handle.id_id_ptr(), cap),
    classBits: new Uint32Array(buf, handle.class_bits_ptr(), cap),
    classBitsHi:
      typeof handle.class_bits_hi_ptr === 'function'
        ? new Uint32Array(buf, handle.class_bits_hi_ptr(), cap)
        : null,
    bloomLo: new Uint32Array(buf, handle.bloom_lo_ptr(), cap),
    bloomHi: new Uint32Array(buf, handle.bloom_hi_ptr(), cap),
    results: new Uint32Array(buf, handle.result_ptr(), cap),
  }
}
