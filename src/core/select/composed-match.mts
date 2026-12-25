import type { ComposedSoaSnapshot } from '../cache/soa/composed.mts'
import { asciiLower } from '../cache/soa/snapshot.mts'
import type { EngineState } from '../state/types.mts'

const SIMPLE_TAG_RE = /^[a-z][a-z0-9-]*$/i
const SIMPLE_ID_RE = /^#([A-Za-z_][\w-]*)$/
const SIMPLE_CLASS_RE = /^\.([A-Za-z_][\w-]*)$/

export type ComposedNodeMatcher = (idx: number) => boolean

export function compileComposedSegmentMatcher(
  engine: EngineState,
  snap: ComposedSoaSnapshot,
  seg: string,
): ComposedNodeMatcher {
  if (seg === '*') {
    return () => true
  }
  const idMatch = SIMPLE_ID_RE.exec(seg)
  if (idMatch) {
    const iid = snap.idIds.get(idMatch[1]!)
    if (iid === undefined) {
      return () => false
    }
    const { idId } = snap
    return idx => idId[idx] === iid
  }
  const clsMatch = SIMPLE_CLASS_RE.exec(seg)
  if (clsMatch) {
    const cid = snap.classIds.get(clsMatch[1]!)
    if (cid === undefined) {
      return () => false
    }
    if (cid < 30) {
      const bit = 1 << cid
      const { classBits } = snap
      return idx => (classBits[idx]! & bit) !== 0
    }
    if (cid < 60) {
      const bit = 1 << (cid - 30)
      const { classBitsHi } = snap
      return idx => (classBitsHi[idx]! & bit) !== 0
    }
  }
  if (SIMPLE_TAG_RE.test(seg)) {
    const tid = snap.tagIds.get(asciiLower(seg))
    if (tid === undefined) {
      return () => false
    }
    const { tagId } = snap
    return idx => tagId[idx] === tid
  }
  const { nodes } = snap
  return idx => engine.matchPublic(seg, nodes[idx]!)
}
