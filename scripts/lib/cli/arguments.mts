import { parseArgs as parseNodeArgs } from 'node:util'
import type { object as optiqueObject } from '@optique/core/constructs'
import type { runParserSync as optiqueRunParserSync } from '@optique/core/facade'
import type {
  multiple as optiqueMultiple,
  optional as optiqueOptional,
  withDefault as optiqueWithDefault,
} from '@optique/core/modifiers'
import type { Parser } from '@optique/core/parser'
import type {
  argument as optiqueArgument,
  flag as optiqueFlag,
  option as optiqueOption,
  passThrough as optiquePassThrough,
} from '@optique/core/primitives'
import type { OptionName } from '@optique/core/usage'
import type { string as optiqueString } from '@optique/core/valueparser'

interface OptiqueModules {
  object: typeof optiqueObject
  runParserSync: typeof optiqueRunParserSync
  multiple: typeof optiqueMultiple
  optional: typeof optiqueOptional
  withDefault: typeof optiqueWithDefault
  argument: typeof optiqueArgument
  flag: typeof optiqueFlag
  option: typeof optiqueOption
  passThrough: typeof optiquePassThrough
  string: typeof optiqueString
}

let optique: OptiqueModules | undefined
try {
  const [constructs, facade, modifiers, primitives, valueparser] =
    await Promise.all([
      import('@optique/core/constructs'),
      import('@optique/core/facade'),
      import('@optique/core/modifiers'),
      import('@optique/core/primitives'),
      import('@optique/core/valueparser'),
    ])
  optique = {
    object: constructs.object,
    runParserSync: facade.runParserSync,
    multiple: modifiers.multiple,
    optional: modifiers.optional,
    withDefault: modifiers.withDefault,
    argument: primitives.argument,
    flag: primitives.flag,
    option: primitives.option,
    passThrough: primitives.passThrough,
    string: valueparser.string,
  }
} catch {
  // Zero-dependency fallback before node_modules is installed.
}

interface OptionDefinition {
  type: 'boolean' | 'string'
  short?: string
  multiple?: boolean
  default?: boolean | string | undefined
}

type ParsedOptionValue<T extends OptionDefinition> = T extends {
  multiple: true
}
  ? T['type'] extends 'boolean'
    ? boolean[]
    : string[]
  : T['type'] extends 'boolean'
    ? T extends { default: boolean }
      ? boolean
      : boolean | undefined
    : T extends { default: string }
      ? string
      : string | undefined

type ParsedValues<TOptions extends Record<string, OptionDefinition>> = {
  [Key in keyof TOptions]: ParsedOptionValue<TOptions[Key]>
}

interface ParseOptions<
  TOptions extends Record<string, OptionDefinition> = Record<
    string,
    OptionDefinition
  >,
> {
  args?: readonly string[]
  options?: TOptions
  allowPositionals?: boolean
  strict?: boolean
}

export function parseCliArgsFallback<
  const TOptions extends Record<string, OptionDefinition>,
>(
  args: readonly string[],
  options: TOptions,
  allowPositionals: boolean | undefined,
  strict: boolean,
) {
  const nodeOptions: Record<
    string,
    {
      type: 'boolean' | 'string'
      short?: string
      multiple?: boolean
      default?: boolean | string
    }
  > = {}
  for (const [name, definition] of Object.entries(options)) {
    nodeOptions[name] = {
      type: definition.type,
      ...(definition.short ? { short: definition.short } : {}),
      ...(definition.multiple ? { multiple: true } : {}),
      ...(definition.default !== undefined
        ? { default: definition.default }
        : {}),
    }
  }
  const parsed = parseNodeArgs({
    args: [...args],
    options: nodeOptions,
    allowPositionals: Boolean(allowPositionals),
    strict,
  })
  return {
    values: parsed.values as ParsedValues<TOptions>,
    positionals: parsed.positionals,
  }
}

/**
 * Optique-backed adapter for commands that still use the node:util schema
 * shape. Falls back to node:util parseArgs before node_modules is installed
 * so discovery and bootstrap stay usable on a fresh clone.
 */
export function parseCliArgs<
  const TOptions extends Record<string, OptionDefinition>,
>(
  {
    args = process.argv.slice(2),
    options = {} as TOptions,
    allowPositionals,
    strict = true,
  }: ParseOptions<TOptions>,
  programName = 'nwsapi',
) {
  if (!optique) {
    return parseCliArgsFallback(args, options, allowPositionals, strict)
  }

  const fields: Record<string, Parser> = {}
  for (const [name, definition] of Object.entries(options)) {
    const names = (
      definition.short ? [`-${definition.short}`, `--${name}`] : [`--${name}`]
    ) as [OptionName, ...OptionName[]]
    let parser: Parser =
      definition.type === 'boolean'
        ? (optique.flag(...names) as Parser)
        : (optique.option(...names, optique.string()) as Parser)
    if (definition.multiple) {
      parser = optique.multiple(parser) as Parser
    } else if (definition.default !== undefined) {
      parser = optique.withDefault(parser, definition.default) as Parser
    } else {
      parser = optique.optional(parser) as Parser
    }
    fields[name] = parser as Parser
  }
  if (allowPositionals) {
    fields['__positionals'] = optique.multiple(
      optique.argument(optique.string()),
    ) as Parser
  }
  if (!strict) {
    fields['__remaining'] = optique.passThrough({ format: 'greedy' }) as Parser
  }
  const parser = optique.object(fields)
  const parsed = optique.runParserSync(parser, programName, args, {
    completion: { option: true },
  }) as Record<string, unknown>
  const positionals = (parsed['__positionals'] ?? []) as string[]
  const values = { ...parsed }
  delete values['__positionals']
  delete values['__remaining']
  return { values: values as ParsedValues<TOptions>, positionals }
}
