import {
  getClassBucket,
  getIdBucket,
  getTagBucket,
  readClassString,
} from '../cache/soa/buckets.mts'
import { asciiLower, getOrBuildSoaSnapshot } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'

export interface MinimalSelectorOptions {
  /**
   * Avoid volatile-looking auto-generated IDs (e.g. UUIDs, `:r0:`, numeric
   * suffixes).
   */
  stable?: boolean
}

const VOLATILE_ID_RE =
  /^(?::r[\da-z]+:|react-|ember\d+|mui-\d+|radix-|headlessui-|[0-9a-f]{8}-[0-9a-f]{4}-)/i
const STABLE_ATTRS = [
  'data-testid',
  'data-test',
  'data-cy',
  'aria-label',
  'name',
  'role',
]

function escapeIdent(ident: string): string {
  let out = ''
  for (let i = 0, len = ident.length; i < len; i++) {
    const ch = ident.charAt(i)
    const c = ident.charCodeAt(i)
    if (
      (i === 0 && c >= 48 && c <= 57) ||
      !(
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 45 ||
        c === 95
      )
    ) {
      out += '\\' + ch
    } else {
      out += ch
    }
  }
  return out
}

function escapeAttrValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function splitClasses(raw: string): string[] {
  if (!raw) {
    return []
  }
  const tokens: string[] = []
  for (let i = 0, len = raw.length; i < len;) {
    while (i < len && raw.charCodeAt(i) <= 32) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && raw.charCodeAt(end) > 32) {
      end++
    }
    tokens[tokens.length] = raw.slice(i, end)
    i = end + 1
  }
  return tokens
}

function isUniqueMatch(
  engine: EngineState,
  selector: string,
  el: Element,
  scope: EngineContext,
): boolean {
  try {
    const hits = engine.select(selector, scope)
    return hits.length === 1 && hits[0] === el
  } catch {
    return false
  }
}

function sortClassesByRarity(
  classes: string[],
  snap: SoaSnapshot | undefined,
): string[] {
  if (!snap || classes.length <= 1) {
    return classes
  }
  const scored: Array<{ cls: string; count: number }> = []
  for (let i = 0, len = classes.length; i < len; i++) {
    const cls = classes[i]!
    const cid = snap.classIds.get(cls)
    const bucket = cid !== undefined ? getClassBucket(snap, cid) : undefined
    scored[scored.length] = {
      cls,
      count: bucket ? bucket.length : Number.MAX_SAFE_INTEGER,
    }
  }
  for (let i = 1, len = scored.length; i < len; i++) {
    const cur = scored[i]!
    let j = i - 1
    while (j >= 0 && scored[j]!.count > cur.count) {
      scored[j + 1] = scored[j]!
      j--
    }
    scored[j + 1] = cur
  }
  const out: string[] = []
  for (let i = 0, len = scored.length; i < len; i++) {
    out[i] = scored[i]!.cls
  }
  return out
}

function tryUniqueIdSelector(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  stable: boolean,
): string | null {
  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  if (!id || (stable && VOLATILE_ID_RE.test(id))) {
    return null
  }
  const idSel = '#' + escapeIdent(id)
  const idInt = snap?.idIds.get(id)
  const bucket =
    idInt !== undefined && snap ? getIdBucket(snap, idInt) : undefined
  if (
    (bucket && bucket.length === 1 && snap!.nodes[bucket[0]!] === el) ||
    isUniqueMatch(engine, idSel, el, scope)
  ) {
    return idSel
  }
  return null
}

function tryUniqueAttrSelector(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
): string | null {
  for (let i = 0, len = STABLE_ATTRS.length; i < len; i++) {
    const attr = STABLE_ATTRS[i]!
    const val = el.getAttribute(attr)
    if (!val) {
      continue
    }
    const escaped = escapeAttrValue(val)
    const attrSel = `${tag}[${attr}="${escaped}"]`
    if (isUniqueMatch(engine, attrSel, el, scope)) {
      return attrSel
    }
    const bareAttrSel = `[${attr}="${escaped}"]`
    if (isUniqueMatch(engine, bareAttrSel, el, scope)) {
      return bareAttrSel
    }
  }
  return null
}

