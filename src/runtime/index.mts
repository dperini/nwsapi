export type AotMatcher = (el: Element) => boolean

export interface AotSelectorSet {
  match(el: Element): number[]
  matchAll(root: ParentNode): Element[][]
}

const DISABLED_TAGS =
  /^(?:button|fieldset|input|optgroup|option|select|textarea)$/i
const EDITABLE_TAGS = /^(?:input|textarea)$/i
const REQ_TAGS = /^(?:input|select|textarea)$/i

export function isHtml(node: Node): boolean {
  const doc = (node.nodeType === 9 ? node : node.ownerDocument) as
    | (Document & { xmlVersion?: string | null })
    | null
  return !doc || doc.contentType === 'text/html' || !doc.xmlVersion
}

export function tag(el: Element, name: string, html: boolean): boolean {
  const local = el.localName
  return html
    ? local === name || local.toLowerCase() === name.toLowerCase()
    : local === name
}

export function hasId(el: Element, id: string): boolean {
  return el.id === id
}

function isWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

function scanToken(hay: string, needle: string): boolean {
  const len = needle.length
  let idx = hay.indexOf(needle)
  while (idx !== -1) {
    if (
      (idx === 0 || isWs(hay.charCodeAt(idx - 1))) &&
      (idx + len === hay.length || isWs(hay.charCodeAt(idx + len)))
    ) {
      return true
    }
    idx = hay.indexOf(needle, idx + 1)
  }
  return false
}

export function hasClass(el: Element, cls: string, quirks?: boolean): boolean {
  if (!quirks && el.classList) {
    return el.classList.contains(cls)
  }
  const raw = el.className as string | SVGAnimatedString
  const str =
    typeof raw === 'string'
      ? raw
      : raw && typeof raw.baseVal === 'string'
        ? raw.baseVal
        : el.getAttribute('class') || ''
  if (!str) {
    return false
  }
  return scanToken(
    quirks ? str.toLowerCase() : str,
    quirks ? cls.toLowerCase() : cls,
  )
}

export function hasAttr(el: Element, name: string): boolean {
  return el.hasAttribute(name)
}

function attrVal(el: Element, name: string, ci?: boolean): string | null {
  const raw = el.getAttribute(name)
  return raw === null ? null : ci ? raw.toLowerCase() : raw
}

