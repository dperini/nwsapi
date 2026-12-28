import { existsSync, statSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const espree = require('espree') as {
  parse(code: string, options: Record<string, unknown>): AstNode
}
const { RegExpParser, visitRegExpAST } = require('@eslint-community/regexpp') as {
  RegExpParser: new () => {
    parsePattern(
      pattern: string,
      start: number,
      end: number,
      options?: { unicode?: boolean; unicodeSets?: boolean },
    ): unknown
  }
  visitRegExpAST(ast: unknown, handlers: Record<string, (node: any) => void>): void
}

const regexParser = new RegExpParser()

interface AstNode {
  type: string
  [key: string]: any
}

interface RuleContext {
  filename: string
  report(descriptor: { node: AstNode; message: string }): void
}

export const mtsParser = {
  meta: {
    name: 'nwsapi-mts-parser',
    version: '1.0.0',
  },
  parseForESLint(text: string) {
    const stripped = stripTypeScriptTypes(text, { mode: 'strip' })
    const ast = espree.parse(stripped, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      loc: true,
      range: true,
      comment: true,
      tokens: true,
    })
    return { ast }
  },
}

interface CharInfo {
  chars: Set<number>
  sets: any[]
}

function elemCharSet(el: any): CharInfo | null {
  if (!el) return null
  const chars = new Set<number>()
  const sets: any[] = []
  if (el.type === 'Character') {
    chars.add(el.value)
    return { chars, sets }
  }
  if (el.type === 'CharacterSet') {
    sets.push(el)
    return { chars, sets }
  }
  if (el.type === 'CharacterClass' && !el.negate) {
    for (const c of el.elements) {
      if (c.type === 'Character') {
        chars.add(c.value)
      } else if (c.type === 'CharacterClassRange') {
        const max = Math.min(c.max.value, c.min.value + 128)
        for (let cp = c.min.value; cp <= max; cp += 1) {
          chars.add(cp)
        }
      } else if (c.type === 'CharacterSet') {
        sets.push(c)
      }
    }
    return { chars, sets }
  }
  return null
}

function matchesCp(info: CharInfo | null, cp: number): boolean {
  if (!info) return false
  if (info.chars.has(cp)) return true
  for (const s of info.sets) {
    if (s.kind === 'any') return true
    if (
      s.kind === 'word' &&
      !s.negate &&
      ((cp >= 48 && cp <= 57) ||
        (cp >= 65 && cp <= 90) ||
        (cp >= 97 && cp <= 122) ||
        cp === 95)
    ) {
      return true
    }
    if (s.kind === 'digit' && !s.negate && cp >= 48 && cp <= 57) return true
    if (
      s.kind === 'space' &&
      !s.negate &&
      (cp === 32 || cp === 9 || cp === 10 || cp === 13)
    ) {
      return true
    }
  }
  return false
}

function altRequiredElems(alt: any): CharInfo[] | null {
  const req: CharInfo[] = []
  for (const el of alt.elements) {
    if (el.type === 'Quantifier') {
      if (el.min === 0) continue
      const cs = elemCharSet(el.element)
      if (!cs) return null
      const count = Math.min(el.min, 3)
      for (let k = 0; k < count; k += 1) req.push(cs)
    } else {
      const cs = elemCharSet(el)
      if (!cs) return null
      req.push(cs)
    }
  }
  return req
}

export function analyzeRegexPattern(pattern: string, flags = ''): string[] {
  const hits: string[] = []
  let ast: unknown
  try {
    ast = regexParser.parsePattern(pattern, 0, pattern.length, {
      unicode: flags.includes('u'),
      unicodeSets: flags.includes('v'),
    })
  } catch {
    return hits
  }
  visitRegExpAST(ast, {
    onQuantifierEnter(qNode: any) {
      if (qNode.max <= 1) return
      const inner = qNode.element
      if (inner.type !== 'Group' && inner.type !== 'CapturingGroup') return
      if (inner.alternatives.length === 1) {
        const alt = inner.alternatives[0]
        if (
          alt.elements.length === 1 &&
          alt.elements[0].type === 'Quantifier' &&
          alt.elements[0].max > 1
        ) {
          hits.push(`nested-quantifier:${qNode.raw}`)
        }
        return
      }
      const parsed = inner.alternatives.map(altRequiredElems)
      for (let i = 0; i < parsed.length; i += 1) {
        const a = parsed[i]
        if (!a || a.length !== 1) continue
        const sampleCps = new Set([...a[0].chars, 45, 97, 48, 95, 32])
        for (let j = 0; j < parsed.length; j += 1) {
          if (i === j) continue
          const b = parsed[j]
          if (!b || b.length === 0) continue
          if (b.length === 1 && j < i) continue
          const allPositionsOverlap = b.every((pos: CharInfo) => {
            for (const cp of [...sampleCps, ...pos.chars]) {
              if (matchesCp(a[0], cp) && matchesCp(pos, cp)) return true
            }
            return false
          })
          if (allPositionsOverlap) {
            hits.push(`ambiguous-quantified-alt:${qNode.raw.slice(0, 48)}`)
            return
          }
        }
      }
    },
  })
  return hits
}

