import {
  AotUnsupportedError,
  parseAnPlusB,
  parseChain,
  splitTopLevel,
  type ParsedAttr,
  type ParsedChain,
  type ParsedCompound,
} from './parser.mts'

export { AotUnsupportedError }
export type AotDocumentMode = 'html-standards' | 'xml' | 'auto'

export interface AotCompileOptions {
  mode?: AotDocumentMode
  helperPrefix?: string
}

export interface AotDiagnostic {
  level: 'warning' | 'error'
  code: string
  message: string
  selector: string
}

export interface AotCompiledSelector {
  code: string
  imports: string[]
  seedKind: 0 | 1 | 2 | 3
  seedVal: string | null
  diagnostics: AotDiagnostic[]
}

const ATTR_HELPER: Record<Exclude<ParsedAttr['op'], ''>, string> = {
  '=': 'attrEq',
  '~=': 'attrIncludes',
  '|=': 'attrDash',
  '^=': 'attrPrefix',
  '$=': 'attrSuffix',
  '*=': 'attrSubstr',
}

const SIMPLE_PSEUDO_HELPER: Record<string, string> = {
  'first-child': 'isFirstChild',
  'last-child': 'isLastChild',
  'only-child': 'isOnlyChild',
  empty: 'isEmpty',
  root: 'isRoot',
  enabled: 'isEnabled',
  disabled: 'isDisabled',
  checked: 'isChecked',
  link: 'isLink',
  'any-link': 'isLink',
  required: 'isRequired',
  optional: 'isOptional',
  'read-only': 'isReadOnly',
  'read-write': 'isReadWrite',
}

const COMB_HELPER: Record<' ' | '>' | '+' | '~', string> = {
  ' ': 'ancestorMatches',
  '>': 'parentMatches',
  '+': 'prevSibMatches',
  '~': 'precedingSibMatches',
}

interface EmitContext {
  mode: AotDocumentMode
  prefix: string
  imports: Set<string>
}

function callHelper(ctx: EmitContext, name: string, args: string): string {
  ctx.imports.add(name)
  return `${ctx.prefix}${name}(${args})`
}

function emitTagCheck(tagName: string, v: string, ctx: EmitContext): string {
  if (ctx.mode === 'html-standards') {
    return callHelper(
      ctx,
      'tag',
      `${v},${JSON.stringify(tagName.toLowerCase())},true`,
    )
  }
  if (ctx.mode === 'xml') {
    return callHelper(ctx, 'tag', `${v},${JSON.stringify(tagName)},false`)
  }
  const htmlExpr = callHelper(ctx, 'isHtml', v)
  return callHelper(ctx, 'tag', `${v},${JSON.stringify(tagName)},${htmlExpr}`)
}

function emitAttrCheck(a: ParsedAttr, v: string, ctx: EmitContext): string {
  const name = ctx.mode === 'xml' ? a.name : a.name.toLowerCase()
  if (a.op === '') {
    return callHelper(ctx, 'hasAttr', `${v},${JSON.stringify(name)}`)
  }
  const fn = ATTR_HELPER[a.op]
  const ci = a.flag === 'i' ? ',true' : ''
  return callHelper(
    ctx,
    fn,
    `${v},${JSON.stringify(name)},${JSON.stringify(a.value)}${ci}`,
  )
}

function emitPseudoCheck(
  p: { name: string; arg: string | null },
  v: string,
  ctx: EmitContext,
  depth: number,
): string {
  const simple = SIMPLE_PSEUDO_HELPER[p.name]
  if (simple) {
    if (p.arg !== null) {
      throw new SyntaxError(`Pseudo-class :${p.name} does not accept arguments`)
    }
    return callHelper(ctx, simple, v)
  }
  if (
    p.name === 'nth-child' ||
    p.name === 'nth-last-child' ||
    p.name === 'nth-of-type' ||
    p.name === 'nth-last-of-type'
  ) {
    if (!p.arg) {
      throw new SyntaxError(`Missing argument for :${p.name}()`)
    }
    const [a, b] = parseAnPlusB(p.arg)
    const fn = p.name.indexOf('of-type') !== -1 ? 'isNthOfType' : 'isNthChild'
    return p.name.indexOf('last') !== -1
      ? callHelper(ctx, fn, `${v},${a},${b},true`)
      : callHelper(ctx, fn, `${v},${a},${b}`)
  }
  if (p.name === 'not' || p.name === 'is' || p.name === 'where') {
    if (!p.arg) {
      throw new SyntaxError(`Missing selector argument for :${p.name}()`)
    }
    const subExpr = emitSelectorListExpr(p.arg, v, ctx, depth + 1)
    return p.name === 'not' ? `!(${subExpr})` : `(${subExpr})`
  }
  throw new AotUnsupportedError(`Unsupported AOT pseudo-class :${p.name}`)
}

function emitCompoundExpr(
  c: ParsedCompound,
  v: string,
  ctx: EmitContext,
  depth: number,
): string {
  const checks: string[] = []
  if (c.tag !== null) {
    checks[checks.length] = emitTagCheck(c.tag, v, ctx)
  }
  for (let i = 0, len = c.ids.length; i < len; i++) {
    checks[checks.length] = callHelper(
      ctx,
      'hasId',
      `${v},${JSON.stringify(c.ids[i]!)}`,
    )
  }
  for (let i = 0, len = c.classes.length; i < len; i++) {
    checks[checks.length] = callHelper(
      ctx,
      'hasClass',
      `${v},${JSON.stringify(c.classes[i]!)}`,
    )
  }
  for (let i = 0, len = c.attrs.length; i < len; i++) {
    checks[checks.length] = emitAttrCheck(c.attrs[i]!, v, ctx)
  }
  for (let i = 0, len = c.pseudos.length; i < len; i++) {
    checks[checks.length] = emitPseudoCheck(c.pseudos[i]!, v, ctx, depth)
  }
  return checks.length > 0 ? checks.join('&&') : 'true'
}