export function attrEq(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean {
  const hay = attrVal(el, name, ci)
  return hay !== null && hay === (ci ? val.toLowerCase() : val)
}

export function attrIncludes(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean {
  if (!val || /[\t\n\f\r ]/.test(val)) {
    return false
  }
  const hay = attrVal(el, name, ci)
  return hay !== null && scanToken(hay, ci ? val.toLowerCase() : val)
}

export function attrDash(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean {
  const hay = attrVal(el, name, ci)
  if (hay === null) {
    return false
  }
  const needle = ci ? val.toLowerCase() : val
  return (
    hay === needle ||
    (hay.length > needle.length &&
      hay.charCodeAt(needle.length) === 45 &&
      hay.startsWith(needle))
  )
}

export function attrPrefix(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean {
  const hay = val ? attrVal(el, name, ci) : null
  return hay !== null && hay.startsWith(ci ? val.toLowerCase() : val)
}

export function attrSuffix(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean {
  const hay = val ? attrVal(el, name, ci) : null
  return hay !== null && hay.endsWith(ci ? val.toLowerCase() : val)
}

export function attrSubstr(
  el: Element,
  name: string,
  val: string,
  ci?: boolean,
): boolean {
  const hay = val ? attrVal(el, name, ci) : null
  return hay !== null && hay.indexOf(ci ? val.toLowerCase() : val) !== -1
}

export function isEmpty(el: Element): boolean {
  let c = el.firstChild
  while (c) {
    if (
      c.nodeType === 1 ||
      (c.nodeType === 3 && (c.nodeValue || '').length > 0)
    ) {
      return false
    }
    c = c.nextSibling
  }
  return true
}

export function isRoot(el: Element): boolean {
  return Boolean(el.ownerDocument && el.ownerDocument.documentElement === el)
}

export function isFirstChild(el: Element): boolean {
  return el.parentNode !== null && el.previousElementSibling === null
}

export function isLastChild(el: Element): boolean {
  return el.parentNode !== null && el.nextElementSibling === null
}

export function isOnlyChild(el: Element): boolean {
  return (
    el.parentNode !== null &&
    el.previousElementSibling === null &&
    el.nextElementSibling === null
  )
}

function matchNth(pos: number, a: number, b: number): boolean {
  if (a === 0) {
    return pos === b
  }
  const diff = pos - b
  return diff % a === 0 && diff / a >= 0
}

function countNth(el: Element, ofType: boolean, fromEnd?: boolean): number {
  const name = el.localName
  let pos = 1
  let cur: Element | null = fromEnd
    ? el.nextElementSibling
    : el.previousElementSibling
  while (cur) {
    if (!ofType || cur.localName === name) {
      pos++
    }
    cur = fromEnd ? cur.nextElementSibling : cur.previousElementSibling
  }
  return pos
}

export function isNthChild(
  el: Element,
  a: number,
  b: number,
  fromEnd?: boolean,
): boolean {
  return el.parentNode !== null && matchNth(countNth(el, false, fromEnd), a, b)
}

export function isNthOfType(
  el: Element,
  a: number,
  b: number,
  fromEnd?: boolean,
): boolean {
  return el.parentNode !== null && matchNth(countNth(el, true, fromEnd), a, b)
}

export function isDisabled(el: Element): boolean {
  return DISABLED_TAGS.test(el.localName) && el.hasAttribute('disabled')
}

export function isEnabled(el: Element): boolean {
  return DISABLED_TAGS.test(el.localName) && !el.hasAttribute('disabled')
}

export function isChecked(el: Element): boolean {
  const input = el as HTMLInputElement & HTMLOptionElement
  return Boolean(input.checked || input.selected)
}

export function isLink(el: Element): boolean {
  const name = el.localName
  return (
    (name === 'a' || name === 'area' || name === 'link') &&
    el.hasAttribute('href')
  )
}

export function isRequired(el: Element): boolean {
  return REQ_TAGS.test(el.localName) && el.hasAttribute('required')
}

export function isOptional(el: Element): boolean {
  return REQ_TAGS.test(el.localName) && !el.hasAttribute('required')
}

export function isReadWrite(el: Element): boolean {
  if (EDITABLE_TAGS.test(el.localName)) {
    return !el.hasAttribute('readonly') && !el.hasAttribute('disabled')
  }
  return (el as HTMLElement).isContentEditable === true
}

export function isReadOnly(el: Element): boolean {
  return !isReadWrite(el)
}

export function parentMatches(el: Element, fn: AotMatcher): boolean {
  const p = el.parentElement
  return p !== null && fn(p)
}

export function ancestorMatches(el: Element, fn: AotMatcher): boolean {
  let p = el.parentElement
  while (p) {
    if (fn(p)) {
      return true
    }
    p = p.parentElement
  }
  return false
}

export function prevSibMatches(el: Element, fn: AotMatcher): boolean {
  const s = el.previousElementSibling
  return s !== null && fn(s)
}

export function precedingSibMatches(el: Element, fn: AotMatcher): boolean {
  let s = el.previousElementSibling
  while (s) {
    if (fn(s)) {
      return true
    }
    s = s.previousElementSibling
  }
  return false
}

export function match(el: Element | null | undefined, fn: AotMatcher): boolean {
  return Boolean(el && el.nodeType === 1 && fn(el))
}

export function closest(
  el: Element | null | undefined,
  fn: AotMatcher,
): Element | null {
  let cur: Element | null = el && el.nodeType === 1 ? el : null
  while (cur) {
    if (fn(cur)) {
      return cur
    }
    cur = cur.parentElement
  }
  return null
}

function seedCollection(
  root: ParentNode,
  seedKind?: 0 | 1 | 2 | 3,
  seedVal?: string,
): ArrayLike<Element> | null {
  if (!seedKind || !seedVal || seedKind === 1) {
    return null
  }
  if (
    seedKind === 2 &&
    typeof (root as Element).getElementsByClassName === 'function'
  ) {
    return (root as Element).getElementsByClassName(seedVal)
  }
  if (
    seedKind === 3 &&
    typeof (root as Element).getElementsByTagName === 'function'
  ) {
    return (root as Element).getElementsByTagName(seedVal)
  }
  return null
}

function walkSubtree(
  root: ParentNode,
  fn: AotMatcher,
  firstOnly: boolean,
  out: Element[] | null,
): Element | null {
  let cur: Element | null = root.firstElementChild
  while (cur) {
    if (fn(cur)) {
      if (firstOnly) {
        return cur
      }
      if (out !== null) {
        out[out.length] = cur
      }
    }
    const fc = cur.firstElementChild
    if (fc) {
      cur = fc
      continue
    }
    while (cur && cur !== (root as Node)) {
      const sib = cur.nextElementSibling
      if (sib) {
        cur = sib
        break
      }
      const p: Node | null = cur.parentNode
      cur =
        p && p !== (root as Node) && p.nodeType === 1 ? (p as Element) : null
    }
  }
  return null
}

function runQuery(
  root: ParentNode,
  fn: AotMatcher,
  firstOnly: boolean,
  out: Element[] | null,
  seedKind?: 0 | 1 | 2 | 3,
  seedVal?: string,
): Element | null {
  if (firstOnly && seedKind === 1 && seedVal && root.nodeType === 9) {
    const hit = (root as Document).getElementById(seedVal)
    if (!hit) {
      return null
    }
    if (fn(hit)) {
      return hit
    }
  }
  const col = seedCollection(root, seedKind, seedVal)
  if (col !== null) {
    for (let i = 0, len = col.length; i < len; i++) {
      const el = col[i]!
      if (fn(el)) {
        if (firstOnly) {
          return el
        }
        if (out !== null) {
          out[out.length] = el
        }
      }
    }
    return null
  }
  return walkSubtree(root, fn, firstOnly, out)
}

export function first(
  root: ParentNode,
  fn: AotMatcher,
  seedKind?: 0 | 1 | 2 | 3,
  seedVal?: string,
): Element | null {
  return runQuery(root, fn, true, null, seedKind, seedVal)
}

export function select(
  root: ParentNode,
  fn: AotMatcher,
  seedKind?: 0 | 1 | 2 | 3,
  seedVal?: string,
): Element[] {
  const out: Element[] = []
  runQuery(root, fn, false, out, seedKind, seedVal)
  return out
}

export function compileSet(matchers: readonly AotMatcher[]): AotSelectorSet {
  const count = matchers.length
  return {
    match(el: Element): number[] {
      const hits: number[] = []
      for (let i = 0; i < count; i++) {
        if (matchers[i]!(el)) {
          hits[hits.length] = i
        }
      }
      return hits
    },
    matchAll(root: ParentNode): Element[][] {
      const buckets: Element[][] = []
      for (let i = 0; i < count; i++) {
        buckets[i] = []
      }
      walkSubtree(
        root,
        el => {
          for (let i = 0; i < count; i++) {
            if (matchers[i]!(el)) {
              buckets[i]![buckets[i]!.length] = el
            }
          }
          return false
        },
        false,
        null,
      )
      return buckets
    },
  }
}
