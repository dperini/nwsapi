import type { AttrIndex } from './attr/attr.mts'

export type SoaRoot = Document | ShadowRoot

export interface SoaSnapshot {
  root: SoaRoot
  snapIdShift: number
  useNodeSlot: boolean
  nodes: Element[]
  capacity: number
  isShadowRoot: boolean
  firstRootChild: number
  rootChildCount: number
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
  _selfBloomLo: Uint32Array
  _selfBloomHi: Uint32Array
  _tagBloomLo: Uint32Array
  _tagBloomHi: Uint32Array
  _tagBloomLen: number
  _idBloomLo: Uint32Array
  _idBloomHi: Uint32Array
  _idBloomLen: number
  _classBloomLo: Uint32Array
  _classBloomHi: Uint32Array
  _classBloomLen: number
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
  overflowMembership: Map<number, Uint32Array> | null
  attrIndex: Map<string, AttrIndex> | null
  formFlags: Uint8Array | null
  formEditableReady: boolean
  childIndex: Int32Array
  childCount: Int32Array
  rootNs: string | null
  hasForeignNs: boolean
  typeIndex: Int32Array | null
  typeCount: Int32Array | null
  typeGen: number
  nodeToDense: WeakMap<Element, number> | null
  _spliceCount: number
  _splicePos: Int32Array
  _spliceDelta: Int32Array
  _spliceNew: Map<Element, number> | null
  tagBuckets: Array<Int32Array | undefined> | null
  classBuckets: Array<Int32Array | undefined>
  idBuckets: Array<Int32Array | undefined> | null
  tagBitsets: Array<Uint32Array | undefined> | null
  classBitsets: Array<Uint32Array | undefined>
  MapCtor: MapConstructor
  WeakMapCtor: WeakMapConstructor
  resolvedPlans: Map<string, unknown> | null
  elemPlans: Map<string, unknown> | null
  _planIndex: unknown
  bitsetPlanCount: number
  matchedDenseBytes: number
  lastPlanSel: string | null
  lastPlanVal: unknown
  prevPlanSel: string | null
  prevPlanVal: unknown
  lastElemPlanSel: string | null
  lastElemPlanVal: unknown
  prevElemPlanSel: string | null
  prevElemPlanVal: unknown
  lastIdsDupes: boolean
  ancestorBloomLo: Uint32Array
  ancestorBloomHi: Uint32Array
  ancestorBloomReady: boolean
  generation: number
  structureGen: number
  classGen: number
  classGens: Uint32Array | null
  classOverflowGen: number
  idGen: number
  attrGens: Map<string, number>
  incrementalPatches: number
  /**
   * Stable-Slot + Float64 Euler-tour state (`isDenseOrdered === true` until
   * the first mid-tree splice; 0 ns overhead while dense).
   */
  isDenseOrdered: boolean
  liveCount: number
  slotAlive: Uint8Array | null
  enterKey: Float64Array | null
  exitKey: Float64Array | null
  freeSlots: number[]
  outOfOrderSlots: number[]
  hasOutOfOrder: boolean
  _tagNames: string[] | null
  _tagNamesLen: number
  _classNames: string[] | null
  _classNamesLen: number
  _idNames: string[] | null
  _idNamesLen: number
  _distillCache: unknown
}

export interface SoaMutationSummary {
  classDiffLo: number
  classDiffHi: number
  classOverflowChanged: boolean
  hasNonClassAttr: boolean
  hasChildList: boolean
  attrNames?: Set<string> | null
  empty?: boolean
}

export interface HookDrainSummary {
  fromVer: number
  toVer: number
  summary: SoaMutationSummary | null
  consumed: number
}

export interface SoaWatcherEntry {
  onMutations: (
    records: MutationRecord[],
    summary: SoaMutationSummary | null,
  ) => void
}

export type SoaState =
  | { kind: 'warming'; queries: number; observer: MutationObserver }
  | { kind: 'ready'; snapshot: SoaSnapshot; observer: MutationObserver }

export interface SoaStateCell {
  current: SoaState
  frozenBatchDepth: number
  lastHookVersion: number
  domHooksEpoch: number
  domHooksActive: boolean
  observerConnected: boolean
  watchers?: SoaWatcherEntry[]
  hookWatchers?: number
  lastHookSummary?: HookDrainSummary | null
  onExternalFlush?: (records: MutationRecord[]) => void
}
