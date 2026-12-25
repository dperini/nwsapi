import { JSDOM } from 'jsdom'
import { afterEach, expect, test } from 'vitest'
import { requireNativeAddon } from '../common/native-env.mts'
import { buildSoaSnapshot } from '../../../src/core/cache/soa/build.mts'
import {
  getNativeSoaFilter,
  registerNativeSoaFilter,
  resetNativeSoaFilterCache,
} from '../../../src/core/select/soa/native-scan.mts'
import { scanDenseRange } from '../../../src/core/select/soa/scan.mts'
import type { SoaExecCtx } from '../../../src/core/select/soa/match.mts'
import type {
  Arm,
  ResolvedStep,
} from '../../../src/core/select/soa/plan/plan.mts'
import type { EngineState } from '../../../src/core/state/types.mts'

const addonPath = requireNativeAddon()

afterEach(() => {
  resetNativeSoaFilterCache()
})

function emptyStep(overrides: Partial<ResolvedStep> = {}): ResolvedStep {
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

test.skipIf(!addonPath)(
  'scanDenseRange auto-detects real Rust filterSharedSoaV2 addon and matches JS dense scan',
  () => {
    resetNativeSoaFilterCache()
    const detected = getNativeSoaFilter()
    expect(typeof detected).toBe('function')

    const items: string[] = []
    for (let i = 0; i < 640; i++) {
      items.push(
        i % 4 === 0
          ? `<div class="row hot">R${i}</div>`
          : `<div class="row">R${i}</div>`,
      )
    }
    const dom = new JSDOM(
      `<!doctype html><html><body><section>${items.join('')}</section></body></html>`,
    )
    const snap = buildSoaSnapshot(dom.window.document, Map, WeakMap)!
    const divTag = snap.tagIds.get('div')!
    const hotMask = 1 << snap.classIds.get('hot')!
    const arm: Arm<ResolvedStep> = {
      steps: [emptyStep({ tagId: divTag, posMask: hotMask })],
      combs: [],
    }
    const ctx: SoaExecCtx = {
      engine: {} as EngineState,
      snap,
      formFlags: null,
    }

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

    expect(nativeAll.length).toBe(160)
    expect(nativeAll).toEqual(jsAll)
    expect(nativeFirst).toBe(jsFirst)
  },
)
