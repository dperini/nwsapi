import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { parse } from 'acorn'
import type { CallExpression, Expression, Literal, Node } from 'acorn'
import { AotUnsupportedError, compileSelectorAot } from './compiler.mts'
import type {
  AotCompiledSelector,
  AotDiagnostic,
  AotDocumentMode,
} from './compiler.mts'

export { AotUnsupportedError, compileSelectorAot }
export type { AotDiagnostic, AotDocumentMode }

export interface AotPluginOptions {
  mode?: AotDocumentMode
  runtimeImport?: string
  identifiers?: readonly string[]
  include?: RegExp
  onDiagnostic?: (diagnostic: AotDiagnostic, id: string) => void
}

export interface AotTransformResult {
  code: string
  map: null
  transformed: number
  diagnostics: AotDiagnostic[]
}

const DEFAULT_INCLUDE = /\.[cm]?[jt]sx?$/
const DEFAULT_IDENTIFIERS = ['nw', 'NW', 'nwsapi'] as const
const AOT_METHODS = new Set([
  'first',
  'select',
  'match',
  'closest',
  'compileSet',
])

interface Replacement {
  start: number
  end: number
  text: string
}

interface TransformState {
  code: string
  id: string
  mode: AotDocumentMode
  options: AotPluginOptions
  neededImports: Set<string>
  hoisted: string[]
  replacements: Replacement[]
  diagnostics: AotDiagnostic[]
  matcherSeq: number
  transformedCount: number
}

function walkAstPostOrder(node: Node, visit: (n: Node) => void): void {
  const keys = Object.keys(node)
  for (let i = 0, len = keys.length; i < len; i++) {
    const val = (node as unknown as Record<string, unknown>)[keys[i]!]
    if (Array.isArray(val)) {
      for (let j = 0, vLen = val.length; j < vLen; j++) {
        const item = val[j]
        if (item && typeof item === 'object' && 'type' in item) {
          walkAstPostOrder(item as Node, visit)
        }
      }
    } else if (val && typeof val === 'object' && 'type' in val) {
      walkAstPostOrder(val as Node, visit)
    }
  }
  visit(node)
}

function renderWithNestedReplacements(
  state: TransformState,
  sliceStart: number,
  sliceEnd: number,
): string {
  const inside: Replacement[] = []
  const remaining: Replacement[] = []
  for (let i = 0, len = state.replacements.length; i < len; i++) {
    const r = state.replacements[i]!
    if (r.start >= sliceStart && r.end <= sliceEnd) {
      inside[inside.length] = r
    } else {
      remaining[remaining.length] = r
    }
  }
  if (inside.length === 0) {
    return state.code.slice(sliceStart, sliceEnd)
  }
  state.replacements = remaining
  inside.sort((a, b) => b.start - a.start)
  let rendered = state.code.slice(sliceStart, sliceEnd)
  for (let i = 0, len = inside.length; i < len; i++) {
    const r = inside[i]!
    const relStart = r.start - sliceStart
    const relEnd = r.end - sliceStart
    rendered = rendered.slice(0, relStart) + r.text + rendered.slice(relEnd)
  }
  return rendered
}

function extractStringLiteral(node: Node | undefined): string | null {
  if (!node) {
    return null
  }
  if (node.type === 'Literal') {
    const lit = node as Literal
    return typeof lit.value === 'string' ? lit.value : null
  }
  if (node.type === 'TemplateLiteral') {
    const tpl = node as unknown as {
      expressions: unknown[]
      quasis: Array<{ value: { cooked: string | null } }>
    }
    if (tpl.expressions.length === 0 && tpl.quasis.length === 1) {
      return tpl.quasis[0]!.value.cooked
    }
  }
  return null
}

function resolveCallMethod(
  callee: Expression,
  allowedObjects: Set<string>,
  importedMethods: Map<string, string>,
): string | null {
  if (callee.type === 'Identifier') {
    const name = (callee as unknown as { name: string }).name
    return importedMethods.get(name) ?? null
  }
  if (callee.type === 'MemberExpression') {
    const mem = callee as unknown as {
      computed: boolean
      object: Node
      property: Node
    }
    if (
      !mem.computed &&
      mem.object.type === 'Identifier' &&
      mem.property.type === 'Identifier'
    ) {
      const objName = (mem.object as unknown as { name: string }).name
      const propName = (mem.property as unknown as { name: string }).name
      if (allowedObjects.has(objName) && AOT_METHODS.has(propName)) {
        return propName
      }
    }
  }
  return null
}

