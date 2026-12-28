import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'rust:abi:check',
  category: 'rust',
  description:
    'Verify #[napi] and #[wasm_bindgen] Rust exports match TypeScript adapter contracts in src/adapter/{native,wasm}/types.mts.',
  dryRun: true,
} as const

export function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/gu, (_, ch: string) => ch.toUpperCase())
}

export function extractNapiExportsFromRust(source: string): Set<string> {
  const exports = new Set<string>()
  const lines = source.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!/^#\[napi(?:\((?!object)[^)]*\))?\]/u.test(trimmed)) {
      continue
    }
    for (let j = i + 1; j < Math.min(lines.length, i + 10); j += 1) {
      const candidate = lines[j]!.trim()
      if (
        candidate.startsWith('#[') ||
        candidate.startsWith('//') ||
        !candidate
      ) {
        continue
      }
      const fnMatch = /^pub\s+(?:async\s+)?fn\s+([a-zA-Z0-9_]+)/u.exec(
        candidate,
      )
      if (fnMatch) {
        exports.add(snakeToCamel(fnMatch[1]!))
      }
      const constMatch = /^pub\s+const\s+([A-Z0-9_]+)/u.exec(candidate)
      if (constMatch) {
        exports.add(constMatch[1]!)
      }
      break
    }
  }
  return exports
}

export function countBracesDelta(line: string): number {
  return (line.match(/\{/gu) ?? []).length - (line.match(/\}/gu) ?? []).length
}

export function extractWasmBindgenExportsFromRust(source: string): {
  topLevel: Set<string>
  implMethods: Map<string, Set<string>>
} {
  const topLevel = new Set<string>()
  const implMethods = new Map<string, Set<string>>()
  let activeImpl: string | undefined
  let implDepth = 0
  let pendingAttr = false

  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (activeImpl) {
      const fnMatch = /^pub\s+(?:async\s+)?fn\s+([a-zA-Z0-9_]+)/u.exec(trimmed)
      if (fnMatch && fnMatch[1] !== 'new') {
        implMethods.get(activeImpl)?.add(fnMatch[1]!)
      }
      implDepth += countBracesDelta(line)
      if (implDepth <= 0) {
        activeImpl = undefined
        implDepth = 0
      }
      continue
    }
    if (trimmed.startsWith('#[wasm_bindgen')) {
      pendingAttr = true
      continue
    }
    if (
      !pendingAttr ||
      !trimmed ||
      trimmed.startsWith('#[') ||
      trimmed.startsWith('//')
    ) {
      continue
    }
    pendingAttr = false
    const implMatch = /^impl\s+([A-Za-z0-9_]+)/u.exec(trimmed)
    if (implMatch) {
      activeImpl = implMatch[1]!
      implDepth = countBracesDelta(line)
      implMethods.set(activeImpl, implMethods.get(activeImpl) ?? new Set())
      continue
    }
    const decl = /^pub\s+(?:struct|(?:async\s+)?fn)\s+([A-Za-z0-9_]+)/u.exec(
      trimmed,
    )
    if (decl) {
      topLevel.add(decl[1]!)
    }
  }
  return { topLevel, implMethods }
}

export function extractTsTypeMembers(
  source: string,
  typeName: string,
): Set<string> {
  const members = new Set<string>()
  const headerRe = new RegExp(
    `export\\s+(?:interface|type)\\s+${typeName}\\b[^{]*\\{`,
    'u',
  )
  const match = headerRe.exec(source)
  if (!match) {
    return members
  }
  let depth = 1
  let index = match.index + match[0].length
  let body = ''
  while (index < source.length && depth > 0) {
    const ch = source[index]!
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        break
      }
    }
    if (depth === 1) {
      body += ch
    }
    index += 1
  }
  let parenDepth = 0
  for (const line of body.split(/\r?\n/)) {
    if (parenDepth === 0) {
      const member = /^\s*([A-Za-z0-9_]+)\??\s*(?:\(|:)/u.exec(line)
      if (member) {
        members.add(member[1]!)
      }
    }
    parenDepth +=
      (line.match(/\(/gu) ?? []).length - (line.match(/\)/gu) ?? []).length
    if (parenDepth < 0) {
      parenDepth = 0
    }
  }
  return members
}

const JS_ONLY_NATIVE_BINDING_FIELDS = new Set([
  'jquery',
  'notEqualOperator',
  'customOperatorForSelector',
  'legacyReaders',
  'legacyHtmlDocument',
  'layoutMeasurements',
  'forgiving',
  'idsDupes',
  'routePlanner',
  'routePlannerHost',
  'cacheLimit',
  'cacheBytes',
  'operatorGrammar',
  'planCacheId',
  'customBulkHasPlanner',
  'bulkHasPlanner',
  'customResolvers',
  'usesCustomResolver',
  'directionality',
  'selectorStates',
])

const WASM_BUILTIN_MEMBERS = new Set(['memory', 'free'])

