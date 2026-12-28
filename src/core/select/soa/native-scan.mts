import { ensureAncestorBlooms } from '../../cache/soa/bloom.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import {
  NATIVE_SOA_FIRST_CHUNK,
  NATIVE_SOA_MAX_SCRATCH,
  NATIVE_SOA_SCAN_MIN_LEN,
} from '../../unicode/constants.generated.mts'
import { isSimpleStep, matchesArm } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'

export { NATIVE_SOA_SCAN_MIN_LEN }

export type NativeSoaV2Filter = (
  tagId: Uint32Array,
  classBits: Uint32Array,
  classBitsHi: Uint32Array,
  bloomLo: Uint32Array,
  bloomHi: Uint32Array,
  start: number,
  end: number,
  wantTag: number,
  wantClassLo: number,
  wantClassHi: number,
  wantBloomLo: number,
  wantBloomHi: number,
  out: Uint32Array,
) => number

interface CachedU32Views {
  tagBuf: ArrayBufferLike
  tagOff: number
  classBuf: ArrayBufferLike
  classOff: number
  classHiBuf: ArrayBufferLike
  classHiOff: number
  len: number
  tagId: Uint32Array
  classBits: Uint32Array
  classBitsHi: Uint32Array
}

let explicitFilter: NativeSoaV2Filter | null | undefined = undefined
let autoDetectedFilter: NativeSoaV2Filter | null | undefined = undefined
let scratchOut: Uint32Array | null = null
let viewCache: WeakMap<SoaSnapshot, CachedU32Views> | null | undefined =
  undefined

function getGlobalFilterSym(): symbol | null {
  if (typeof Symbol === 'function' && typeof Symbol.for === 'function') {
    return Symbol.for('nwsapi.nativeSoaV2Filter')
  }
  return null
}

function getViewCache(): WeakMap<SoaSnapshot, CachedU32Views> | null {
  if (viewCache === undefined) {
    try {
      viewCache =
        typeof WeakMap === 'function'
          ? new WeakMap<SoaSnapshot, CachedU32Views>()
          : null
    } catch {
      viewCache = null
    }
  }
  return viewCache
}

const MAX_NATIVE_SCRATCH = NATIVE_SOA_MAX_SCRATCH
const NATIVE_FIRST_CHUNK = NATIVE_SOA_FIRST_CHUNK

function getScratchOut(minLen: number): Uint32Array {
  if (minLen > MAX_NATIVE_SCRATCH) {
    return new Uint32Array(minLen)
  }
  if (!scratchOut || scratchOut.length < minLen) {
    let cap =
      scratchOut && scratchOut.length ? scratchOut.length : NATIVE_FIRST_CHUNK
    while (cap < minLen) {
      cap *= 2
    }
    scratchOut = new Uint32Array(Math.min(cap, MAX_NATIVE_SCRATCH))
  }
  return scratchOut
}

function tryLoadNodeAddonFilter(): NativeSoaV2Filter | null {
  if (
    typeof process !== 'object' ||
    process === null ||
    !process.versions ||
    !process.versions.node
  ) {
    return null
  }
  const proc = process as unknown as {
    env?: Record<string, string | undefined>
    getBuiltinModule?: (id: string) => unknown
  }
  if (proc.env && proc.env['NWSAPI_DISABLE_NATIVE_SOA'] === '1') {
    return null
  }
  const addonPath = proc.env ? proc.env['NWSAPI_NODE_ADDON'] : undefined
  if (!addonPath || typeof proc.getBuiltinModule !== 'function') {
    return null
  }
  try {
    const mod = proc.getBuiltinModule('node:module') as {
      createRequire?: (filename: string) => (id: string) => unknown
    } | null
    if (!mod || typeof mod.createRequire !== 'function') {
      return null
    }
    const req = mod.createRequire(addonPath)
    const addon = req(addonPath) as {
      filterSharedSoaV2?: NativeSoaV2Filter
    } | null
    if (addon && typeof addon.filterSharedSoaV2 === 'function') {
      return addon.filterSharedSoaV2
    }
  } catch {
    return null
  }
  return null
}

