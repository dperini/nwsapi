import { fileURLToPath } from 'node:url'
import { message } from '@optique/core/message'
import { HELP_SHOWN, runForwardingCli } from '../../lib/cli/parser.mts'
import { isMainModule, runNode } from '../../lib/run-node.mts'

if (isMainModule(import.meta.url)) {
  const args = runForwardingCli(
    'wpt-native-scope:generate',
    process.argv.slice(2),
    message`Classify the native WPT passing pool into selector scope categories.`,
  )
  if (args !== HELP_SHOWN) {
    runNode(
      fileURLToPath(
        new URL('../../check/wpt/native/scope.mts', import.meta.url),
      ),
      args.forwardedArgs,
    )
  }
}
