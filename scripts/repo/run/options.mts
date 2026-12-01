import type { runCli as OptiqueRunCli } from '../lib/cli/parser.mts'

export const RUN_HELP = `Usage: node scripts/repo/run.mts <entry> [arguments]

Runs a repository script with the repository root as its working directory.
Arguments after <entry> are forwarded unchanged. Node entries use the current
Node executable and the repository compile cache.

Examples:
  node scripts/repo/run.mts scripts/repo/test.mts --help
  node scripts/repo/run.mts scripts/repo/test.mts unit --reporter=verbose

-h, --help  Show runner help. Put help after <entry> to show that script's help.`

let optiqueRun:
  | {
      runCli: typeof OptiqueRunCli
      entryParser: unknown
      controlsParser: unknown
    }
  | undefined

try {
  const [
    { object },
    { optional, withDefault },
    { argument, flag },
    { runCli },
    { string },
  ] = await Promise.all([
    import('@optique/core/constructs'),
    import('@optique/core/modifiers'),
    import('@optique/core/primitives'),
    import('../lib/cli/parser.mts'),
    import('@optique/core/valueparser'),
  ])
  optiqueRun = {
    runCli,
    entryParser: object({ entry: optional(argument(string())) }),
    controlsParser: object({
      json: withDefault(flag('--json'), false),
      describe: withDefault(flag('--describe'), false),
      dryRun: withDefault(flag('--dry-run'), false),
    }),
  }
} catch {
  // Zero-dependency fallback before node_modules is installed.
}

export function parseEntryValue(args: string[]) {
  if (!optiqueRun) {
    return { help: false as const, entry: args[0] }
  }
  const parsedEntry = optiqueRun.runCli(
    optiqueRun.entryParser as Parameters<typeof optiqueRun.runCli>[0],
    'nwsapi-run',
    args.slice(0, 1),
  ) as { entry?: string } | symbol
  if (typeof parsedEntry === 'symbol') {
    return { help: true as const, entry: undefined }
  }
  return { help: false as const, entry: parsedEntry.entry }
}

export function parseControlValues(controlArgs: string[]) {
  if (!optiqueRun) {
    return {
      help: false as const,
      json: controlArgs.includes('--json'),
      describe: controlArgs.includes('--describe'),
      dryRun: controlArgs.includes('--dry-run'),
    }
  }
  const values = optiqueRun.runCli(
    optiqueRun.controlsParser as Parameters<typeof optiqueRun.runCli>[0],
    'nwsapi-run',
    controlArgs,
  ) as { json: boolean; describe: boolean; dryRun: boolean } | symbol
  if (typeof values === 'symbol') {
    return { help: true as const, json: false, describe: false, dryRun: false }
  }
  return { help: false as const, ...values }
}

export function parseRunArgs(args: string[]) {
  if (args[0] === '--help' || args[0] === '-h') {
    if (args.length > 1) {
      throw new Error('Runner help does not accept positional arguments.')
    }
    return { help: true as const }
  }
  const parsedEntry = parseEntryValue(args)
  if (parsedEntry.help) {
    return { help: true as const }
  }
  const { entry } = parsedEntry
  if (!entry) {
    throw new Error('Missing <entry>. Run with --help for usage and examples.')
  }
  if (entry.startsWith('-')) {
    throw new Error(
      `Expected <entry> before ${JSON.stringify(entry)}. Put runner flags after the entry to forward them.`,
    )
  }
  const controlArgs: string[] = []
  const forwarded: string[] = []
  let endOfOptions = false
  for (const arg of args.slice(1)) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true
      forwarded.push(arg)
    } else if (
      !endOfOptions &&
      ['--json', '--describe', '--dry-run'].includes(arg)
    ) {
      controlArgs.push(arg)
    } else {
      forwarded.push(arg)
    }
  }
  const values = parseControlValues(controlArgs)
  if (values.help) {
    return { help: true as const }
  }
  if (values.describe && values.dryRun) {
    throw new Error('Choose --describe or --dry-run.')
  }
  return {
    args: [...forwarded],
    entry,
    help: false as const,
    json: values.json,
    describe: values.describe,
    dryRun: values.dryRun,
  }
}
