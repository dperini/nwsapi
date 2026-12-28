interface CharSet {
  type: 'charset'
  chars: Set<number>
  sets: Array<{ set: string; negate: boolean }>
}

type Atom =
  | CharSet
  | { type: 'group'; alternatives: Element[][] }
  | { type: 'assert' }
  | { type: 'complex' }
type Element = Atom | { type: 'quant'; min: number; max: number; element: Atom }
type EscapeItem = { kind: string; cp?: number; set?: string; negate?: boolean }

const SET_ESCAPES: Record<string, { set: string; negate: boolean }> = {
  w: { set: 'word', negate: false },
  W: { set: 'word', negate: true },
  d: { set: 'digit', negate: false },
  D: { set: 'digit', negate: true },
  s: { set: 'space', negate: false },
  S: { set: 'space', negate: true },
}

const SIMPLE_ESCAPES: Record<string, number> = {
  n: 10,
  r: 13,
  t: 9,
  f: 12,
  v: 11,
  '0': 0,
}

function readEscape(
  pattern: string,
  pos: number,
): { item: EscapeItem; pos: number } {
  if (pos >= pattern.length) {
    return { item: { kind: 'char', cp: 92 }, pos }
  }
  const ch = pattern[pos++]!
  const setEntry = SET_ESCAPES[ch]
  if (setEntry) {
    return { item: { kind: 'set', ...setEntry }, pos }
  }
  if (ch === 'b' || ch === 'B') {
    return { item: { kind: 'assert' }, pos }
  }
  if (ch in SIMPLE_ESCAPES) {
    return { item: { kind: 'char', cp: SIMPLE_ESCAPES[ch]! }, pos }
  }
  if (ch === 'x' && /^[0-9a-fA-F]{2}/.test(pattern.slice(pos))) {
    return {
      item: {
        kind: 'char',
        cp: Number.parseInt(pattern.slice(pos, pos + 2), 16),
      },
      pos: pos + 2,
    }
  }
  if (ch === 'u' && /^[0-9a-fA-F]{4}/.test(pattern.slice(pos))) {
    return {
      item: {
        kind: 'char',
        cp: Number.parseInt(pattern.slice(pos, pos + 4), 16),
      },
      pos: pos + 4,
    }
  }
  if (/[1-9]/.test(ch) || ch === 'k' || ch === 'p' || ch === 'P') {
    return { item: { kind: 'complex' }, pos }
  }
  return { item: { kind: 'char', cp: ch.codePointAt(0)! }, pos }
}

function isWordChar(cp: number): boolean {
  return (
    (cp >= 48 && cp <= 57) ||
    (cp >= 65 && cp <= 90) ||
    (cp >= 97 && cp <= 122) ||
    cp === 95
  )
}

function matchesSetEntry(
  s: { set: string; negate: boolean },
  cp: number,
): boolean {
  if (s.set === 'any') {
    return true
  }
  if (s.negate) {
    return false
  }
  if (s.set === 'word') {
    return isWordChar(cp)
  }
  if (s.set === 'digit') {
    return cp >= 48 && cp <= 57
  }
  return s.set === 'space' && (cp === 32 || cp === 9 || cp === 10 || cp === 13)
}

function matchesCp(cs: CharSet, cp: number): boolean {
  if (cs.chars.has(cp)) {
    return true
  }
  return cs.sets.some(s => matchesSetEntry(s, cp))
}

function readQuantifier(
  pattern: string,
  start: number,
): { min: number; max: number; pos: number } | null {
  if (start >= pattern.length) {
    return null
  }
  let pos = start
  const ch = pattern[pos]!
  let min = 1
  let max = 1
  if (ch === '*') {
    min = 0
    max = Number.POSITIVE_INFINITY
    pos += 1
  } else if (ch === '+') {
    min = 1
    max = Number.POSITIVE_INFINITY
    pos += 1
  } else if (ch === '?') {
    min = 0
    max = 1
    pos += 1
  } else if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos))
    if (!m) {
      return null
    }
    min = Number(m[1])
    max =
      m[2] === undefined
        ? min
        : m[2] === ''
          ? Number.POSITIVE_INFINITY
          : Number(m[2])
    pos += m[0].length
  } else {
    return null
  }
  if (pos < pattern.length && pattern[pos] === '?') {
    pos += 1
  }
  return { min, max, pos }
}

