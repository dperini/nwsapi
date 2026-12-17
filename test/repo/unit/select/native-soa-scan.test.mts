import { JSDOM } from 'jsdom'
import { afterEach, expect, test } from 'vitest'
import { buildSoaSnapshot } from '../../../../src/core/cache/soa/build.mts'
import {
  NATIVE_SOA_SCAN_MIN_LEN,
  registerNativeSoaFilter,
  resetNativeSoaFilterCache,
  type NativeSoaV2Filter,
} from '../../../../src/core/select/soa/native-scan.mts'
import { scanDenseRange } from '../../../../src/core/select/soa/scan.mts'
import type { SoaExecCtx } from '../../../../src/core/select/soa/match.mts'
import type {
  Arm,
  ResolvedStep,
} from '../../../../src/core/select/soa/plan/plan.mts'
import type { EngineState } from '../../../../src/core/state/types.mts'

afterEach(() => {
  resetNativeSoaFilterCache()
})

function makeEmptyStep(overrides: Partial<ResolvedStep> = {}): ResolvedStep {
  return {
    tagId: 0,
    idId: 0,
    posMask: 0,
    negMask: 0,
    posMaskHi: 0,
    negMaskHi: 0,
    negTagIds: null,
    negIdIds: null,
    extraPosClasses: null,
    extraPosTables: null,
    extraNegTables: null,
    pos: null,
    attrPreds: null,
    negAttrNames: null,
    negAttrIdxs: null,
    negAttrPreds: null,
    hasChild: null,
    formMask: 0,
    negFormMask: 0,
    isRoot: false,
    isLink: false,
    linkATagId: 0,
    linkAreaTagId: 0,
    linkHrefIdx: null,
    ...overrides,
  }
}

function jsSimFilterV2(): {
  fn: NativeSoaV2Filter
  calls: Array<{
    start: number
    end: number
    wantTag: number
    wantClassLo: number
    wantClassHi: number
    tagBuf: ArrayBufferLike
  }>
} {
  const calls: Array<{
    start: number
    end: number
    wantTag: number
    wantClassLo: number
    wantClassHi: number
    tagBuf: ArrayBufferLike
  }> = []
  const fn: NativeSoaV2Filter = (
    tagId,
    classBits,
    classBitsHi,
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
  ) => {
    calls.push({
      start,
      end,
      wantTag,
      wantClassLo,
      wantClassHi,
      tagBuf: tagId.buffer,
    })
    let n = 0
    for (let i = start; i < end; i++) {
      if (wantTag !== 0 && tagId[i] !== wantTag) {
        continue
      }
      if (
        wantClassLo !== 0 &&
        (classBits[i]! & wantClassLo) >>> 0 !== wantClassLo
      ) {
        continue
      }
      if (
        wantClassHi !== 0 &&
        (classBitsHi[i]! & wantClassHi) >>> 0 !== wantClassHi
      ) {
        continue
      }
      if (
        wantBloomLo !== 0 &&
        (bloomLo[i]! & wantBloomLo) >>> 0 !== wantBloomLo
      ) {
        continue
      }
      if (
        wantBloomHi !== 0 &&
        (bloomHi[i]! & wantBloomHi) >>> 0 !== wantBloomHi
      ) {
        continue
      }
      out[n++] = i
    }
    return n
  }
  return { fn, calls }
}

test('scanDenseRange auto-wires zero-copy filter_shared_soa_v2 when isDenseOrdered && scanLen >= 512', () => {
  const items: string[] = []
  for (let i = 0; i < 600; i++) {
    items.push(
      i % 5 === 0
        ? `<li class="item active">Item ${i}</li>`
        : `<li class="item">Item ${i}</li>`,
    )
  }
  const dom = new JSDOM(
    `<!doctype html><html><body><ul>${items.join('')}</ul></body></html>`,
  )
  const snap = buildSoaSnapshot(dom.window.document, Map, WeakMap)!
  expect(snap.nodes.length).toBeGreaterThanOrEqual(NATIVE_SOA_SCAN_MIN_LEN)

  const liTag = snap.tagIds.get('li')!
  const activeBit = snap.classIds.get('active')!
  const activeMask = 1 << activeBit
  const arm: Arm<ResolvedStep> = {
    steps: [makeEmptyStep({ tagId: liTag, posMask: activeMask })],
    combs: [],
  }
  const ctx: SoaExecCtx = {
    engine: {} as EngineState,
    snap,
    formFlags: null,
  }

  // Baseline JS scan (explicitly disabled native filter).
  registerNativeSoaFilter(null)
  const jsAll = scanDenseRange(
    ctx,
    [arm],
    0,
    snap.nodes.length,
    false,
  ) as Element[]
  const jsFirst = scanDenseRange(
    ctx,
    [arm],
    0,
    snap.nodes.length,
    true,
  ) as Element | null
  expect(jsAll.length).toBe(120)
  expect(jsFirst).toBe(jsAll[0])

  // Native zero-copy fast path.
  const sim = jsSimFilterV2()
  registerNativeSoaFilter(sim.fn)
  const nativeAll = scanDenseRange(
    ctx,
    [arm],
    0,
    snap.nodes.length,
    false,
  ) as Element[]
  const nativeFirst = scanDenseRange(
    ctx,
    [arm],
    0,
    snap.nodes.length,
    true,
  ) as Element | null
  expect(nativeAll).toEqual(jsAll)
  expect(nativeFirst).toBe(jsFirst)
  expect(sim.calls.length).toBe(2)
  // Zero-copy guarantee: Uint32Array shares the exact snapshot slab ArrayBuffer.
  expect(sim.calls[0]!.tagBuf).toBe(snap.tagId.buffer)

  // Below threshold (< 512): skips native fast path.
  const sub = scanDenseRange(ctx, [arm], 0, 100, false) as Element[]
  expect(sim.calls.length).toBe(2)
  expect(sub.length).toBeGreaterThan(0)
})
