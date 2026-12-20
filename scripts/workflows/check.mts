import { message } from '@optique/core/message'
import { checkInlineWorkflowsResult } from '../check/workflows.mts'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'workflows:check',
      brief: message`Check GitHub Actions workflows and composite actions against repository security and hygiene rules.`,
      description:
        'Check inline workflow configuration, pinned actions, permissions, run line caps, and zero-dep script imports.',
      mutates: false,
    },
    args,
    () => checkInlineWorkflowsResult(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
