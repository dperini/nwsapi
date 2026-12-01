import { rm } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs as parseNodeArgs } from 'node:util'
import { REPO_ROOT } from './lib/paths.mts'
import { isMainModule } from './lib/run-node.mts'

export const scopes = {
  outputs: ['dist', 'coverage', 'playwright-report', 'test-results', '.tmp'],
  dependencies: ['node_modules'],
  tools: [
    '.cache/bin',
    '.cache/external-tools',
    '.cache/mise',
    '.cache/setup-progress.json',
  ],
} as const

type Scope = keyof typeof scopes

interface CleanArgs {
  scope: Scope
  apply: boolean
  dryRun: boolean
  json: boolean
  describe: boolean
}

const FALLBACK_HELP: unique symbol = Symbol('clean help shown')

export async function parseCleanArgs(
  args: string[],
  log: (text: string) => void,
): Promise<CleanArgs | symbol> {
  const normalized = args.filter(arg => arg !== '--')
  try {
    const [
      { object },
      { message },
      { withDefault },
      { flag, option },
      { choice },
      { HELP_SHOWN, runCli },
    ] = await Promise.all([
      import('@optique/core/constructs'),
      import('@optique/core/message'),
      import('@optique/core/modifiers'),
      import('@optique/core/primitives'),
      import('@optique/core/valueparser'),
      import('./lib/cli/parser.mts'),
    ])
    const parser = object({
      scope: withDefault(
        option('--scope', choice(['outputs', 'dependencies', 'tools'])),
        'outputs',
      ),
      apply: withDefault(flag('--apply'), false),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
      describe: withDefault(flag('--describe'), false),
    })
    const values = runCli(parser, 'clean', normalized, {
      brief: message`Remove generated outputs or preview a dependency/tool reset.`,
      showDefault: true,
    })
    return values === HELP_SHOWN ? HELP_SHOWN : values
  } catch {
    const parsed = parseNodeArgs({
      args: normalized,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        scope: { type: 'string', default: 'outputs' },
        apply: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        describe: { type: 'boolean', default: false },
      },
      strict: true,
    }).values
    if (parsed.help) {
      log(
        'Usage: node scripts/repo/clean.mts [--scope outputs|dependencies|tools] [--apply] [--dry-run] [--json] [--describe]',
      )
      return FALLBACK_HELP
    }
    if (
      parsed.scope !== 'outputs' &&
      parsed.scope !== 'dependencies' &&
      parsed.scope !== 'tools'
    ) {
      throw new Error(
        `Invalid scope ${JSON.stringify(parsed.scope)}. Expected outputs, dependencies, or tools.`,
      )
    }
    return {
      scope: parsed.scope,
      apply: parsed.apply,
      dryRun: parsed['dry-run'],
      json: parsed.json,
      describe: parsed.describe,
    }
  }
}

export function cleanPlan(scope: Scope, root = REPO_ROOT) {
  return {
    schemaVersion: 1,
    type: 'preview',
    command: 'clean',
    scope,
    root,
    changes: scopes[scope].map(file => path.join(root, file)),
  }
}

export function describeClean() {
  return {
    schemaVersion: 1,
    type: 'command',
    name: 'clean',
    description: 'Remove generated outputs or preview a dependency/tool reset.',
    options: ['--json', '--describe', '--dry-run', '--scope', '--apply'],
    scopes: Object.keys(scopes),
    mutates: true,
  }
}

export async function main(
  args = process.argv.slice(2),
  log = console.log,
  root = REPO_ROOT,
) {
  const values = await parseCleanArgs(args, log)
  if (typeof values === 'symbol') {
    return
  }
  if (values.describe) {
    const description = describeClean()
    log(
      values.json
        ? JSON.stringify(description)
        : `${description.name}: ${description.description}\nScopes: ${description.scopes.join(', ')}.`,
    )
    return
  }
  const scope: Scope = values.scope
  const preview = values.dryRun || (scope !== 'outputs' && !values.apply)
  const plan = cleanPlan(scope, root)
  if (preview) {
    log(values.json ? JSON.stringify(plan) : formatCleanPlan(plan))
    return
  }
  for (const file of scopes[scope]) {
    await rm(path.join(root, file), { force: true, recursive: true })
  }
  log(
    values.json
      ? JSON.stringify({ ...plan, type: 'result', status: 'completed' })
      : scope === 'outputs'
        ? 'Cleanup complete. Next: npm run build'
        : 'Reset complete. Next: npm run go',
  )
}

export function formatCleanPlan(plan: ReturnType<typeof cleanPlan>) {
  return [
    `Would remove from ${plan.root}:`,
    ...plan.changes.map(file => `  ${path.relative(plan.root, file)}`),
  ].join('\n')
}

if (isMainModule(import.meta.url)) {
  await main()
}
