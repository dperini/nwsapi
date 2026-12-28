import {
  ancestorBloomMayMatch,
  ensureAncestorBlooms,
} from '../cache/soa/bloom.mts'
import { readClassString } from '../cache/soa/buckets.mts'
import { asciiLower } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import type { CompiledRuleArm, CompiledRuleBuckets } from './compile.mts'
import { forEachClassToken } from './fast.mts'
import { nextStamp } from './resolve.mts'

function appendRuleArms(
  out: CompiledRuleArm[],
  list: CompiledRuleArm[] | undefined,
): void {
  if (!list) {
    return
  }
  for (let i = 0, len = list.length; i < len; i++) {
    out[out.length] = list[i]!
  }
}

export function collectCandidateArmsDom(
  el: Element,
  buckets: CompiledRuleBuckets,
  out: CompiledRuleArm[],
): void {
  out.length = 0
  if (buckets.byId.size > 0) {
    const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
    if (id) {
      appendRuleArms(out, buckets.byId.get(id))
    }
  }
  if (buckets.byClass.size > 0) {
    const rawClass = readClassString(el)
    if (rawClass) {
      forEachClassToken(rawClass, tok => {
        appendRuleArms(out, buckets.byClass.get(tok))
      })
    }
  }
  if (buckets.byTag.size > 0) {
    appendRuleArms(out, buckets.byTag.get(asciiLower(el.localName)))
  }
  appendRuleArms(out, buckets.universal)
}

export function evalArmDom(
  engine: EngineState,
  arm: CompiledRuleArm,
  el: Element,
  snap: SoaSnapshot | undefined,
  denseIdx: number,
): -1 | 0 | 1 {
  if (
    snap !== undefined &&
    denseIdx >= 0 &&
    (arm.ancestorBloomLo !== 0 || arm.ancestorBloomHi !== 0)
  ) {
    ensureAncestorBlooms(snap)
    if (
      !ancestorBloomMayMatch(
        snap.ancestorBloomLo,
        snap.ancestorBloomHi,
        denseIdx,
        arm.ancestorBloomLo,
        arm.ancestorBloomHi,
      )
    ) {
      return -1
    }
  }
  return engine.matchPublic(arm.branch, el) ? 1 : 0
}

export function matchAllDomFallback(
  engine: EngineState,
  scope: EngineContext,
  buckets: CompiledRuleBuckets,
  scratchArms: CompiledRuleArm[],
  seenStamp: Uint32Array,
  stampRef: { value: number },
  matches: Element[][],
): number {
  const nodes = Array.from(engine.byTag('*', scope))
  const total = nodes.length
  for (let d = 0; d < total; d++) {
    const el = nodes[d]!
    collectCandidateArmsDom(el, buckets, scratchArms)
    if (scratchArms.length === 0) {
      continue
    }
    const stamp = nextStamp(seenStamp, stampRef.value)
    stampRef.value = stamp
    for (let i = 0, len = scratchArms.length; i < len; i++) {
      const arm = scratchArms[i]!
      if (seenStamp[arm.index] === stamp) {
        continue
      }
      if (evalArmDom(engine, arm, el, undefined, -1) === 1) {
        seenStamp[arm.index] = stamp
        const bucket = matches[arm.index]!
        bucket[bucket.length] = el
      }
    }
  }
  return total
}