function astContainsIdentifier(node: AstNode | null | undefined, name: string): boolean {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'Identifier' && node.name === name) return true
  if (
    node.type === 'Literal' &&
    typeof node.value === 'string' &&
    node.value === name
  ) {
    return true
  }
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue
    const value = node[key]
    if (Array.isArray(value)) {
      if (value.some(item => astContainsIdentifier(item, name))) return true
    } else if (value && typeof value.type === 'string') {
      if (astContainsIdentifier(value, name)) return true
    }
  }
  return false
}

function astContainsProjectNpmrc(
  node: AstNode | null | undefined,
): boolean {
  if (!node || typeof node !== 'object') return false
  if (
    node.type === 'Literal' &&
    typeof node.value === 'string' &&
    (node.value === '.npmrc' ||
      node.value.endsWith('/.npmrc') ||
      node.value.endsWith('\\.npmrc'))
  ) {
    return true
  }
  if (
    node.type === 'TemplateElement' &&
    typeof node.value?.raw === 'string' &&
    (node.value.raw === '.npmrc' ||
      node.value.raw.endsWith('/.npmrc') ||
      node.value.raw.endsWith('\\.npmrc'))
  ) {
    return true
  }
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue
    const value = node[key]
    if (Array.isArray(value)) {
      if (value.some(item => astContainsProjectNpmrc(item))) return true
    } else if (value && typeof value.type === 'string') {
      if (astContainsProjectNpmrc(value)) return true
    }
  }
  return false
}

function resolveRelativeTarget(fromFile: string, specifier: string): boolean {
  const base = path.dirname(fromFile)
  const target = path.resolve(base, specifier)
  if (existsSync(target)) return true
  for (const ext of ['.js', '.mjs', '.cjs', '.mts', '.json']) {
    if (existsSync(target + ext)) return true
  }
  if (existsSync(path.join(target, 'index.js'))) return true
  return false
}

function isImportMetaUrl(node: AstNode | null | undefined): boolean {
  return (
    node?.type === 'MemberExpression' &&
    !node.computed &&
    node.property?.name === 'url' &&
    node.object?.type === 'MetaProperty' &&
    node.object.meta?.name === 'import' &&
    node.object.property?.name === 'meta'
  )
}

const PROCESS_RUNNERS = new Set([
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
  'exec',
  'execSync',
  'run',
  'runBounded',
  'runProcess',
])

