import { fileURLToPath } from 'node:url'
import { message } from '@optique/core/message'
import { HELP_SHOWN, runForwardingCli } from '../../lib/cli/parser.mts'
import { isMainModule, runNode } from '../../lib/run-node.mts'

if (isMainModule(import.meta.url)) {
  const args = runForwardingCli(
    'test:wpt:native:status',
    process.argv.slice(2),
    message`Inspect progress of an in-flight native Chrome WPT run.`,
  )
  if (args !== HELP_SHOWN) {
    runNode(
      fileURLToPath(
        new URL('../../check/wpt/native/status.mts', import.meta.url),
      ),
      args.forwardedArgs,
    )
  }
}
