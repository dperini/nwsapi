import path from 'node:path'
import { parseArgs as parseNodeArgs } from 'node:util'
import type { runParserSync as OptiqueRunParserSync } from '@optique/core/facade'
import type { message as OptiqueMessage } from '@optique/core/message'
import { isMainModule } from '../lib/run-node.mts'
import { executeManaged, setupNotice } from './manager.mts'
import type { ManagedRun } from './manager.mts'
import { setupTools } from './tools.mts'
import { buildReadiness, buildRequiredFiles } from './build.mts'
import {
  REPO_ROOT,
  DEVELOPER_MENU_COMMAND,
  normalizePath,
} from '../lib/paths.mts'
import {
  managedNodeEntry,
  toolDirectory,
  toolPlan,
  toolPlatform,
  toolVersions,
} from '../external-tools.mts'
import manifest from '../../../.config/external-tools.json' with { type: 'json' }
import { recordSetupProgress } from './progress.mts'
import type { VoiceOverChoice, VoiceOverOptions } from './voiceover/run.mts'
import { bootstrapNodeIssue } from './node-version.mts'

const HELP_SHOWN: unique symbol = Symbol('Optique help shown')

const TOOL_NAMES = ['nub', 'pnpm', 'npm', 'sfw', 'mise'] as const

interface BootstrapOptions {
  voiceover: boolean
  'dry-run': boolean
  json: boolean
  describe: boolean
}

let optiqueBootstrap:
  | {
      runParserSync: typeof OptiqueRunParserSync
      message: typeof OptiqueMessage
      parser: unknown
    }
  | undefined

try {
  const [
    { object },
    { withDefault },
    { flag },
    { runParserSync },
    { message },
  ] = await Promise.all([
    import('@optique/core/constructs'),
    import('@optique/core/modifiers'),
    import('@optique/core/primitives'),
    import('@optique/core/facade'),
    import('@optique/core/message'),
  ])
  optiqueBootstrap = {
    runParserSync,
    message,
    parser: object({
      voiceover: withDefault(
        flag('--voiceover', {
          description: message`Opt in to optional macOS VoiceOver setup.`,
        }),
        false,
      ),
      'dry-run': withDefault(
        flag('--dry-run', {
          description: message`List planned stages and paths without changes.`,
        }),
        false,
      ),
      json: withDefault(
        flag('--json', {
          description: message`Return a machine-readable result.`,
        }),
        false,
      ),
      describe: withDefault(
        flag('--describe', {
          description: message`Describe this command without setup.`,
        }),
        false,
      ),
    }),
  }
} catch {
  // Zero-dependency fallback before node_modules is installed.
}

export async function defaultSetupVoiceOver(options: VoiceOverOptions) {
  try {
    const { setupVoiceOver } = await import('./voiceover/run.mts')
    return await setupVoiceOver(options)
  } catch {
    return { status: 0, signal: null }
  }
}

export function bootstrapPlan(root = REPO_ROOT, platform = process.platform) {
  const bin = path.join(root, '.cache/bin')
  const cache = path.join(root, '.cache/external-tools')
  const platformName = toolPlatform(platform)
  const jouet = manifest.tools.jouet?.platforms[
    platformName as keyof typeof manifest.tools.jouet.platforms
  ]
    ? toolPlan('jouet', platformName)
    : undefined
  const targets = [
    ...TOOL_NAMES.flatMap(name => {
      const plan = toolPlan(name, platformName)
      return [
        path.relative(root, toolDirectory(plan, cache)),
        path.relative(
          root,
          path.join(bin, `${name}${platform === 'win32' ? '.cmd' : ''}`),
        ),
      ]
    }),
    ...(jouet
      ? [
          path.relative(root, toolDirectory(jouet, cache)),
          path.relative(
            root,
            path.join(bin, `jouet${platform === 'win32' ? '.cmd' : ''}`),
          ),
        ]
      : []),
    path.relative(root, managedNodeEntry(bin, platform)),
    path.relative(root, path.join(bin, 'toolchain.json')),
  ]
  if (platform === 'win32') {
    targets.push(
      ...['npm.cmd', 'pnpm.cmd'].map(name =>
        path.relative(root, path.join(bin, name)),
      ),
    )
  }
  const steps = [
    'Download or verify pinned checkout tools',
    'Install locked package dependencies into node_modules/',
    'Run package preparation and build missing outputs',
  ]
  const outputs = [
    '.cache/setup-progress.json',
    'node_modules/',
    ...buildRequiredFiles().map(file => file.output),
  ]
  return {
    schemaVersion: 1,
    type: 'preview',
    command: 'setup/bootstrap',
    root,
    tools: [
      ...TOOL_NAMES.map(name => {
        const plan = toolPlan(name, platformName)
        return { name, version: plan.version, asset: plan.asset }
      }),
      ...(jouet
        ? [{ name: 'jouet', version: jouet.version, asset: jouet.asset }]
        : []),
    ],
    steps,
    targets: [...new Set([...targets, ...outputs])].map(target =>
      normalizePath(
        path.isAbsolute(target) ? path.relative(root, target) : target,
      ),
    ),
  }
}