/**
 * Registers (or clears with `null`) the native zero-copy `filter_shared_soa_v2`
 * SIMD backend used by dense SoA range scans when `scanLen >= 512`.
 */
export function registerNativeSoaFilter(fn: NativeSoaV2Filter | null): void {
  explicitFilter = fn
}

/**
 * Resets auto-detection state (primarily for tests toggling
 * `NWSAPI_NODE_ADDON`).
 */
export function resetNativeSoaFilterCache(): void {
  explicitFilter = undefined
  autoDetectedFilter = undefined
}

/**
 * Resolves the active zero-copy `filter_shared_soa_v2` backend, checking:
 *
 * 1. Explicit `registerNativeSoaFilter(fn)` override
 * 2. `globalThis[Symbol.for('nwsapi.nativeSoaV2Filter')]`
 * 3. Node native addon at `process.env.NWSAPI_NODE_ADDON`
 */
export function getNativeSoaFilter(): NativeSoaV2Filter | null {
  if (explicitFilter !== undefined) {
    return explicitFilter
  }
  const sym = getGlobalFilterSym()
  if (sym !== null && typeof globalThis === 'object' && globalThis !== null) {
    const g = globalThis as unknown as Record<symbol, unknown>
    const hooked = g[sym]
    if (typeof hooked === 'function') {
      return hooked as NativeSoaV2Filter
    }
  }
  if (autoDetectedFilter === undefined) {
    autoDetectedFilter = tryLoadNodeAddonFilter()
  }
  return autoDetectedFilter
}

function getZeroCopyU32Views(snap: SoaSnapshot, len: number): CachedU32Views {
  const tagBuf = snap.tagId.buffer
  const tagOff = snap.tagId.byteOffset
  const classBuf = snap.classBits.buffer
  const classOff = snap.classBits.byteOffset
  const classHiBuf = snap.classBitsHi.buffer
  const classHiOff = snap.classBitsHi.byteOffset
  const cache = getViewCache()
  const cached = cache ? cache.get(snap) : undefined
  if (
    cached &&
    cached.tagBuf === tagBuf &&
    cached.tagOff === tagOff &&
    cached.classBuf === classBuf &&
    cached.classOff === classOff &&
    cached.classHiBuf === classHiBuf &&
    cached.classHiOff === classHiOff &&
    cached.len >= len
  ) {
    return cached
  }
  const cap = snap.tagId.length
  const views: CachedU32Views = {
    tagBuf,
    tagOff,
    classBuf,
    classOff,
    classHiBuf,
    classHiOff,
    len: cap,
    tagId: new Uint32Array(tagBuf, tagOff, cap),
    classBits: new Uint32Array(classBuf, classOff, snap.classBits.length),
    classBitsHi: new Uint32Array(
      classHiBuf,
      classHiOff,
      snap.classBitsHi.length,
    ),
  }
  if (cache) {
    cache.set(snap, views)
  }
  return views
}

function isArmPureNativeSimple(
  arm: Arm<ResolvedStep>,
  step: ResolvedStep,
): boolean {
  return (
    arm.steps.length === 1 &&
    isSimpleStep(step) &&
    step.negMask === 0 &&
    step.negMaskHi === 0 &&
    step.formMask === 0
  )
}

function collectNativeSimpleMatches(
  nodes: Element[],
  out: Uint32Array,
  count: number,
  firstOnly: boolean,
): Element[] | Element | null {
  if (firstOnly) {
    return count > 0 ? nodes[out[0]!]! : null
  }
  const matched: Element[] = []
  for (let i = 0; i < count; i++) {
    matched[i] = nodes[out[i]!]!
  }
  return matched
}

function collectNativeVerifiedMatches(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  out: Uint32Array,
  count: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const { nodes } = ctx.snap
  if (firstOnly) {
    for (let i = 0; i < count; i++) {
      const d = out[i]!
      if (matchesArm(ctx, d, arm)) {
        return nodes[d]!
      }
    }
    return null
  }
  const matched: Element[] = []
  for (let i = 0; i < count; i++) {
    const d = out[i]!
    if (matchesArm(ctx, d, arm)) {
      matched[matched.length] = nodes[d]!
    }
  }
  return matched
}

