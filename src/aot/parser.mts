import { UNICODE_MAX_CODEPOINT } from '../core/unicode/constants.generated.mts'

export interface ParsedAttr {
  name: string
  op: '' | '=' | '~=' | '|=' | '^=' | '$=' | '*='
  value: string
  flag: '' | 'i' | 's'
}

export interface ParsedCompound {
  tag: string | null
  universal: boolean
  ids: string[]
  classes: string[]
  attrs: ParsedAttr[]
  pseudos: Array<{ name: string; arg: string | null }>
}

export interface ParsedChain {
  compounds: ParsedCompound[]
  combinators: Array<' ' | '>' | '+' | '~'>
}

export class AotUnsupportedError extends Error {
  public constructor(message: string) {
    super(message)
    this.name = 'AotUnsupportedError'
  }
}

const RE_IDENT =
  /^-?(?:[a-zA-Z_\u00A0-\uFFFF]|\\[\da-fA-F]{1,6}[\t\n\f\r ]?|\\[^\r\n\f])(?:[a-zA-Z0-9_\u00A0-\uFFFF-]|\\[\da-fA-F]{1,6}[\t\n\f\r ]?|\\[^\r\n\f])*/
const RE_NTH =
  /^(?:(even|odd)|([+-]?\d+)|([+-]?\d*)n(?:[\t\n\f\r ]*([+-])[\t\n\f\r ]*(\d+))?)$/i

function unescapeCss(raw: string): string {
  if (raw.indexOf('\\') === -1) {
    return raw
  }
  return raw.replace(
    /\\(?:([\da-fA-F]{1,6})[\t\n\f\r ]?|(.))/g,
    (_m, hex?: string, ch?: string) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16)
        return cp > 0 && cp <= UNICODE_MAX_CODEPOINT
          ? String.fromCodePoint(cp)
          : '\uFFFD'
      }
      return ch ?? ''
    },
  )
}

interface ScanDelim {
  paren: number
  bracket: number
  quote: number
}

function updateDelim(state: ScanDelim, ch: number, input: string): number {
  if (state.quote !== 0) {
    if (ch === 92) {
      return 1
    }
    if (ch === state.quote) {
      state.quote = 0
    }
    return 0
  }
  if (ch === 34 || ch === 39) {
    state.quote = ch
  } else if (ch === 40) {
    state.paren++
  } else if (ch === 41) {
    if (state.paren === 0) {
      throw new SyntaxError(`Unmatched ')' in selector: ${input}`)
    }
    state.paren--
  } else if (ch === 91) {
    state.bracket++
  } else if (ch === 93) {
    if (state.bracket === 0) {
      throw new SyntaxError(`Unmatched ']' in selector: ${input}`)
    }
    state.bracket--
  }
  return 0
}

export function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = []
  const state: ScanDelim = { paren: 0, bracket: 0, quote: 0 }
  let start = 0
  const sepCode = sep.charCodeAt(0)
  for (let i = 0, len = input.length; i < len; i++) {
    const ch = input.charCodeAt(i)
    if (
      state.quote === 0 &&
      state.paren === 0 &&
      state.bracket === 0 &&
      ch === sepCode
    ) {
      out[out.length] = input.slice(start, i)
      start = i + 1
      continue
    }
    i += updateDelim(state, ch, input)
  }
  if (state.quote !== 0 || state.paren !== 0 || state.bracket !== 0) {
    throw new SyntaxError(`Unclosed delimiter in selector: ${input}`)
  }
  out[out.length] = input.slice(start)
  return out
}

function readBalanced(
  input: string,
  start: number,
  open: number,
  close: number,
): number {
  let depth = 1
  let quote = 0
  for (let i = start, len = input.length; i < len; i++) {
    const ch = input.charCodeAt(i)
    if (quote !== 0) {
      if (ch === 92) {
        i++
      } else if (ch === quote) {
        quote = 0
      }
      continue
    }
    if (ch === 34 || ch === 39) {
      quote = ch
    } else if (ch === open) {
      depth++
    } else if (ch === close) {
      depth--
      if (depth === 0) {
        return i
      }
    }
  }
  throw new SyntaxError(`Unclosed bracket/paren in selector: ${input}`)
}

