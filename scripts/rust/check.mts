import { spawnSync } from 'node:child_process'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  commandOnPath,
  readRustToolchainChannel,
} from '../setup/rust/toolchain.mts'

const rustCheckParser = object({
  debug: withDefault(flag('--debug'), false),
})

export interface RustCheckStep {
  label: string
  command: string
  args: string[]
}

export function rustCheckSteps(
  channel: string,
  hasRustup = commandOnPath('rustup'),
  debug = false,
): RustCheckStep[] {
  const prefix = hasRustup ? ['run', channel, 'cargo'] : []
  const command = hasRustup ? 'rustup' : 'cargo'
  const profileArgs = debug ? [] : ['--release']
  return [
    {
      label: 'Rust formatting',
      command,
      args: [
        ...prefix,
        'fmt',
        '--manifest-path',
        'rust/Cargo.toml',
        '--all',
        '--',
        '--check',
      ],
    },
    {
      label: 'Rust clippy',
      command,
      args: [
        ...prefix,
        'clippy',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        ...profileArgs,
        '--all-targets',
        '--',
        '-D',
        'warnings',
      ],
    },
    {
      label: 'Rust tests',
      command,
      args: [
        ...prefix,
        'test',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        ...profileArgs,
      ],
    },
  ]
}

export function runRustCheck(
  options: {
    root?: string
    hasRustup?: boolean
    debug?: boolean
    run?: (command: string, args: readonly string[], cwd: string) => number
    log?: (line: string) => void
  } = {},
): number {
  const root = options.root ?? REPO_ROOT
  const channel = readRustToolchainChannel(root)
  const steps = rustCheckSteps(channel, options.hasRustup, options.debug)
  const log = options.log ?? console.log
  const run =
    options.run ??
    ((command, args, cwd) =>
      spawnSync(command, [...args], { cwd, stdio: 'inherit' }).status ?? 1)
  for (const [index, step] of steps.entries()) {
    log(`${index + 1} of ${steps.length}: ${step.label}`)
    const status = run(step.command, step.args, root)
    if (status !== 0) {
      log(
        `Rust check stopped at ${step.label}. Run pnpm run setup:rust if the pinned toolchain (${channel}) is missing.`,
      )
      return status
    }
  }
  log(`Rust checks complete (${channel}).`)
  return 0
}

export function main(
  args = process.argv.slice(2),
  runCheck: typeof runRustCheck = runRustCheck,
  log = console.log,
): number {
  const values = runCli(
    rustCheckParser,
    'rust:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run Rust formatting, clippy, and workspace tests against the pinned toolchain.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  return runCheck({ debug: values.debug, log })
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
