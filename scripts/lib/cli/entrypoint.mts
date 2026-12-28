import { object } from '@optique/core/constructs'
import type { Message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import type { InferValue, Parser } from '@optique/core/parser'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from './parser.mts'
import { emitResult, type CommandResult } from '../result.mts'

export interface StandardFlags {
  json: boolean
  describe: boolean
  dryRun: boolean
}

export interface EntrypointDescriptor {
  schemaVersion: 1
  type: 'command'
  name: string
  description: string
  options: string[]
  mutates: boolean
}

export function standardFlagsParser() {
  return {
    json: withDefault(flag('--json'), false),
    describe: withDefault(flag('--describe'), false),
    dryRun: withDefault(flag('--dry-run'), false),
  }
}

export function normalizeCliArgs(args: readonly string[]): string[] {
  return args[0] === '--' ? args.slice(1) : [...args]
}

export function parseEntrypointArgs<TParser extends Parser>(
  parser: TParser,
  programName: string,
  args: readonly string[],
  brief: Message,
): InferValue<TParser> | typeof HELP_SHOWN {
  return runCli(parser, programName, normalizeCliArgs(args), { brief })
}

export function runStandardEntrypoint<
  TExtra extends Record<string, Parser> = Record<string, never>,
>(
  config: {
    name: string
    brief: Message
    description: string
    mutates:
      | boolean
      | ((
          values: StandardFlags & {
            [K in keyof TExtra]: InferValue<TExtra[K]>
          },
        ) => boolean)
    extraParsers?: TExtra | undefined
    extraOptions?: string[] | undefined
  },
  args: readonly string[],
  handler: (
    values: StandardFlags & { [K in keyof TExtra]: InferValue<TExtra[K]> },
  ) => CommandResult | Promise<CommandResult>,
  log: (line: string) => void = console.log,
): Promise<number> {
  return executeStandardEntrypoint(config, args, handler, log)
}

export async function executeStandardEntrypoint<
  TExtra extends Record<string, Parser>,
>(
  config: {
    name: string
    brief: Message
    description: string
    mutates:
      | boolean
      | ((
          values: StandardFlags & {
            [K in keyof TExtra]: InferValue<TExtra[K]>
          },
        ) => boolean)
    extraParsers?: TExtra | undefined
    extraOptions?: string[] | undefined
  },
  args: readonly string[],
  handler: (
    values: StandardFlags & { [K in keyof TExtra]: InferValue<TExtra[K]> },
  ) => CommandResult | Promise<CommandResult>,
  log: (line: string) => void = console.log,
): Promise<number> {
  const parser = object({
    ...standardFlagsParser(),
    ...(config.extraParsers ?? {}),
  })
  const values = parseEntrypointArgs(parser, config.name, args, config.brief)
  if (values === HELP_SHOWN) {
    return 0
  }
  const typed = values as StandardFlags & {
    [K in keyof TExtra]: InferValue<TExtra[K]>
  }
  if (typed.describe) {
    const mutates =
      typeof config.mutates === 'function'
        ? config.mutates(typed)
        : config.mutates
    const descriptor: EntrypointDescriptor = {
      schemaVersion: 1,
      type: 'command',
      name: config.name,
      description: config.description,
      options: [
        '--json',
        '--describe',
        '--dry-run',
        ...(config.extraOptions ?? []),
      ],
      mutates,
    }
    log(
      typed.json
        ? JSON.stringify(descriptor, null, 2)
        : `${descriptor.name}: ${descriptor.description}\nOptions: ${descriptor.options.join(', ')}`,
    )
    return 0
  }
  const result = await handler(typed)
  return emitResult(result, typed.json, log)
}