function readClassItem(
  pattern: string,
  pos: number,
): { item: EscapeItem; pos: number } {
  if (pattern[pos] === '\\') {
    return readEscape(pattern, pos + 1)
  }
  const cp = pattern.codePointAt(pos)!
  return { item: { kind: 'char', cp }, pos: pos + (cp > 0xff_ff ? 2 : 1) }
}

function addClassRange(
  chars: Set<number>,
  startCp: number | undefined,
  endCp: number | undefined,
): void {
  if (startCp === undefined || endCp === undefined) {
    return
  }
  const limit = Math.min(endCp, startCp + 128)
  for (let cp = startCp; cp <= limit; cp += 1) {
    chars.add(cp)
  }
}

function readCharClass(
  pattern: string,
  start: number,
): { atom: Atom; pos: number } {
  let pos = start
  const negate = pattern[pos] === '^'
  if (negate) {
    pos += 1
  }
  const chars = new Set<number>()
  const sets: Array<{ set: string; negate: boolean }> = []
  while (pos < pattern.length && pattern[pos] !== ']') {
    const first = readClassItem(pattern, pos)
    pos = first.pos
    if (
      first.item.kind === 'char' &&
      pattern[pos] === '-' &&
      pos + 1 < pattern.length &&
      pattern[pos + 1] !== ']'
    ) {
      const end = readClassItem(pattern, pos + 1)
      pos = end.pos
      if (end.item.kind === 'char') {
        addClassRange(chars, first.item.cp, end.item.cp)
        continue
      }
    }
    if (first.item.cp !== undefined) {
      chars.add(first.item.cp)
    } else if (first.item.set) {
      sets.push({ set: first.item.set, negate: Boolean(first.item.negate) })
    }
  }
  if (pos < pattern.length && pattern[pos] === ']') {
    pos += 1
  }
  return {
    atom: negate ? { type: 'complex' } : { type: 'charset', chars, sets },
    pos,
  }
}

function skipGroupPrefix(
  pattern: string,
  pos: number,
): { pos: number; assertion: boolean } {
  if (pattern[pos] !== '?') {
    return { pos, assertion: false }
  }
  if (pattern[pos + 1] === ':') {
    return { pos: pos + 2, assertion: false }
  }
  if (pattern[pos + 1] === '=' || pattern[pos + 1] === '!') {
    return { pos: pos + 2, assertion: true }
  }
  if (
    pattern[pos + 1] === '<' &&
    (pattern[pos + 2] === '=' || pattern[pos + 2] === '!')
  ) {
    return { pos: pos + 3, assertion: true }
  }
  if (pattern[pos + 1] === '<') {
    const end = pattern.indexOf('>', pos + 2)
    return { pos: end > 0 ? end + 1 : pos, assertion: false }
  }
  return { pos, assertion: false }
}

function altRequiredSets(alt: Element[]): CharSet[] | null {
  const req: CharSet[] = []
  for (const el of alt) {
    if (el.type === 'quant') {
      if (el.min === 0) {
        continue
      }
      if (el.element.type !== 'charset') {
        return null
      }
      for (let k = 0; k < Math.min(el.min, 3); k += 1) {
        req.push(el.element)
      }
    } else if (el.type === 'charset') {
      req.push(el)
    } else {
      return null
    }
  }
  return req
}

function hasOverlappingAlt(
  parsed: Array<CharSet[] | null>,
  i: number,
): boolean {
  const a = parsed[i]
  if (!a || a.length !== 1) {
    return false
  }
  const sampleCps = new Set([...a[0]!.chars, 45, 97, 48, 95, 32])
  for (let j = 0; j < parsed.length; j += 1) {
    if (i === j) {
      continue
    }
    const b = parsed[j]
    if (!b || b.length === 0 || (b.length === 1 && j < i)) {
      continue
    }
    const overlap = b.every(posSet =>
      [...sampleCps, ...posSet.chars].some(
        cp => matchesCp(a[0]!, cp) && matchesCp(posSet, cp),
      ),
    )
    if (overlap) {
      return true
    }
  }
  return false
}