function parseAttrSelector(raw: string): ParsedAttr {
  const s = raw.trim()
  const m =
    /^([a-zA-Z_-][a-zA-Z0-9_:-]*)(?:\s*([~|^$*]?=)\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([^\s\]"'=<>`]+))(?:\s+([isIS]))?)?$/.exec(
      s,
    )
  if (!m) {
    throw new SyntaxError(`Invalid attribute selector: [${raw}]`)
  }
  const op = (m[2] || '') as ParsedAttr['op']
  const value = m[3] ?? m[4] ?? m[5] ?? ''
  const flag = (m[6] ? m[6].toLowerCase() : '') as '' | 'i' | 's'
  return { name: m[1]!, op, value: unescapeCss(value), flag }
}

function parsePseudoToken(
  input: string,
  i: number,
  compound: ParsedCompound,
): number {
  const len = input.length
  if (i + 1 < len && input.charCodeAt(i + 1) === 58) {
    if (RE_IDENT.test(input.slice(i + 2))) {
      throw new AotUnsupportedError(
        `Pseudo-elements are not supported in AOT matcher: ${input}`,
      )
    }
    throw new SyntaxError(`Invalid pseudo-element at offset ${i} in: ${input}`)
  }
  const pm = RE_IDENT.exec(input.slice(i + 1))
  if (!pm) {
    throw new SyntaxError(`Invalid pseudo-class at offset ${i} in: ${input}`)
  }
  const name = pm[0]!.toLowerCase()
  let next = i + 1 + pm[0]!.length
  let arg: string | null = null
  if (next < len && input.charCodeAt(next) === 40) {
    const end = readBalanced(input, next + 1, 40, 41)
    arg = input.slice(next + 1, end).trim()
    next = end + 1
  }
  compound.pseudos[compound.pseudos.length] = { name, arg }
  return next
}

function parseCompoundPred(
  input: string,
  i: number,
  compound: ParsedCompound,
): number {
  const ch = input.charCodeAt(i)
  if (ch === 35 || ch === 46) {
    const im = RE_IDENT.exec(input.slice(i + 1))
    if (!im) {
      throw new SyntaxError(`Expected identifier at offset ${i} in: ${input}`)
    }
    const ident = unescapeCss(im[0]!)
    if (ch === 35) {
      compound.ids[compound.ids.length] = ident
    } else {
      compound.classes[compound.classes.length] = ident
    }
    return i + 1 + im[0]!.length
  }
  if (ch === 91) {
    const end = readBalanced(input, i + 1, 91, 93)
    compound.attrs[compound.attrs.length] = parseAttrSelector(
      input.slice(i + 1, end),
    )
    return end + 1
  }
  if (ch === 58) {
    return parsePseudoToken(input, i, compound)
  }
  return -1
}

function parseCompound(
  input: string,
  pos: number,
): { compound: ParsedCompound; nextPos: number } {
  const compound: ParsedCompound = {
    tag: null,
    universal: false,
    ids: [],
    classes: [],
    attrs: [],
    pseudos: [],
  }
  const len = input.length
  let i = pos
  if (i < len && input.charCodeAt(i) === 42) {
    compound.universal = true
    i++
  } else {
    const tm = RE_IDENT.exec(input.slice(i))
    if (tm) {
      compound.tag = unescapeCss(tm[0]!)
      i += tm[0]!.length
    }
  }
  let matchedAny = compound.universal || compound.tag !== null
  while (i < len) {
    const next = parseCompoundPred(input, i, compound)
    if (next === -1) {
      break
    }
    i = next
    matchedAny = true
  }
  if (!matchedAny) {
    throw new SyntaxError(`Unexpected token at offset ${pos} in: ${input}`)
  }
  return { compound, nextPos: i }
}

function skipWhitespace(s: string, pos: number): number {
  let i = pos
  const len = s.length
  while (i < len && /\s/.test(s[i]!)) {
    i++
  }
  return i
}

function readCombinator(
  s: string,
  pos: number,
  hadSpace: boolean,
  arm: string,
): { comb: ' ' | '>' | '+' | '~'; nextPos: number } {
  const ch = s[pos]!
  if (ch === '>' && s.startsWith('>>>', pos)) {
    throw new AotUnsupportedError(
      `Shadow-piercing combinator '>>>' is not supported in AOT matcher: ${arm}`,
    )
  }
  if (ch === '>' || ch === '+' || ch === '~') {
    const nextPos = skipWhitespace(s, pos + 1)
    if (nextPos >= s.length) {
      throw new SyntaxError(`Dangling combinator '${ch}' in: ${arm}`)
    }
    return { comb: ch, nextPos }
  }
  if (hadSpace) {
    return { comb: ' ', nextPos: pos }
  }
  throw new SyntaxError(`Unexpected character '${ch}' in: ${arm}`)
}

export function parseChain(arm: string): ParsedChain {
  const s = arm.trim()
  if (!s) {
    throw new SyntaxError('Empty selector')
  }
  const compounds: ParsedCompound[] = []
  const combinators: Array<' ' | '>' | '+' | '~'> = []
  let i = 0
  const len = s.length
  while (i < len) {
    const { compound, nextPos } = parseCompound(s, i)
    compounds[compounds.length] = compound
    const afterSpace = skipWhitespace(s, nextPos)
    if (afterSpace >= len) {
      break
    }
    const { comb, nextPos: combEnd } = readCombinator(
      s,
      afterSpace,
      afterSpace > nextPos,
      arm,
    )
    combinators[combinators.length] = comb
    i = combEnd
  }
  return { compounds, combinators }
}

export function parseAnPlusB(raw: string): [number, number] {
  const m = RE_NTH.exec(raw.trim())
  if (!m) {
    throw new SyntaxError(`Invalid An+B expression: ${raw}`)
  }
  if (m[1]) {
    return [2, m[1].toLowerCase() === 'odd' ? 1 : 0]
  }
  if (m[2]) {
    return [0, Number.parseInt(m[2], 10)]
  }
  const aRaw = m[3]!
  const a =
    aRaw === '' || aRaw === '+'
      ? 1
      : aRaw === '-'
        ? -1
        : Number.parseInt(aRaw, 10)
  const b = m[4] ? Number.parseInt((m[4] === '-' ? '-' : '') + m[5]!, 10) : 0
  return [a, b]
}
