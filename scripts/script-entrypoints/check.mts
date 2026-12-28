import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message as optiqueMessage } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { stripTypeScriptTypes } from 'node:module'
import { parse } from 'acorn'
import { createResult, type CommandResult } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { normalizePath, REPO_ROOT } from '../lib/paths.mts'

type LooseNode = { type: string; [key: string]: unknown }

export interface ScriptEntrypoint {
  file: string
  packageScripts: string[]
  guarded: boolean
  help: boolean
}

export function walk(node: LooseNode, visit: (node: LooseNode) => void) {
  visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child === 'object' && 'type' in child) {
          walk(child as LooseNode, visit)
        }
      }
    } else if (value && typeof value === 'object' && 'type' in value) {
      walk(value as LooseNode, visit)
    }
  }
}

export function staticName(node: unknown) {
  if (!node || typeof node !== 'object') {
    return undefined
  }
  const value = node as LooseNode
  if (value.type === 'Identifier') {
    return value['name'] as string
  }
  if (value.type === 'Literal') {
    return value['value'] as string
  }
  return undefined
}

export function inspectEntrypointSource(source: string) {
  const ast = parse(stripTypeScriptTypes(source), {
    ecmaVersion: 'latest',
    sourceType: 'module',
  }) as unknown as LooseNode
  let guarded = false
  let help =
    (/\/lib\/cli\/parser\.mts['"]/g.test(source) &&
      /\brun(?:HelpOnly|Forwarding|Setup|Check)?Cli\s*\(/.test(source)) ||
    (/\/lib\/cli\/entrypoint\.mts['"]/g.test(source) &&
      /\b(?:run|execute)StandardEntrypoint\s*\(/.test(source)) ||
    ((source.includes('@optique/core/facade') ||
      source.includes('@optique/run')) &&
      /\bhelp\s*:/.test(source))
  walk(ast, node => {
    if (node.type !== 'CallExpression') {
      return
    }
    const callee = node['callee'] as LooseNode | undefined
    if (staticName(callee) === 'isMainModule') {
      guarded = true
    }
    if (!callee || callee.type !== 'MemberExpression') {
      return
    }
    if (staticName(callee['property']) !== 'includes') {
      return
    }
    const args = node['arguments'] as LooseNode[] | undefined
    const argument = args?.[0]
    if (
      argument?.type === 'Literal' &&
      (argument['value'] === '--help' || argument['value'] === '-h')
    ) {
      help = true
    }
  })
  return { guarded, help }
}

export function unexportedTopLevelFunctions(source: string) {
  const ast = parse(stripTypeScriptTypes(source), {
    ecmaVersion: 'latest',
    sourceType: 'module',
  }) as unknown as LooseNode
  const body = ast['body'] as LooseNode[] | undefined
  return (body ?? []).flatMap(node => {
    if (node.type === 'FunctionDeclaration') {
      const id = node['id'] as LooseNode | undefined
      return [staticName(id) ?? '<anonymous>']
    }
    if (node.type === 'VariableDeclaration') {
      const declarations = node['declarations'] as LooseNode[] | undefined
      return (declarations ?? [])
        .filter(declaration => {
          const init = declaration['init'] as LooseNode | undefined
          return (
            init?.type === 'ArrowFunctionExpression' ||
            init?.type === 'FunctionExpression'
          )
        })
        .map(declaration => {
          const id = declaration['id'] as LooseNode | undefined
          return staticName(id) ?? '<anonymous>'
        })
    }
    return []
  })
}

export function quotedCharacter(command: string, index: number, quote: string) {
  const char = command[index]!
  if (char === quote) {
    return { char: '', index, quote: '' }
  }
  if (char === '\\' && quote === '"') {
    return { char: command[index + 1] || '', index: index + 1, quote }
  }
  return { char, index, quote }
}

export function shellWords(command: string) {
  const words: string[] = []
  let quote = ''
  let word = ''
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote) {
      const consumed = quotedCharacter(command, index, quote)
      word += consumed.char
      quote = consumed.quote
      index = consumed.index
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (/\s|[;&|]/.test(char)) {
      if (word) {
        words.push(word)
      }
      word = ''
    } else {
      word += char
    }
  }
  if (quote) {
    throw new Error('Unclosed quote in package command')
  }
  if (word) {
    words.push(word)
  }
  return words
}

export function runnerTargets(command: string) {
  const words = shellWords(command)
  const targets: string[] = []
  for (let index = 0; index < words.length - 1; index++) {
    if (words[index] !== 'node') {
      continue
    }
    const next = words[index + 1]!
    if (next === 'scripts/run.mts' && words[index + 2]) {
      targets.push(words[index + 2]!)
    } else if (next.startsWith('scripts/') && next.endsWith('.mts')) {
      targets.push(next)
    }
  }
  return targets
}

export function requiresStrictEntrypointContract(_file: string): boolean {
  return true
}

export function scriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      return scriptFiles(file)
    }
    return entry.isFile() && entry.name.endsWith('.mts') ? [file] : []
  })
}