function collectGroupIssues(g: {
  raw: string
  alternatives: Element[][]
}): string | null {
  if (g.alternatives.length === 1) {
    const alt = g.alternatives[0]!
    if (
      alt.length === 1 &&
      alt[0]!.type === 'quant' &&
      alt[0]!.max === Number.POSITIVE_INFINITY
    ) {
      return `nested-quantifier:${g.raw}`
    }
    return null
  }
  const parsed = g.alternatives.map(altRequiredSets)
  for (let i = 0; i < parsed.length; i += 1) {
    if (hasOverlappingAlt(parsed, i)) {
      return `ambiguous-quantified-alt:${g.raw.slice(0, 48)}`
    }
  }
  return null
}

export function analyzeRegexPattern(pattern: string, flags = ''): string[] {
  let pos = 0
  const quantGroups: Array<{ raw: string; alternatives: Element[][] }> = []
  const dotAll = flags.includes('s')

  const parseEscapeAtom = (): Atom => {
    const res = readEscape(pattern, pos + 1)
    pos = res.pos
    if (res.item.kind === 'char' && res.item.cp !== undefined) {
      return { type: 'charset', chars: new Set([res.item.cp]), sets: [] }
    }
    if (res.item.kind === 'set' && res.item.set) {
      return {
        type: 'charset',
        chars: new Set(),
        sets: [{ set: res.item.set, negate: Boolean(res.item.negate) }],
      }
    }
    return res.item.kind === 'assert' ? { type: 'assert' } : { type: 'complex' }
  }

  const parseAtom = (): Atom => {
    const ch = pattern[pos]!
    if (ch === '(') {
      const prefix = skipGroupPrefix(pattern, pos + 1)
      pos = prefix.pos
      const sub = parseDisj(true)
      if (pattern[pos] === ')') {
        pos += 1
      }
      return prefix.assertion
        ? { type: 'assert' }
        : { type: 'group', alternatives: sub }
    }
    if (ch === '[') {
      const res = readCharClass(pattern, pos + 1)
      pos = res.pos
      return res.atom
    }
    if (ch === '\\') {
      return parseEscapeAtom()
    }
    if (ch === '^' || ch === '$') {
      pos += 1
      return { type: 'assert' }
    }
    if (ch === '.') {
      pos += 1
      return dotAll
        ? {
            type: 'charset',
            chars: new Set(),
            sets: [{ set: 'any', negate: false }],
          }
        : {
            type: 'charset',
            chars: new Set([32, 97, 48, 45, 95]),
            sets: [{ set: 'any', negate: false }],
          }
    }
    const cp = pattern.codePointAt(pos)!
    pos += cp > 0xff_ff ? 2 : 1
    return { type: 'charset', chars: new Set([cp]), sets: [] }
  }

  const parseDisj = (stopAtParen: boolean): Element[][] => {
    const alts: Element[][] = [[]]
    while (pos < pattern.length) {
      const ch = pattern[pos]!
      if (stopAtParen && ch === ')') {
        break
      }
      if (ch === '|') {
        pos += 1
        alts.push([])
        continue
      }
      const start = pos
      const atom = parseAtom()
      const q = readQuantifier(pattern, pos)
      if (q) {
        pos = q.pos
        if (q.max > 1 && atom.type === 'group') {
          quantGroups.push({
            raw: pattern.slice(start, pos),
            alternatives: atom.alternatives,
          })
        }
        alts[alts.length - 1]!.push({
          type: 'quant',
          min: q.min,
          max: q.max,
          element: atom,
        })
      } else if (atom.type !== 'assert') {
        alts[alts.length - 1]!.push(atom)
      }
    }
    return alts
  }

  try {
    parseDisj(false)
  } catch {
    return []
  }
  return quantGroups
    .map(collectGroupIssues)
    .filter((x): x is string => x !== null)
}
