import { fileURLToPath } from 'node:url'
import { message } from '@optique/core/message'
import { HELP_SHOWN, runForwardingCli } from '../../lib/cli/parser.mts'
import { isMainModule, runNode } from '../../lib/run-node.mts'

if (isMainModule(import.meta.url)) {
  const args = runForwardingCli(
    'wpt-native-pool:generate',
    process.argv.slice(2),
    message`Generate the candidate passing WPT native selector pool.`,
  )
  if (args !== HELP_SHOWN) {
    runNode(
      fileURLToPath(
        new URL('../../check/wpt/native/pool.mts', import.meta.url),
      ),
      args.forwardedArgs,
    )
  }
}
