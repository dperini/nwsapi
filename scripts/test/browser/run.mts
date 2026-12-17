import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { isMainModule } from '../../lib/run-node.mts'

export interface BrowserTestStep {
  label: string
  args: string[]
  env?: Record<string, string> | undefined
}

export function browserTestSteps(attributesOnly: boolean): BrowserTestStep[] {
  const steps: BrowserTestStep[] = [
    {
      label: 'Prepare pinned browser',
      args: ['scripts/run.mts', 'scripts/browser.mts'],
    },
    {
      label: attributesOnly
        ? 'Run browser attribute string e2e tests'
        : 'Run browser e2e tests',
      args: [
        'scripts/run.mts',
        'node_modules/vitest/vitest.mjs',
        'run',
        '--config',
        '.config/repo/vitest.config.mts',
        attributesOnly
          ? 'test/repo/e2e/attribute-strings-browser.test.mts'
          : 'test/repo/e2e',
      ],
      env: { NWSAPI_BROWSER: '1' },
    },
  ]
  if (!attributesOnly) {
    steps.push(
      {
        label: 'Build browser bundles',
        args: ['scripts/run.mts', 'scripts/build/run.mts'],
      },
      {
        label: 'Run Playwright state-pseudos tests',
        args: [
          'scripts/run.mts',
          'node_modules/@playwright/test/cli.js',
          'test',
          '--config',
          '.config/state-pseudos.config.mts',
        ],
      },
    )
  }
  return steps
}

export function runBrowserTests(
  attributesOnly = false,
  root = REPO_ROOT,
  run: (args: string[], env: NodeJS.ProcessEnv, cwd: string) => number = (
    args,
    env,
    cwd,
  ) =>
    spawnSync(process.execPath, [path.join(cwd, args[0]!), ...args.slice(1)], {
      cwd,
      env,
      stdio: 'inherit',
    }).status ?? 1,
): number {
  for (const step of browserTestSteps(attributesOnly)) {
    const env = { ...process.env, ...(step.env ?? {}) }
    const status = run(step.args, env, root)
    if (status !== 0) {
      return status
    }
  }
  return 0
}

export function main(args = process.argv.slice(2), root = REPO_ROOT): number {
  const values = runCli(
    object({
      attributes: withDefault(flag('--attributes'), false),
    }),
    'test:browser',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run browser e2e and Playwright state-pseudo tests cross-platform.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  return runBrowserTests(values.attributes, root)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