function collectImportedMethods(ast: Node): Map<string, string> {
  const map = new Map<string, string>()
  const body = (ast as unknown as { body?: Node[] }).body || []
  for (let i = 0, len = body.length; i < len; i++) {
    const stmt = body[i]!
    if (stmt.type !== 'ImportDeclaration') {
      continue
    }
    const decl = stmt as unknown as {
      source: { value: unknown }
      specifiers: Array<{
        type: string
        imported?: { name?: string }
        local: { name: string }
      }>
    }
    const src = String(decl.source.value)
    if (src !== 'nwsapi' && src !== 'nwsapi/aot') {
      continue
    }
    for (let j = 0, sLen = decl.specifiers.length; j < sLen; j++) {
      const spec = decl.specifiers[j]!
      if (
        spec.type === 'ImportSpecifier' &&
        spec.imported?.name &&
        AOT_METHODS.has(spec.imported.name)
      ) {
        map.set(spec.local.name, spec.imported.name)
      }
    }
  }
  return map
}

function formatSeedArgs(
  seedKind: 0 | 1 | 2 | 3,
  seedVal: string | null,
): string {
  return seedKind !== 0 && seedVal !== null
    ? `,${seedKind},${JSON.stringify(seedVal)}`
    : ''
}

const HELPER_PREFIX = '__nw_rt_'

function commitCompiledMatcher(
  state: TransformState,
  compiled: AotCompiledSelector,
): string {
  for (let k = 0, kLen = compiled.imports.length; k < kLen; k++) {
    state.neededImports.add(compiled.imports[k]!)
  }
  for (let k = 0, dLen = compiled.diagnostics.length; k < dLen; k++) {
    const diag = compiled.diagnostics[k]!
    state.diagnostics[state.diagnostics.length] = diag
    state.options.onDiagnostic?.(diag, state.id)
  }
  const mName = `__nw_aot_${state.matcherSeq++}`
  state.hoisted[state.hoisted.length] = `const ${mName} = ${compiled.code};`
  return mName
}

function compileSafe(
  state: TransformState,
  sel: string,
): AotCompiledSelector | null {
  try {
    return compileSelectorAot(sel, {
      mode: state.mode,
      helperPrefix: HELPER_PREFIX,
    })
  } catch (err) {
    if (err instanceof AotUnsupportedError) {
      return null
    }
    throw err
  }
}

function rewriteCompileSetCall(
  state: TransformState,
  call: CallExpression,
): void {
  const args = call.arguments
  if (args.length !== 1 || args[0]!.type !== 'ArrayExpression') {
    return
  }
  const elements = (args[0] as unknown as { elements: Array<Node | null> })
    .elements
  const compiledList: AotCompiledSelector[] = []
  for (let i = 0, len = elements.length; i < len; i++) {
    const sel = extractStringLiteral(elements[i] ?? undefined)
    if (sel === null) {
      return
    }
    const compiled = compileSafe(state, sel)
    if (compiled === null) {
      return
    }
    compiledList[compiledList.length] = compiled
  }
  const names: string[] = []
  for (let i = 0, len = compiledList.length; i < len; i++) {
    names[names.length] = commitCompiledMatcher(state, compiledList[i]!)
  }
  state.neededImports.add('compileSet')
  state.transformedCount++
  state.replacements[state.replacements.length] = {
    start: call.start,
    end: call.end,
    text: `${HELPER_PREFIX}compileSet([${names.join(',')}])`,
  }
}

function rewriteQueryCall(
  state: TransformState,
  call: CallExpression,
  method: string,
): void {
  const args = call.arguments
  const needsExplicitTarget = method === 'match' || method === 'closest'
  if (args.length < (needsExplicitTarget ? 2 : 1) || args.length > 2) {
    return
  }
  const sel = extractStringLiteral(args[0])
  if (sel === null) {
    return
  }
  const compiled = compileSafe(state, sel)
  if (compiled === null) {
    return
  }
  const mName = commitCompiledMatcher(state, compiled)
  state.neededImports.add(method)
  const targetExpr =
    args.length === 2
      ? renderWithNestedReplacements(state, args[1]!.start, args[1]!.end)
      : 'document'
  const seed =
    method === 'first' || method === 'select'
      ? formatSeedArgs(compiled.seedKind, compiled.seedVal)
      : ''
  state.transformedCount++
  state.replacements[state.replacements.length] = {
    start: call.start,
    end: call.end,
    text: `${HELPER_PREFIX}${method}(${targetExpr},${mName}${seed})`,
  }
}