function tryUniqueTagSelector(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
): string | null {
  if (snap) {
    const tid = snap.tagIds.get(tag)
    const tBucket = tid !== undefined ? getTagBucket(snap, tid) : undefined
    return tBucket && tBucket.length === 1 && snap.nodes[tBucket[0]!] === el
      ? tag
      : null
  }
  return isUniqueMatch(engine, tag, el, scope) ? tag : null
}

function tryUniqueClassSelector(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
): string | null {
  const classes = sortClassesByRarity(splitClasses(readClassString(el)), snap)
  for (let i = 0, len = classes.length; i < len; i++) {
    const cSel = '.' + escapeIdent(classes[i]!)
    if (isUniqueMatch(engine, cSel, el, scope)) {
      return cSel
    }
    const tcSel = tag + cSel
    if (isUniqueMatch(engine, tcSel, el, scope)) {
      return tcSel
    }
  }
  if (classes.length >= 2) {
    const pairSel =
      '.' + escapeIdent(classes[0]!) + '.' + escapeIdent(classes[1]!)
    if (isUniqueMatch(engine, pairSel, el, scope)) {
      return pairSel
    }
  }
  return null
}

function trySingleElementSelector(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  stable: boolean,
): string | null {
  const tag = asciiLower(el.localName)
  return (
    tryUniqueIdSelector(engine, el, scope, snap, stable) ??
    tryUniqueAttrSelector(engine, el, tag, scope) ??
    tryUniqueTagSelector(engine, el, tag, scope, snap) ??
    tryUniqueClassSelector(engine, el, tag, scope, snap)
  )
}

function nthOfTypeSegment(el: Element): string {
  const tag = asciiLower(el.localName)
  const parent = el.parentElement
  if (!parent) {
    return tag
  }
  let idx = 1
  let totalSame = 0
  let cur = parent.firstElementChild
  while (cur) {
    if (asciiLower(cur.localName) === tag) {
      totalSame++
      if (cur === el) {
        idx = totalSame
      }
    }
    cur = cur.nextElementSibling
  }
  return totalSame > 1 ? `${tag}:nth-of-type(${idx})` : tag
}

function stepSelectorSegment(
  engine: EngineState,
  el: Element,
  cur: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  segments: string[],
): string | null {
  const classes = sortClassesByRarity(splitClasses(readClassString(cur)), snap)
  const seg =
    classes.length > 0
      ? `${asciiLower(cur.localName)}.${escapeIdent(classes[0]!)}`
      : nthOfTypeSegment(cur)
  segments.unshift(seg)
  const candidate = segments.join(' > ')
  if (isUniqueMatch(engine, candidate, el, scope)) {
    return candidate
  }
  // If class-based segment wasn't unique among siblings, replace with nth-of-type
  segments[0] = nthOfTypeSegment(cur)
  const nthCand = segments.join(' > ')
  return isUniqueMatch(engine, nthCand, el, scope) ? nthCand : null
}

/**
 * Synthesizes the shortest, stable, guaranteed-unique CSS4 selector for `el`
 * within `context` (defaulting to `engine.doc`), leveraging SoA posting-list
 * cardinalities for microsecond uniqueness checks.
 */
export function minimalSelector(
  engine: EngineState,
  el: Element,
  context?: EngineContext | null,
  options?: MinimalSelectorOptions,
): string {
  const scope: EngineContext = context || engine.doc
  const stable = options?.stable ?? true
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined

  const direct = trySingleElementSelector(engine, el, scope, snap, stable)
  if (direct !== null) {
    return direct
  }

  // Walk upward building shortest scoped child chain until unique
  const segments: string[] = []
  let cur: Element | null = el
  while (cur && cur !== scope) {
    if (cur !== el) {
      const anchor = trySingleElementSelector(engine, cur, scope, snap, stable)
      if (anchor !== null) {
        segments.unshift(anchor)
        const candidate = segments.join(' > ')
        if (isUniqueMatch(engine, candidate, el, scope)) {
          return candidate
        }
        break
      }
    }
    const matched = stepSelectorSegment(engine, el, cur, scope, snap, segments)
    if (matched !== null) {
      return matched
    }
    cur = cur.parentElement
  }
  return segments.join(' > ') || asciiLower(el.localName)
}
