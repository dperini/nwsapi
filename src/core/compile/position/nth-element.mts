import type { EngineState } from '../../state/types.mts'

function findParentIndex(
  parents: Array<ParentNode | null>,
  parent: ParentNode | null,
  parentMap: WeakMap<ParentNode, number> | null,
): number {
  if (parentMap && parent) {
    var cached = parentMap.get(parent)
    return cached !== undefined ? cached : -1
  }
  for (
    var j = 0, length = parents.length, k = length - 1;
    length > j;
    ++j, --k
  ) {
    if (parents[j] === parent) {
      return j
    }
    if (parents[k] === parent) {
      return k
    }
  }
  return -1
}

function findNodeIndex(
  list: Element[],
  element: Element | null,
  length: number,
  indexMap: WeakMap<Element, number> | null,
): number {
  if (indexMap && element) {
    var mapped = indexMap.get(element)
    if (mapped !== undefined) {
      return mapped
    }
  }
  for (var j = 0, k = length - 1; length > j; ++j, --k) {
    if (list[j] === element) {
      return j
    }
    if (list[k] === element) {
      return k
    }
  }
  return j
}

function populateSiblings(
  list: Element[],
  first: Element | null,
  element: Element,
  indexMap: WeakMap<Element, number> | null,
) {
  var length = 0,
    index = 0,
    current = first
  while (current) {
    list[length] = current
    if (current === element) {
      index = length
    }
    current = current.nextElementSibling
    ++length
  }
  if (indexMap && length > 8) {
    for (var k = 0; k < length; ++k) {
      indexMap.set(list[k]!, k)
    }
  }
  return { index, length }
}

export function createNthElement(engine: EngineState) {
  var hasWeakMap = !!engine.primordials.WeakMapCtor,
    parentMap: WeakMap<ParentNode, number> | null =
      !engine.Config.LEGACY && hasWeakMap
        ? engine.createWeakMap<ParentNode, number>() || null
        : null,
    indexMap: WeakMap<Element, number> | null =
      !engine.Config.LEGACY && hasWeakMap
        ? engine.createWeakMap<Element, number>() || null
        : null,
    idx = 0,
    len = 0,
    set = 0,
    parent: ParentNode | null | undefined = undefined,
    parents = Array<ParentNode | null>(),
    nodes = Array<Element[]>()
  return function (element: Element | null, dir: number): number {
    var loadSiblingSetDone = false
    var loadSiblingSetValue!: number

    // ensure caches are emptied after each run, invoking with dir = 2
    if (dir == 2) {
      idx = 0
      len = 0
      set = 0
      nodes.length = 0
      parents.length = 0
      parent = undefined
      var active = !engine.Config.LEGACY && hasWeakMap
      parentMap = active
        ? engine.createWeakMap<ParentNode, number>() || null
        : null
      indexMap = active ? engine.createWeakMap<Element, number>() || null : null
      return -1
    }
    var e: Element | null,
      i!: number,
      j!: number,
      l!: number,
      p = engine.Config.LEGACY ? engine.upOf(element!) : element!.parentNode
    {
      loadSiblingSet()
      if (loadSiblingSetDone) {
        return loadSiblingSetValue
      }
    }
    if (element !== nodes[i]![j] && element !== nodes[i]![(j = 0)]) {
      j = findNodeIndex(
        nodes[i]!,
        element,
        l,
        !engine.Config.LEGACY ? indexMap : null,
      )
    }
    idx = j + 1
    len = l
    return dir ? l - j : idx

    function loadSiblingSet() {
      if (parent === p) {
        i = set
        j = idx
        l = len
      } else {
        var useMaps = !engine.Config.LEGACY
        parent = p
        i = findParentIndex(parents, parent, useMaps ? parentMap : null)
        if (i < 0) {
          i = parents.length
          parents[i] = parent!
          if (useMaps && parentMap && parent) {
            parentMap.set(parent, i)
          }
          nodes[i] = Array<Element>()
          e = parent ? engine.firstOf(parent) || element : element
          if (engine.Config.LEGACY) {
            var siblings = engine.legacyHooks!.siblings(e, element!)
            nodes[i] = siblings.nodes
            j = siblings.index
            l = siblings.nodes.length
          } else {
            var populated = populateSiblings(
              nodes[i]!,
              e,
              element!,
              useMaps ? indexMap : null,
            )
            j = populated.index
            l = populated.length
          }
          set = i
          idx = 0
          len = l
          if (l < 2) {
            {
              loadSiblingSetValue = l
              loadSiblingSetDone = true
              return
            }
          }
        } else {
          j = 0
          l = nodes[i]!.length
          set = i
        }
      }
    }
  }
}