export function recordPackageTarget(
  root: string,
  name: string,
  target: string,
  commands: Map<string, string[]>,
  errors: string[],
) {
  if (!target.endsWith('.mts') || target.startsWith('node_modules/')) {
    return
  }
  const absolute = path.resolve(root, target)
  const relative = normalizePath(path.relative(root, absolute))
  if (relative.startsWith('../') || path.isAbsolute(relative)) {
    errors.push(`${name}: target leaves the repository: ${target}`)
  } else if (!existsSync(absolute)) {
    errors.push(`${name}: target does not exist: ${target}`)
  } else {
    commands.set(relative, [...(commands.get(relative) || []), name])
  }
}

export function guardedFiles(root: string, errors: string[]) {
  const files: string[] = []
  for (const absolute of scriptFiles(path.join(root, 'scripts'))) {
    const relative = normalizePath(path.relative(root, absolute))
    try {
      const source = readFileSync(absolute, 'utf8')
      const privateFunctions = unexportedTopLevelFunctions(source)
      if (privateFunctions.length) {
        errors.push(
          `${relative}: export top-level functions for direct testing: ${privateFunctions.join(', ')}`,
        )
      }
      if (inspectEntrypointSource(source).guarded) {
        files.push(relative)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`${relative}: ${message}`)
    }
  }
  return files
}

export function validateEntrypointContract(
  file: string,
  inspected: { guarded: boolean; help: boolean },
  packageScripts: readonly string[],
  strict: boolean,
  errors: string[],
): void {
  if (!strict) {
    return
  }
  if (packageScripts.length > 0) {
    if (!inspected.guarded) {
      errors.push(
        `${file}: package script target must guard main execution with isMainModule().`,
      )
    }
    if (!inspected.help) {
      errors.push(
        `${file}: package script target must expose structural --help.`,
      )
    }
    return
  }
  if (strict && inspected.guarded && !inspected.help) {
    errors.push(
      `${file}: standalone CLI entrypoint must expose structural --help.`,
    )
  }
}

export function discoverScriptEntrypoints(
  root = REPO_ROOT,
  options: { strict?: boolean | undefined } = {},
) {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as { scripts?: Record<string, string> }
  const commands = new Map<string, string[]>()
  const errors: string[] = []
  for (const [name, command] of Object.entries(manifest.scripts || {})) {
    for (const target of runnerTargets(command)) {
      recordPackageTarget(root, name, target, commands, errors)
    }
  }
  const files = new Set(commands.keys())
  for (const file of guardedFiles(root, errors)) {
    files.add(file)
  }
  const entrypoints: ScriptEntrypoint[] = []
  for (const file of [...files].toSorted((a, b) => a.localeCompare(b))) {
    const inspected = inspectEntrypointSource(
      readFileSync(path.join(root, file), 'utf8'),
    )
    const packageScripts = (commands.get(file) || []).toSorted((a, b) =>
      a.localeCompare(b),
    )
    validateEntrypointContract(
      file,
      inspected,
      packageScripts,
      Boolean(options.strict),
      errors,
    )
    entrypoints.push({
      file,
      packageScripts,
      ...inspected,
    })
  }
  return { entrypoints, errors: errors.toSorted((a, b) => a.localeCompare(b)) }
}

export function checkScriptEntrypointsResult(
  root = REPO_ROOT,
  options: { strict?: boolean | undefined } = {},
): CommandResult {
  const startedAt = performance.now()
  const report = discoverScriptEntrypoints(root, options)
  const findings = report.errors.map(error => {
    const colon = error.indexOf(': ')
    const file = colon > 0 ? error.slice(0, colon) : undefined
    return {
      severity: 'error' as const,
      code: 'SCRIPT_ENTRYPOINT_VIOLATION',
      ...(file ? { file } : {}),
      message: error,
    }
  })
  return createResult({
    command: 'script-entrypoints:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      entrypoints: report.entrypoints.length,
      packageTargets: report.entrypoints.filter(e => e.packageScripts.length)
        .length,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix the script entrypoint contract violations reported above.',
  })
}

export function checkScriptEntrypoints(
  root = REPO_ROOT,
  options: { strict?: boolean | undefined } = {},
) {
  const report = discoverScriptEntrypoints(root, options)
  if (report.errors.length) {
    throw new Error(report.errors.join('\n'))
  }
  return report
}

if (isMainModule(import.meta.url)) {
  const rawArgs = process.argv.slice(2)
  const values = runCli(
    object({
      check: withDefault(flag('--check'), false),
      strict: withDefault(flag('--strict'), false),
      json: withDefault(flag('--json'), false),
    }),
    'script-entrypoints:check',
    rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs,
    {
      brief: optiqueMessage`Inspect repository script entrypoints and their help behavior.`,
    },
  )
  if (values === HELP_SHOWN) {
    process.exitCode = 0
  } else {
    const report = values.check
      ? checkScriptEntrypoints(REPO_ROOT, { strict: values.strict })
      : discoverScriptEntrypoints(REPO_ROOT, { strict: values.strict })
    if (values.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      const packageEntries = report.entrypoints.filter(
        entry => entry.packageScripts.length,
      ).length
      const helpEntries = report.entrypoints.filter(entry => entry.help).length
      console.log(
        `${report.entrypoints.length} entrypoints: ${packageEntries} package targets, ${helpEntries} with structural help.`,
      )
      for (const error of report.errors) {
        console.error(error)
      }
      if (report.errors.length) {
        process.exitCode = 1
      }
    }
  }
}
