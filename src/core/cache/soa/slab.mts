const COMPOSED_COL_COUNT = 9

export interface ComposedSlab {
  cap: number
  parentIdx: Int32Array
  composedParentIdx: Int32Array
  shadowHostIdx: Int32Array
  shadowSubtreeEnd: Int32Array
  treeId: Int32Array
  tagId: Int32Array
  idId: Int32Array
  classBits: Int32Array
  classBitsHi: Int32Array
}

export function allocComposedSlab(cap: number): ComposedSlab {
  const buf = new ArrayBuffer(cap * 4 * COMPOSED_COL_COUNT)
  const s = cap * 4
  return {
    cap,
    parentIdx: new Int32Array(buf, 0, cap),
    composedParentIdx: new Int32Array(buf, s, cap),
    shadowHostIdx: new Int32Array(buf, s * 2, cap),
    shadowSubtreeEnd: new Int32Array(buf, s * 3, cap),
    treeId: new Int32Array(buf, s * 4, cap),
    tagId: new Int32Array(buf, s * 5, cap),
    idId: new Int32Array(buf, s * 6, cap),
    classBits: new Int32Array(buf, s * 7, cap),
    classBitsHi: new Int32Array(buf, s * 8, cap),
  }
}

export function growComposedSlab(
  prev: ComposedSlab,
  len: number,
  nextCap: number,
): ComposedSlab {
  const next = allocComposedSlab(nextCap)
  next.parentIdx.set(prev.parentIdx.subarray(0, len))
  next.composedParentIdx.set(prev.composedParentIdx.subarray(0, len))
  next.shadowHostIdx.set(prev.shadowHostIdx.subarray(0, len))
  next.shadowSubtreeEnd.set(prev.shadowSubtreeEnd.subarray(0, len))
  next.treeId.set(prev.treeId.subarray(0, len))
  next.tagId.set(prev.tagId.subarray(0, len))
  next.idId.set(prev.idId.subarray(0, len))
  next.classBits.set(prev.classBits.subarray(0, len))
  next.classBitsHi.set(prev.classBitsHi.subarray(0, len))
  return next
}