export function checkMemberSetContract(options: {
  source: string
  typeName: string
  exported: ReadonlySet<string>
  ignored: ReadonlySet<string>
  code: string
  file: string
  targetLabel: string
  findings: ResultFinding[]
}): void {
  for (const member of extractTsTypeMembers(options.source, options.typeName)) {
    if (!options.ignored.has(member) && !options.exported.has(member)) {
      options.findings.push({
        severity: 'error',
        code: options.code,
        file: options.file,
        message: `${options.typeName} declares "${member}", but no matching export was found on ${options.targetLabel}.`,
      })
    }
  }
}

export function collectWasmRustExports(root: string): {
  topLevel: Set<string>
  impls: Map<string, Set<string>>
} {
  const topLevel = new Set<string>()
  const impls = new Map<string, Set<string>>()
  for (const file of globSync('rust/wasm/src/**/*.rs', { cwd: root }).map(
    normalizePath,
  )) {
    const parsed = extractWasmBindgenExportsFromRust(
      readFileSync(path.join(root, file), 'utf8'),
    )
    for (const sym of parsed.topLevel) {
      topLevel.add(sym)
    }
    for (const [structName, methods] of parsed.implMethods.entries()) {
      const target = impls.get(structName) ?? new Set<string>()
      for (const method of methods) {
        target.add(method)
      }
      impls.set(structName, target)
    }
  }
  return { topLevel, impls }
}

export function checkRustAbi(root = REPO_ROOT) {
  const startedAt = performance.now()
  const findings: ResultFinding[] = []

  const napiExports = new Set<string>()
  for (const file of globSync('rust/node/src/**/*.rs', { cwd: root }).map(
    normalizePath,
  )) {
    for (const sym of extractNapiExportsFromRust(
      readFileSync(path.join(root, file), 'utf8'),
    )) {
      napiExports.add(sym)
    }
  }

  const nativeTypesPath = path.join(root, 'src/adapter/native/types.mts')
  if (existsSync(nativeTypesPath)) {
    checkMemberSetContract({
      source: readFileSync(nativeTypesPath, 'utf8'),
      typeName: 'NativeQueryBinding',
      exported: napiExports,
      ignored: JS_ONLY_NATIVE_BINDING_FIELDS,
      code: 'MISSING_NAPI_EXPORT',
      file: 'src/adapter/native/types.mts',
      targetLabel: 'rust/node/src/ (#[napi])',
      findings,
    })
  }

  const { topLevel: wasmTopLevel, impls: wasmImpls } =
    collectWasmRustExports(root)
  const wasmTypesPath = path.join(root, 'src/adapter/wasm/types.mts')
  if (existsSync(wasmTypesPath)) {
    const wasmTypes = readFileSync(wasmTypesPath, 'utf8')
    checkMemberSetContract({
      source: wasmTypes,
      typeName: 'WasmQueryModule',
      exported: wasmTopLevel,
      ignored: WASM_BUILTIN_MEMBERS,
      code: 'MISSING_WASM_MODULE_EXPORT',
      file: 'src/adapter/wasm/types.mts',
      targetLabel: 'rust/wasm/src/ (#[wasm_bindgen])',
      findings,
    })
    checkMemberSetContract({
      source: wasmTypes,
      typeName: 'WasmSnapshot',
      exported: wasmImpls.get('BrowserSnapshot') ?? new Set(),
      ignored: WASM_BUILTIN_MEMBERS,
      code: 'MISSING_WASM_SNAPSHOT_METHOD',
      file: 'src/adapter/wasm/types.mts',
      targetLabel: 'BrowserSnapshot (#[wasm_bindgen])',
      findings,
    })
    checkMemberSetContract({
      source: wasmTypes,
      typeName: 'WasmSharedSoaBufferHandle',
      exported: wasmImpls.get('SharedSoaBuffer') ?? new Set(),
      ignored: WASM_BUILTIN_MEMBERS,
      code: 'MISSING_WASM_SOA_METHOD',
      file: 'src/adapter/wasm/types.mts',
      targetLabel: 'SharedSoaBuffer (#[wasm_bindgen])',
      findings,
    })
  }

  return createResult({
    command: 'rust:abi:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      napiExportCount: napiExports.size,
      wasmTopLevelCount: wasmTopLevel.size,
      wasmSnapshotMethodCount: wasmImpls.get('BrowserSnapshot')?.size ?? 0,
      wasmSoaMethodCount: wasmImpls.get('SharedSoaBuffer')?.size ?? 0,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Align Rust #[napi]/#[wasm_bindgen] exports with src/adapter/{native,wasm}/types.mts.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:abi:check',
      brief: message`Verify #[napi] and #[wasm_bindgen] exports match TypeScript adapter types.`,
      description: commandMeta.description,
      mutates: false,
    },
    args,
    values =>
      values.dryRun
        ? createResult({
            command: 'rust:abi:check',
            status: 'preview',
            data: {
              nativeTypes: 'src/adapter/native/types.mts',
              wasmTypes: 'src/adapter/wasm/types.mts',
              rustDirs: ['rust/node/src', 'rust/wasm/src'],
            },
            nextAction: 'pnpm run rust:abi:check',
          })
        : checkRustAbi(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
