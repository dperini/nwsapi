import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { runTasks, runTasksAsync } from '../lib/task.mts'
import { isMainModule, runNode } from '../lib/run-node.mts'

export function checkCode(
  run = runNode,
  options?: {
    skipArtifacts?: boolean | undefined
    skipRustArtifacts?: boolean | undefined
    skipRust?: boolean | undefined
  },
) {
  if (
    options?.skipArtifacts ||
    options?.skipRustArtifacts ||
    options?.skipRust
  ) {
    runTasks('check', [], run, {
      skipArtifacts: options.skipArtifacts,
      skipRustArtifacts: options.skipRustArtifacts,
      skipRust: options.skipRust,
    })
  } else {
    runTasks('check', [], run)
  }
}

if (isMainModule(import.meta.url)) {
  const rawArgs = process.argv.slice(2)
  const options = runCli(
    object({
      all: withDefault(flag('--all'), false),
      skipArtifacts: withDefault(flag('--skip-artifacts'), false),
      skipRustArtifacts: withDefault(flag('--skip-rust-artifacts'), false),
      skipRust: withDefault(flag('--skip-rust'), false),
    }),
    'check',
    rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs,
    {
      brief: message`Run repository check scripts and package check commands.`,
    },
  )
  if (options === HELP_SHOWN) {
    process.exitCode = 0
  } else {
    await runTasksAsync('check', [], {
      skipArtifacts: options.skipArtifacts,
      skipRustArtifacts: options.skipRustArtifacts,
      skipRust: options.skipRust,
    })
  }
}
