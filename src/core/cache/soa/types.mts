import type { AttrIndex } from './attr.mts'

export interface SoaSnapshot {
  nodes: Element[]
  capacity: number
  /**
   * Backing geometric buffers (views below are `.subarray(0, nodes.length)`).
   */
  _parentIdx: Int32Array
  _prevSiblingIdx: Int32Array
  _firstChildIdx: Int32Array
  _nextSiblingIdx: Int32Array
  _subtreeEnd: Int32Array
  _tagId: Int32Array
  _idId: Int32Array
  _classBits: Int32Array
  _classBitsHi: Int32Array
  _childIndex: Int32Array
  _childCount: Int32Array
  _bloomLo: Uint32Array
  _bloomHi: Uint32Array
  parentIdx: Int32Array
  prevSiblingIdx: Int32Array
  firstChildIdx: Int32Array
  nextSiblingIdx: Int32Array
  subtreeEnd: Int32Array
  tagId: Int32Array
  tagIds: Map<string, number>
  idId: Int32Array
  idIds: Map<string, number>
  classBits: Int32Array
  classBitsHi: Int32Array
  classIds: Map<string, number>
  classExact: boolean
  overflowClassNodes: Map<number, Int32Array> | null
  overflowMembership: Map<number, Uint8Array> | null
  attrIndex: Map<string, AttrIndex> | null
  formFlags: Uint8Array | null
  formEditableReady: boolean
  childIndex: Int32Array
  childCount: Int32Array
  nodeToDense: WeakMap<Element, number> | null
  tagBuckets: Array<Int32Array | undefined> | null
  classBuckets: Array<Int32Array | undefined>
  idBuckets: Array<Int32Array | undefined> | null
  MapCtor: MapConstructor
  WeakMapCtor: WeakMapConstructor
  resolvedPlans: Map<string, unknown> | null
  elemPlans: Map<string, unknown> | null
  matchedDenseBytes: number
  lastPlanSel: string | null
  lastPlanVal: unknown
  lastElemPlanSel: string | null
  lastElemPlanVal: unknown
  lastIdsDupes: boolean
  ancestorBloomLo: Uint32Array
  ancestorBloomHi: Uint32Array
  ancestorBloomReady: boolean
  generation: number
  structureGen: number
  classGen: number
  idGen: number
  attrGens: Map<string, number>
  incrementalPatches: number
}

export interface SoaWatcherEntry {
  onMutations: (records: MutationRecord[]) => void
}

export type SoaState =
  | { kind: 'warming'; queries: number; observer: MutationObserver }
  | { kind: 'ready'; snapshot: SoaSnapshot; observer: MutationObserver }

export interface SoaStateCell {
  current: SoaState
  frozenBatchDepth: number
  watchers?: Set<SoaWatcherEntry>
  onExternalFlush?: (records: MutationRecord[]) => void
}