export function describeBootstrap() {
  return {
    schemaVersion: 1,
    type: 'command',
    name: 'setup/bootstrap',
    description:
      'Install pinned tools and dependencies, then prepare the checkout.',
    options: ['--json', '--describe', '--dry-run', '--voiceover'],
    mutates: true,
  }
}

export async function phase<T>(name: string, action: () => T | Promise<T>) {
  const started = performance.now()
  console.log(name)
  recordSetupProgress(name, 'running')
  try {
    const result = await action()
    const outcome =
      typeof result === 'object' && result !== null && 'status' in result
        ? (result as { status: number | null; signal?: string | null })
        : undefined
    const paused = outcome && (outcome.status !== 0 || Boolean(outcome.signal))
    const elapsedMs = Math.round(performance.now() - started)
    recordSetupProgress(name, paused ? 'paused' : 'complete', elapsedMs)
    console.log(`Finished ${name} in ${elapsedMs}ms.`)
    return result
  } catch (error) {
    recordSetupProgress(name, 'paused', Math.round(performance.now() - started))
    throw error
  }
}

export function completed(
  name: string,
  result: Awaited<ReturnType<ManagedRun>>,
) {
  if (result.status !== 0 || result.signal) {
    recordSetupProgress(name, 'paused')
    console.error(`Setup paused at ${name}.`)
    console.error(
      'Next: node scripts/repo/setup/bootstrap.mts. Verified downloads and dependencies are reused when valid.',
    )
    return false
  }
  return true
}

export async function bootstrap(
  setup = setupTools,
  run: ManagedRun = executeManaged,
  voiceOverChoice: VoiceOverChoice = 'ask',
  setupOptionalVoiceOver = defaultSetupVoiceOver,
  outputsReady = () => buildReadiness(REPO_ROOT).ready,
) {
  const directory = await phase('1 of 3: Prepare checkout tools', setup)
  const installation = '2 of 3: Install dependencies and prepare package'
  const result = await phase(installation, () =>
    run(
      ['install', '--frozen-lockfile', '--reporter=silent', '--loglevel=error'],
      directory,
    ),
  )
  if (!completed(installation, result)) {
    return result
  }
  const preparation = '3 of 3: Verify package outputs'
  const prepared = await phase(preparation, () => {
    if (outputsReady()) {
      return { status: 0, signal: null }
    }
    console.log('Build outputs are missing. Repairing preparation.')
    return run(['run', 'prepare'], directory)
  })
  if (completed(preparation, prepared)) {
    console.log(
      `Core checkout: ready. Tools: verified. Dependencies: installed. Build: ready.\nWorkflow: pnpm ${toolVersions()['pnpm']}.\nNext: ${DEVELOPER_MENU_COMMAND.join(' ')}`,
    )
    const optional = await setupOptionalVoiceOver({ choice: voiceOverChoice })
    if (optional.status !== 0 || optional.signal) {
      console.error(
        'Core checkout: ready. Optional VoiceOver setup: incomplete.',
      )
      console.error(
        'Retry optional setup: node scripts/repo/setup/voiceover/run.mts',
      )
      return optional
    }
  }
  return prepared
}

export async function main(
  args = process.argv.slice(2),
  run: () => Promise<Awaited<ReturnType<typeof bootstrap>>> = runCoreSetup,
  log = console.log,
  setupOptionalVoiceOver = defaultSetupVoiceOver,
) {
  const values = parseSetupOptions(args, log)
  if (values === HELP_SHOWN) {
    return { status: 0, signal: null }
  }
  const protocolResult = handleBootstrapProtocol(values, log)
  if (protocolResult) {
    return protocolResult
  }
  log(setupNotice())
  log(
    'Requires network access on the first run. Tools stay in this checkout. Completed downloads are reused on retry.',
  )
  try {
    const result = await run()
    if (result.status === 0 && !result.signal) {
      const optional = await setupOptionalVoiceOver({
        choice: setupChoice(values),
      })
      if (optional.status !== 0 || optional.signal) {
        log('Core checkout: ready. Optional VoiceOver setup: incomplete.')
        log('Retry optional setup: node scripts/repo/setup/voiceover/run.mts')
        return optional
      }
    }
    return result
  } catch (error) {
    log(
      `Setup paused: ${error instanceof Error ? error.message : String(error)}`,
    )
    log(
      'Next: resolve the error above, then run node scripts/repo/setup/bootstrap.mts. Check tools: node scripts/repo/setup/doctor.mts --details',
    )
    return { status: 1, signal: null }
  }
}

