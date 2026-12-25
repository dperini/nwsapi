import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { runTasks } from '../lib/task.mts'
import { isMainModule, runNode } from '../lib/run-node.mts'

export function checkCode(
  run = runNode,
  options?: {
    skipArtifacts?: boolean | undefined
    skipRustArtifacts?: boolean | undefined
  },
) {
  if (options?.skipArtifacts || options?.skipRustArtifacts) {
    runTasks('check', [], run, {
      skipArtifacts: options.skipArtifacts,
      skipRustArtifacts: options.skipRustArtifacts,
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
    }),
    'check',
    rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs,
    {
      brief: message`Run repository check scripts and package check commands.`,
    },
  )
  if (options === HELP_SHOWN) {
    process.exitCode = 0
  } else if (options.skipArtifacts || options.skipRustArtifacts) {
    checkCode(runNode, {
      skipArtifacts: options.skipArtifacts,
      skipRustArtifacts: options.skipRustArtifacts,
    })
  } else {
    checkCode()
  }
}