function emitChainExpr(
  chain: ParsedChain,
  v: string,
  ctx: EmitContext,
  depth: number,
): string {
  const comps = chain.compounds
  const combs = chain.combinators
  const last = comps.length - 1
  const rightExpr = emitCompoundExpr(comps[last]!, v, ctx, depth)
  if (last === 0) {
    return rightExpr
  }
  let leftExpr = emitCompoundExpr(comps[0]!, `e${depth + 1}`, ctx, depth + 1)
  for (let i = 1; i < last; i++) {
    const cHelper = COMB_HELPER[combs[i - 1]!]
    const curVar = `e${depth + 1 + i}`
    const curCheck = emitCompoundExpr(comps[i]!, curVar, ctx, depth + 1 + i)
    leftExpr = `(${curCheck})&&${callHelper(ctx, cHelper, `${curVar},e${depth + i}=>${leftExpr}`)}`
  }
  const topHelper = COMB_HELPER[combs[last - 1]!]
  const topLeft = callHelper(
    ctx,
    topHelper,
    `${v},e${depth + last}=>${leftExpr}`,
  )
  return rightExpr === 'true' ? topLeft : `(${rightExpr})&&${topLeft}`
}

function emitSelectorListExpr(
  selector: string,
  v: string,
  ctx: EmitContext,
  depth: number,
): string {
  const arms = splitTopLevel(selector, ',')
  const parts: string[] = []
  for (let i = 0, len = arms.length; i < len; i++) {
    const chain = parseChain(arms[i]!)
    parts[parts.length] = `(${emitChainExpr(chain, v, ctx, depth)})`
  }
  return parts.length === 1 ? parts[0]! : parts.join('||')
}

function computeSeed(
  chains: ParsedChain[],
  mode: AotDocumentMode,
): {
  seedKind: 0 | 1 | 2 | 3
  seedVal: string | null
} {
  if (chains.length !== 1) {
    return { seedKind: 0, seedVal: null }
  }
  const right = chains[0]!.compounds[chains[0]!.compounds.length - 1]!
  if (right.ids.length > 0) {
    return { seedKind: 1, seedVal: right.ids[0]! }
  }
  if (right.classes.length > 0) {
    return { seedKind: 2, seedVal: right.classes[0]! }
  }
  if (right.tag !== null) {
    if (mode === 'html-standards') {
      return { seedKind: 3, seedVal: right.tag.toLowerCase() }
    }
    return { seedKind: 3, seedVal: right.tag }
  }
  return { seedKind: 0, seedVal: null }
}

function collectChainDiagnostics(
  chain: ParsedChain,
  selector: string,
  out: AotDiagnostic[],
): void {
  const right = chain.compounds[chain.compounds.length - 1]!
  if (
    right.universal &&
    right.ids.length === 0 &&
    right.classes.length === 0 &&
    right.attrs.length === 0
  ) {
    out[out.length] = {
      level: 'warning',
      code: 'AOT_UNIVERSAL_SUBJECT',
      message: `Selector "${selector}" uses a bare universal rightmost subject (*).`,
      selector,
    }
  }
  let descCount = 0
  for (let j = 0, cLen = chain.combinators.length; j < cLen; j++) {
    if (chain.combinators[j] === ' ') {
      descCount++
    }
  }
  if (descCount >= 4) {
    out[out.length] = {
      level: 'warning',
      code: 'AOT_DEEP_DESCENDANT_CHAIN',
      message: `Selector "${selector}" has ${descCount} descendant combinators; consider child (>) or class anchors.`,
      selector,
    }
  }
}

/**
 * Compiles a CSS selector string at build time into a standalone strict-CSP
 * matcher expression (zero `new Function()`, zero `eval()`), minimal runtime
 * imports, optimal DOM seed strategy, and optional performance lints.
 */
export function compileSelectorAot(
  selector: string,
  options: AotCompileOptions = {},
): AotCompiledSelector {
  const trimmed = selector.trim()
  if (!trimmed) {
    throw new SyntaxError('Empty selector')
  }
  const mode = options.mode ?? 'html-standards'
  const arms = splitTopLevel(trimmed, ',')
  const chains: ParsedChain[] = []
  const diagnostics: AotDiagnostic[] = []
  for (let i = 0, len = arms.length; i < len; i++) {
    const chain = parseChain(arms[i]!)
    chains[chains.length] = chain
    collectChainDiagnostics(chain, selector, diagnostics)
  }
  const ctx: EmitContext = {
    mode,
    prefix: options.helperPrefix ?? '',
    imports: new Set<string>(),
  }
  const parts: string[] = []
  for (let i = 0, len = chains.length; i < len; i++) {
    parts[parts.length] = `(${emitChainExpr(chains[i]!, 'e', ctx, 0)})`
  }
  const body = parts.length === 1 ? parts[0]! : parts.join('||')
  const seed = computeSeed(chains, mode)
  return {
    code: `(e)=>${body}`,
    imports: Array.from(ctx.imports).toSorted(),
    seedKind: seed.seedKind,
    seedVal: seed.seedVal,
    diagnostics,
  }
}