function parseSourceAst(code: string, id: string): Node | null {
  try {
    return parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
  } catch {
    if (!/\.[cm]?tsx?$/.test(id)) {
      return null
    }
    try {
      const stripped = stripTypeScriptTypes(code, { mode: 'strip' })
      return parse(stripped, { ecmaVersion: 'latest', sourceType: 'module' })
    } catch {
      return null
    }
  }
}

/**
 * Rewrites static `first`/`select`/`match`/`closest`/`compileSet` calls in
 * `code` into hoisted strict-CSP zero-`Function` matchers + tree-shakeable
 * `nwsapi/runtime` helper imports.
 */
export function transformAotSource(
  code: string,
  id: string,
  options: AotPluginOptions = {},
): AotTransformResult | null {
  const include = options.include ?? DEFAULT_INCLUDE
  if (!include.test(id)) {
    return null
  }
  const ast = parseSourceAst(code, id)
  if (!ast) {
    return null
  }
  const allowedObjects = new Set(options.identifiers ?? DEFAULT_IDENTIFIERS)
  const importedMethods = collectImportedMethods(ast)
  const state: TransformState = {
    code,
    id,
    mode: options.mode ?? 'html-standards',
    options,
    neededImports: new Set<string>(),
    hoisted: [],
    replacements: [],
    diagnostics: [],
    matcherSeq: 0,
    transformedCount: 0,
  }

  walkAstPostOrder(ast, node => {
    if (node.type !== 'CallExpression') {
      return
    }
    const call = node as CallExpression
    const method = resolveCallMethod(
      call.callee as Expression,
      allowedObjects,
      importedMethods,
    )
    if (!method) {
      return
    }
    if (method === 'compileSet') {
      rewriteCompileSetCall(state, call)
    } else {
      rewriteQueryCall(state, call, method)
    }
  })

  if (state.replacements.length === 0) {
    return null
  }
  const sorted = state.replacements.toSorted((a, b) => b.start - a.start)
  let out = code
  for (let i = 0, len = sorted.length; i < len; i++) {
    const r = sorted[i]!
    out = out.slice(0, r.start) + r.text + out.slice(r.end)
  }
  const specifiers: string[] = []
  const sortedImports = Array.from(state.neededImports).toSorted()
  for (let i = 0, len = sortedImports.length; i < len; i++) {
    const name = sortedImports[i]!
    specifiers[specifiers.length] = `${name} as ${HELPER_PREFIX}${name}`
  }
  const runtimeImport = options.runtimeImport ?? 'nwsapi/runtime'
  const prelude = `import { ${specifiers.join(', ')} } from ${JSON.stringify(runtimeImport)};\n${state.hoisted.join('\n')}\n`
  return {
    code: prelude + out,
    map: null,
    transformed: state.transformedCount,
    diagnostics: state.diagnostics,
  }
}

export interface EsbuildPluginLike {
  name: string
  setup(build: {
    onLoad(
      options: { filter: RegExp },
      callback: (args: {
        path: string
      }) => { contents: string; loader?: string } | null,
    ): void
  }): void
}

function loaderForPath(filePath: string): string {
  if (filePath.endsWith('.tsx')) {
    return 'tsx'
  }
  if (/\.[cm]?ts$/.test(filePath)) {
    return 'ts'
  }
  if (filePath.endsWith('.jsx')) {
    return 'jsx'
  }
  return 'js'
}

/**
 * Universal build-time AOT transform plugin compatible with Vite, Rollup, and
 * esbuild (via `.esbuild()`).
 */
export function createNwsapiAotPlugin(options: AotPluginOptions = {}) {
  const filter = options.include ?? DEFAULT_INCLUDE
  const base = {
    name: 'nwsapi-aot',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const res = transformAotSource(code, id, options)
      return res ? { code: res.code, map: res.map } : null
    },
  }
  return {
    ...base,
    vite() {
      return base
    },
    rollup() {
      return { name: base.name, transform: base.transform }
    },
    esbuild(): EsbuildPluginLike {
      return {
        name: base.name,
        setup(build) {
          build.onLoad({ filter }, args => {
            const source = readFileSync(args.path, 'utf8')
            const res = transformAotSource(source, args.path, options)
            return res
              ? { contents: res.code, loader: loaderForPath(args.path) }
              : null
          })
        },
      }
    },
  }
}