export function handleBootstrapProtocol(
  values: BootstrapOptions,
  log: (message: string) => void,
) {
  if (values.describe) {
    log(
      values.json
        ? JSON.stringify(describeBootstrap())
        : 'setup/bootstrap: Install pinned tools and dependencies, then prepare the checkout. Use --dry-run to list planned stages and paths.',
    )
    return { status: 0, signal: null }
  }
  if (values['dry-run']) {
    const plan = bootstrapPlan()
    log(values.json ? JSON.stringify(plan) : formatBootstrapPlan(plan))
    return { status: 0, signal: null }
  }
  return undefined
}

export async function runCoreSetup(
  runtimeVersion = process.versions.node,
  setup: typeof setupTools = setupTools,
  run: ManagedRun = executeManaged,
  log = console.log,
) {
  const issue = bootstrapNodeIssue(runtimeVersion)
  if (issue) {
    log(issue)
    return { status: 1, signal: null }
  }
  return bootstrap(setup, run, 'no')
}

export function parseSetupOptions(
  args: string[],
  stdout = console.log,
): BootstrapOptions | typeof HELP_SHOWN {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (!optiqueBootstrap) {
    const parsed = parseNodeArgs({
      args: normalized,
      options: {
        help: { type: 'boolean', short: 'h', default: false },
        voiceover: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        describe: { type: 'boolean', default: false },
      },
      strict: true,
    }).values
    if (parsed.help) {
      stdout(
        'NWSAPI v3 setup wizard\n\nUsage: node scripts/repo/setup/bootstrap.mts [--voiceover] [--dry-run] [--json] [--describe] [-h|--help]',
      )
      return HELP_SHOWN
    }
    return {
      voiceover: parsed.voiceover,
      'dry-run': parsed['dry-run'],
      json: parsed.json,
      describe: parsed.describe,
    }
  }
  const { runParserSync, message, parser } = optiqueBootstrap
  return runParserSync(
    parser as Parameters<typeof runParserSync>[0],
    'pnpm run go',
    normalized,
    {
      help: {
        option: { names: ['-h', '--help'] },
        onShow: () => HELP_SHOWN,
      },
      termWidth: 'auto',
      maxWidth: process.stdout.columns || 100,
      stdout: text =>
        stdout(
          text.replace(/(NWSAPI v3 setup wizard 🧙)\s*\n(Usage:)/, '$1\n\n$2'),
        ),
      brief: message`NWSAPI v3 setup wizard 🧙`,
      description: message`Prepares checkout tools, installs dependencies, and builds the package. VoiceOver is optional and runs after successful core setup. Browser, WPT, and scanner setup are separate tasks.

Provision checkout tools with pnpm run setup:tools.`,
      examples: message`pnpm run go --help`,
    },
  ) as BootstrapOptions | typeof HELP_SHOWN
}

export function setupChoice(values: BootstrapOptions): VoiceOverChoice {
  return values.voiceover ? 'yes' : 'ask'
}

if (isMainModule(import.meta.url)) {
  const json = process.argv.includes('--json')
  const preview =
    process.argv.includes('--dry-run') || process.argv.includes('--describe')
  const originalLog = console.log
  if (json && !preview) {
    console.log = (...messages: unknown[]) => console.error(...messages)
  }
  const result = await main()
  console.log = originalLog
  if (json && !preview) {
    originalLog(
      JSON.stringify({
        schemaVersion: 1,
        type: 'result',
        status: result.status === 0 && !result.signal ? 'completed' : 'failed',
        exitCode: result.status ?? 1,
        signal: result.signal,
      }),
    )
  }
  if (result.signal) {
    process.kill(process.pid, result.signal)
  } else {
    process.exitCode = result.status ?? 1
  }
}

export function formatBootstrapPlan(plan: ReturnType<typeof bootstrapPlan>) {
  return [
    `Would prepare ${plan.command} in ${plan.root}:`,
    ...plan.steps.map(step => `  ${step}`),
    'Targets:',
    ...plan.targets.map(target => `  ${target}`),
  ].join('\n')
}
