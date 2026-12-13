import { asciiLower } from '../cache/soa/snapshot.mts'

export interface RuleSetDeps {
  usesClass: boolean
  usesAllClasses: boolean
  usedClasses: string[]
  usesId: boolean
  usesFormPseudo: boolean
  usesDynamicPseudo: boolean
  usesAllAttrs: boolean
  usesAncestorBloom: boolean
  usedAttrs: string[]
}

const ATTR_NAME_RE = /\[\s*([A-Za-z_:-][\w:-]*)/g
const PSEUDO_NAME_RE = /:([A-Za-z-]+)/g
const FORM_STATE_PSEUDOS = new Set([
  'disabled',
  'enabled',
  'required',
  'optional',
  'read-write',
  'read-only',
  'open',
  'closed',
  'lang',
  'dir',
  'link',
  'any-link',
  'visited',
])

/**
 * Pseudo-classes whose match state can change via DOM properties or user
 * interaction without emitting a `MutationObserver` record, so `matchAll()`
 * must not serve a cached result across calls.
 */
const DYNAMIC_STATE_PSEUDOS = new Set([
  'checked',
  'indeterminate',
  'focus',
  'focus-within',
  'focus-visible',
  'hover',
  'active',
  'valid',
  'invalid',
  'in-range',
  'out-of-range',
  'placeholder-shown',
  'default',
  'user-valid',
  'user-invalid',
  'autofill',
  'target',
  'fullscreen',
  'modal',
  'popover-open',
  'playing',
  'paused',
  'seeking',
  'buffering',
  'stalled',
  'muted',
  'volume-locked',
  'state',
  'defined',
])

const FORM_DEP_ATTRS = [
  'disabled',
  'readonly',
  'required',
  'type',
  'contenteditable',
  'checked',
  'selected',
  'open',
  'hidden',
  'value',
  'href',
  'lang',
  'dir',
  'min',
  'max',
  'step',
  'pattern',
  'placeholder',
]

function isClassIdentChar(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 95
  )
}

function readClassTokenEnd(sel: string, start: number, len: number): number {
  let j = start
  if (j >= len || !isClassIdentChar(sel.charCodeAt(j))) {
    return -1
  }
  while (j < len && isClassIdentChar(sel.charCodeAt(j))) {
    j++
  }
  if (j < len && (sel.charCodeAt(j) === 92 || sel.charCodeAt(j) >= 128)) {
    return -1
  }
  return j
}

function scanSelectorClasses(sel: string, classSet: Set<string>): boolean {
  let depthBracket = 0
  let quote = 0
  for (let i = 0, len = sel.length; i < len; i++) {
    const c = sel.charCodeAt(i)
    if (quote !== 0) {
      if (c === 92) {
        i++
      } else if (c === quote) {
        quote = 0
      }
      continue
    }
    if (c === 34 || c === 39) {
      quote = c
    } else if (c === 91) {
      depthBracket++
    } else if (c === 93 && depthBracket > 0) {
      depthBracket--
    } else if (depthBracket === 0 && c === 46) {
      const end = readClassTokenEnd(sel, i + 1, len)
      if (end < 0) {
        return true
      }
      classSet.add(sel.slice(i + 1, end))
      i = end - 1
    }
  }
  return false
}

function scanSelectorDeps(
  sel: string,
  attrSet: Set<string>,
  classSet: Set<string>,
  flags: {
    usesClass: boolean
    usesAllClasses: boolean
    usesId: boolean
    usesFormPseudo: boolean
    usesDynamicPseudo: boolean
    usesAllAttrs: boolean
  },
): void {
  if (sel.includes('.')) {
    flags.usesClass = true
    if (!flags.usesAllClasses && scanSelectorClasses(sel, classSet)) {
      flags.usesAllClasses = true
    }
  }
  if (sel.includes('#')) {
    flags.usesId = true
  }
  if (sel.includes('[')) {
    if (sel.includes('\\')) {
      flags.usesAllAttrs = true
    }
    ATTR_NAME_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = ATTR_NAME_RE.exec(sel)) !== null) {
      const lower = asciiLower(m[1]!)
      attrSet.add(lower)
      if (lower === 'class') {
        flags.usesClass = true
        flags.usesAllClasses = true
      } else if (lower === 'id') {
        flags.usesId = true
      }
    }
  }
  if (sel.includes(':')) {
    PSEUDO_NAME_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = PSEUDO_NAME_RE.exec(sel)) !== null) {
      const p = asciiLower(m[1]!)
      if (DYNAMIC_STATE_PSEUDOS.has(p)) {
        flags.usesDynamicPseudo = true
      } else if (FORM_STATE_PSEUDOS.has(p)) {
        flags.usesFormPseudo = true
      }
    }
  }
}

export function extractRuleSetDeps(
  selectors: readonly string[],
  arms: ReadonlyArray<{ ancestorBloomLo: number; ancestorBloomHi: number }>,
): RuleSetDeps {
  const flags = {
    usesClass: false,
    usesAllClasses: false,
    usesId: false,
    usesFormPseudo: false,
    usesDynamicPseudo: false,
    usesAllAttrs: false,
  }
  let usesAncestorBloom = false
  const attrSet = new Set<string>()
  const classSet = new Set<string>()

  for (let i = 0, len = arms.length; i < len; i++) {
    const arm = arms[i]!
    if (arm.ancestorBloomLo !== 0 || arm.ancestorBloomHi !== 0) {
      usesAncestorBloom = true
      break
    }
  }

  for (let i = 0, len = selectors.length; i < len; i++) {
    scanSelectorDeps(selectors[i]!, attrSet, classSet, flags)
  }

  if (flags.usesFormPseudo) {
    for (let i = 0, len = FORM_DEP_ATTRS.length; i < len; i++) {
      attrSet.add(FORM_DEP_ATTRS[i]!)
    }
  }

  return {
    usesClass: flags.usesClass,
    usesAllClasses: flags.usesAllClasses,
    usedClasses: Array.from(classSet),
    usesId: flags.usesId,
    usesFormPseudo: flags.usesFormPseudo,
    usesDynamicPseudo: flags.usesDynamicPseudo,
    usesAllAttrs: flags.usesAllAttrs,
    usesAncestorBloom,
    usedAttrs: Array.from(attrSet),
  }
}