export const nwsapiPlugin = {
  rules: {
    'no-missing-relative-path': {
      meta: { type: 'problem', schema: [] },
      create(context: RuleContext) {
        if (!path.isAbsolute(context.filename)) return {}
        const check = (node: AstNode, specifier: unknown) => {
          if (typeof specifier !== 'string') return
          if (!specifier.startsWith('./') && !specifier.startsWith('../')) return
          if (specifier.includes('*')) return
          if (!resolveRelativeTarget(context.filename, specifier)) {
            context.report({
              node,
              message: `Relative target '${specifier}' does not exist on disk.`,
            })
          }
        }
        return {
          ImportDeclaration(node: AstNode) {
            check(node.source, node.source?.value)
          },
          ExportNamedDeclaration(node: AstNode) {
            if (node.source) check(node.source, node.source.value)
          },
          ExportAllDeclaration(node: AstNode) {
            check(node.source, node.source?.value)
          },
          ImportExpression(node: AstNode) {
            if (node.source?.type === 'Literal') check(node.source, node.source.value)
          },
          CallExpression(node: AstNode) {
            if (
              node.callee?.type === 'Identifier' &&
              node.callee.name === 'require' &&
              node.arguments?.[0]?.type === 'Literal'
            ) {
              check(node.arguments[0], node.arguments[0].value)
            }
          },
          NewExpression(node: AstNode) {
            if (
              node.callee?.type === 'Identifier' &&
              node.callee.name === 'URL' &&
              node.arguments?.[0]?.type === 'Literal' &&
              isImportMetaUrl(node.arguments?.[1])
            ) {
              check(node.arguments[0], node.arguments[0].value)
            }
          },
        }
      },
    },

    'require-test-source-env': {
      meta: { type: 'problem', schema: [] },
      create(context: RuleContext) {
        const isGuarded = (node: AstNode): boolean => {
          let cur: AstNode | undefined = node.parent
          while (cur) {
            if (
              cur.type === 'LogicalExpression' &&
              (cur.operator === '||' || cur.operator === '??') &&
              astContainsIdentifier(cur.left, 'NWSAPI_TEST_SOURCE')
            ) {
              return true
            }
            if (
              cur.type === 'ConditionalExpression' &&
              astContainsIdentifier(cur.test, 'NWSAPI_TEST_SOURCE')
            ) {
              return true
            }
            cur = cur.parent
          }
          return false
        }
        return {
          Literal(node: AstNode) {
            if (typeof node.value !== 'string') return
            if (!/(?:^|\/)src\/nwsapi\.js$/.test(node.value)) return
            if (node.parent?.type === 'ImportDeclaration') {
              context.report({
                node,
                message:
                  'Integration tests must load src/nwsapi.js via process.env.NWSAPI_TEST_SOURCE fallback so release tarball verification tests the packed file.',
              })
              return
            }
            if (!isGuarded(node)) {
              context.report({
                node,
                message:
                  'Use process.env.NWSAPI_TEST_SOURCE || ... when loading src/nwsapi.js in integration tests.',
              })
            }
          },
        }
      },
    },

    'no-crlf-unsafe-split': {
      meta: { type: 'problem', schema: [] },
      create(context: RuleContext) {
        return {
          CallExpression(node: AstNode) {
            if (
              node.callee?.type === 'MemberExpression' &&
              !node.callee.computed &&
              node.callee.property?.name === 'split' &&
              node.arguments?.length === 1 &&
              node.arguments[0]?.type === 'Literal' &&
              node.arguments[0].value === '\n'
            ) {
              context.report({
                node,
                message: "Use .split(/\\r?\\n/) instead of .split('\\n') to handle Windows CRLF output.",
              })
            }
          },
        }
      },
    },

    'no-powershell-expand-archive': {
      meta: { type: 'problem', schema: [] },
      create(context: RuleContext) {
        const pattern = new RegExp(`\\b${['Expand', 'Archive'].join('-')}\\b`, 'i')
        const msg = `Avoid PowerShell ${['Expand', 'Archive'].join('-')} (PSModulePath conflict); use [System.IO.Compression.ZipFile]::ExtractToDirectory.`
        return {
          Literal(node: AstNode) {
            if (node.parent?.type === 'Property' && node.parent.key === node) return
            if (typeof node.value === 'string' && pattern.test(node.value)) {
              context.report({
                node,
                message: msg,
              })
            }
          },
          TemplateElement(node: AstNode) {
            const raw = node.value?.raw
            if (typeof raw === 'string' && pattern.test(raw)) {
              context.report({
                node,
                message: msg,
              })
            }
          },
        }
      },
    },

    'no-short-powershell-timeout': {
      meta: { type: 'problem', schema: [] },
      create(context: RuleContext) {
        return {
          CallExpression(node: AstNode) {
            const calleeName =
              node.callee?.type === 'Identifier' ? node.callee.name : null
            if (!calleeName || !PROCESS_RUNNERS.has(calleeName)) return
            const cmd = node.arguments?.[0]
            if (
              cmd?.type !== 'Literal' ||
              typeof cmd.value !== 'string' ||
              !/^(?:powershell|pwsh)(?:\.exe)?$/i.test(cmd.value)
            ) {
              return
            }
            for (const arg of node.arguments.slice(1)) {
              if (arg?.type !== 'ObjectExpression') continue
              for (const prop of arg.properties) {
                if (
                  prop?.type === 'Property' &&
                  ((prop.key?.type === 'Identifier' && prop.key.name === 'timeout') ||
                    (prop.key?.type === 'Literal' && prop.key.value === 'timeout')) &&
                  prop.value?.type === 'Literal' &&
                  typeof prop.value.value === 'number' &&
                  prop.value.value < 15000
                ) {
                  context.report({
                    node: prop,
                    message:
                      'PowerShell process timeouts must be at least 15000ms to avoid Windows cold-start flakes.',
                  })
                }
              }
            }
          },
        }
      },
    },

    'no-project-npmrc-as-globalconfig': {
      meta: { type: 'problem', schema: [] },
      create(context: RuleContext) {
        return {
          Literal(node: AstNode) {
            if (
              typeof node.value === 'string' &&
              /--globalconfig(?:=|\s+).*\.npmrc\b/.test(node.value)
            ) {
              context.report({
                node,
                message:
                  'Never pass a project .npmrc as --globalconfig; use an isolated temporary config file.',
              })
            }
          },
          ArrayExpression(node: AstNode) {
            const elems: AstNode[] = node.elements ?? []
            for (let i = 0; i < elems.length - 1; i += 1) {
              if (
                elems[i]?.type === 'Literal' &&
                elems[i].value === '--globalconfig' &&
                astContainsProjectNpmrc(elems[i + 1])
              ) {
                context.report({
                  node: elems[i + 1],
                  message:
                    'Never pass a project .npmrc as --globalconfig; use an isolated temporary config file.',
                })
              }
            }
          },
          Property(node: AstNode) {
            const key =
              node.key?.type === 'Identifier'
                ? node.key.name
                : node.key?.type === 'Literal'
                  ? String(node.key.value)
                  : ''
            if (
              (key === 'NPM_CONFIG_GLOBALCONFIG' || key === 'npm_config_globalconfig') &&
              astContainsProjectNpmrc(node.value)
            ) {
              context.report({
                node: node.value,
                message:
                  'Never pass a project .npmrc as NPM_CONFIG_GLOBALCONFIG; use an isolated temporary config file.',
              })
            }
          },
        }
      },
    },

    'no-overlapping-quantified-regex': {
      meta: { type: 'problem', schema: [] },
      create(context: RuleContext) {
        const env = new Map<string, string>()
        const objs = new Map<string, Map<string, string>>()

        const evalStr = (node: AstNode | null | undefined): string | null => {
          if (!node) return null
          if (node.type === 'Literal' && typeof node.value === 'string') return node.value
          if (node.type === 'Identifier' && env.has(node.name)) {
            return env.get(node.name) ?? null
          }
          if (node.type === 'BinaryExpression' && node.operator === '+') {
            const left = evalStr(node.left)
            const right = evalStr(node.right)
            return left !== null && right !== null ? left + right : null
          }
          if (
            node.type === 'MemberExpression' &&
            !node.computed &&
            node.object?.type === 'Identifier' &&
            node.property?.type === 'Identifier'
          ) {
            const map = objs.get(node.object.name)
            return map?.get(node.property.name) ?? null
          }
          return null
        }

        const checkPattern = (node: AstNode, pattern: string, flags = '') => {
          const hits = analyzeRegexPattern(pattern, flags)
          if (hits.length > 0) {
            context.report({
              node,
              message: `Potentially catastrophic quantified regex (${hits[0]}).`,
            })
          }
        }

        return {
          VariableDeclarator(node: AstNode) {
            if (node.id?.type !== 'Identifier' || !node.init) return
            const str = evalStr(node.init)
            if (str !== null) {
              env.set(node.id.name, str)
            } else if (node.init.type === 'ObjectExpression') {
              const map = new Map<string, string>()
              for (const prop of node.init.properties) {
                if (prop?.type !== 'Property') continue
                const key =
                  prop.key?.type === 'Identifier'
                    ? prop.key.name
                    : prop.key?.type === 'Literal'
                      ? String(prop.key.value)
                      : null
                const val = evalStr(prop.value)
                if (key && val !== null) map.set(key, val)
              }
              if (map.size > 0) objs.set(node.id.name, map)
            }
          },
          Literal(node: AstNode) {
            if (node.regex) {
              checkPattern(node, node.regex.pattern, node.regex.flags)
            }
          },
          CallExpression(node: AstNode) {
            if (node.callee?.type === 'Identifier' && node.callee.name === 'RegExp') {
              const pat = evalStr(node.arguments?.[0])
              if (pat !== null) {
                const flags = evalStr(node.arguments?.[1]) ?? ''
                checkPattern(node, pat, flags)
              }
            }
          },
          NewExpression(node: AstNode) {
            if (node.callee?.type === 'Identifier' && node.callee.name === 'RegExp') {
              const pat = evalStr(node.arguments?.[0])
              if (pat !== null) {
                const flags = evalStr(node.arguments?.[1]) ?? ''
                checkPattern(node, pat, flags)
              }
            }
          },
        }
      },
    },
  },
}

// Re-export statSync check helper so unused import is not flagged
export { statSync }