function scanNativeFirstChunked(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  filter: NativeSoaV2Filter,
  views: CachedU32Views,
  bloomLo: Uint32Array,
  bloomHi: Uint32Array,
  start: number,
  end: number,
  wantTag: number,
  wantClassLo: number,
  wantClassHi: number,
  wantBloomLo: number,
  wantBloomHi: number,
  simple: boolean,
): Element | null {
  const out = getScratchOut(NATIVE_FIRST_CHUNK)
  for (let lo = start; lo < end; lo += NATIVE_FIRST_CHUNK) {
    const hi = lo + NATIVE_FIRST_CHUNK < end ? lo + NATIVE_FIRST_CHUNK : end
    const count = filter(
      views.tagId,
      views.classBits,
      views.classBitsHi,
      bloomLo,
      bloomHi,
      lo,
      hi,
      wantTag,
      wantClassLo,
      wantClassHi,
      wantBloomLo,
      wantBloomHi,
      out,
    )
    if (count > 0) {
      const hit = simple
        ? collectNativeSimpleMatches(ctx.snap.nodes, out, count, true)
        : collectNativeVerifiedMatches(ctx, arm, out, count, true)
      if (hit !== null) {
        return hit as Element
      }
    }
  }
  return null
}

/**
 * Attempts a zero-copy native SIMD scan over dense range `[start, end)` using
 * `filter_shared_soa_v2` directly over `SoaSnapshot`'s `ArrayBuffer` backing.
 *
 * Returns `undefined` when the native backend is unavailable or ineligible so
 * callers fall back transparently to the JS dense scan.
 */
export function tryNativeSoaScanRange(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const scanLen = end - start
  const { snap } = ctx
  if (!snap.isDenseOrdered || scanLen < NATIVE_SOA_SCAN_MIN_LEN) {
    return undefined
  }
  const filter = getNativeSoaFilter()
  if (filter === null) {
    return undefined
  }
  const subject = arm.steps[arm.steps.length - 1]!
  const wantTag = subject.tagId >>> 0
  const wantClassLo = subject.posMask >>> 0
  const wantClassHi = subject.posMaskHi >>> 0
  const wantBloomLo = (arm.ancestorBloomLo || 0) >>> 0
  const wantBloomHi = (arm.ancestorBloomHi || 0) >>> 0
  if ((wantTag | wantClassLo | wantClassHi | wantBloomLo | wantBloomHi) === 0) {
    return undefined
  }
  if ((wantBloomLo | wantBloomHi) !== 0 && !snap.ancestorBloomReady) {
    ensureAncestorBlooms(snap)
  }
  const views = getZeroCopyU32Views(snap, end)
  const bloomLo =
    snap.ancestorBloomLo.length >= end ? snap.ancestorBloomLo : views.tagId
  const bloomHi =
    snap.ancestorBloomHi.length >= end ? snap.ancestorBloomHi : views.tagId
  const simple = isArmPureNativeSimple(arm, subject)
  if (firstOnly && scanLen > NATIVE_FIRST_CHUNK) {
    return scanNativeFirstChunked(
      ctx,
      arm,
      filter,
      views,
      bloomLo,
      bloomHi,
      start,
      end,
      wantTag,
      wantClassLo,
      wantClassHi,
      wantBloomLo,
      wantBloomHi,
      simple,
    )
  }
  const out = getScratchOut(scanLen)
  const count = filter(
    views.tagId,
    views.classBits,
    views.classBitsHi,
    bloomLo,
    bloomHi,
    start,
    end,
    wantTag,
    wantClassLo,
    wantClassHi,
    wantBloomLo,
    wantBloomHi,
    out,
  )
  return simple
    ? collectNativeSimpleMatches(snap.nodes, out, count, firstOnly)
    : collectNativeVerifiedMatches(ctx, arm, out, count, firstOnly)
}
