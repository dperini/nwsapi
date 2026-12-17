import { fileURLToPath } from 'node:url'
import { message } from '@optique/core/message'
import { HELP_SHOWN, runForwardingCli } from '../../lib/cli/parser.mts'
import { isMainModule, runNode } from '../../lib/run-node.mts'

if (isMainModule(import.meta.url)) {
  const args = runForwardingCli(
    'test:wpt:native',
    process.argv.slice(2),
    message`Run or analyze the native Chrome WPT selector suite.`,
  )
  if (args !== HELP_SHOWN) {
    runNode(
      fileURLToPath(new URL('../../check/wpt/native/run.mts', import.meta.url)),
      args.forwardedArgs,
    )
  }
}
