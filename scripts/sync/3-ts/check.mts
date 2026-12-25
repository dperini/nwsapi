import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { syncFrom3Ts } from './run.mts'

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'sync:3-ts:check',
      brief: message`Verify shared files declared in rust/sync-manifest.json match prerelease/3-ts (--audit-unclassified, --strict-source).`,
      description:
        'Verify cross-branch parity with prerelease/3-ts via rust/sync-manifest.json.',
      mutates: false,
      extraParsers: {
        source: optional(option('--source', string())),
        ref: optional(option('--ref', string())),
        strictSource: withDefault(flag('--strict-source'), false),
        auditUnclassified: withDefault(flag('--audit-unclassified'), false),
      },
      extraOptions: [
        '--source',
        '--ref',
        '--strict-source',
        '--audit-unclassified',
      ],
    },
    args,
    values => ({
      ...syncFrom3Ts({
        root,
        source: values.source,
        ref: values.ref,
        apply: false,
        dryRun: false,
        strictSource: values.strictSource,
        auditUnclassified: values.auditUnclassified,
      }),
      command: 'sync:3-ts:check',
    }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
