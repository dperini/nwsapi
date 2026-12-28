import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { choice, string } from '@optique/core/valueparser'
import { atomic, components, documentation } from '../bench/documents.mts'
import { cases } from '../bench/cases.mts'
import { presets } from '../bench/presets.mts'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  commandOnPath,
  readRustToolchainChannel,
} from '../setup/rust/toolchain.mts'

export const RUST_BENCH_SUITES = ['selectors', 'addon', 'stream'] as const
export type RustBenchSuite = (typeof RUST_BENCH_SUITES)[number]

const rustBenchParser = object({
  suite: withDefault(
    option('--suite', choice(RUST_BENCH_SUITES)),
    'selectors' as RustBenchSuite,
  ),
  corpus: optional(option('--corpus', string())),
  debug: withDefault(flag('--debug'), false),
  dryRun: withDefault(flag('--dry-run'), false),
  json: withDefault(flag('--json'), false),
})

export const DEFAULT_FIRST_CASES: ReadonlyArray<{
  category: string
  selector: string
}> = [
  { category: 'components', selector: '.card' },
  { category: 'components', selector: 'button' },
  { category: 'components', selector: 'button.primary' },
  { category: 'components', selector: 'input.input' },
  { category: 'components', selector: '.card > button.primary' },
  { category: 'components', selector: '[data-testid]' },
  { category: 'components', selector: 'div > button' },
  { category: 'components', selector: ':where(.card) > button' },
  { category: 'components', selector: 'div:nth-child(2n)' },
  { category: 'components', selector: 'input, button' },
  { category: 'components', selector: ':is(button, input)' },
  { category: 'components', selector: 'button:not(.missing)' },
]

export function buildDefaultRustBenchCorpus(root = REPO_ROOT) {
  const rows: Array<{ category: string; selector: string }> = []
  for (const [fixture, groups] of Object.entries(cases)) {
    for (const selectors of Object.values(groups)) {
      for (const selector of selectors) {
        rows.push({ category: fixture, selector })
      }
    }
  }
  const presetCases: Array<{
    category: string
    group: string
    selector: string
  }> = []
  for (const [group, selectors] of Object.entries(presets)) {
    for (const selector of selectors) {
      presetCases.push({ category: 'selectors', group, selector })
    }
  }
  return {
    documents: {
      components: components(),
      documentation: documentation(),
      atomic: atomic(),
      selectors: readFileSync(
        path.join(root, 'bench/fixtures/selectors.html'),
        'utf8',
      ),
    },
    cases: rows,
    firstCases: [...DEFAULT_FIRST_CASES],
    presetCases,
  }
}

export function rustBenchCommand(
  channel: string,
  corpusPath: string,
  hasRustup = commandOnPath('rustup'),
  debug = false,
  jsonMode = false,
  suite: RustBenchSuite = 'selectors',
) {
  const prefix = hasRustup ? ['run', channel, 'cargo'] : []
  const profileArgs = debug ? [] : ['--release']
  if (suite === 'stream') {
    return {
      command: hasRustup ? 'rustup' : 'cargo',
      args: [
        ...prefix,
        'bench',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '-p',
        'nwsapi-stream',
        ...(debug ? ['--no-fail-fast'] : []),
      ],
    }
  }
  if (suite === 'addon') {
    return {
      command: process.execPath,
      args: ['scripts/run.mts', 'scripts/bench/jsdom/live-workload.mts'],
    }
  }
  if (!jsonMode) {
    return {
      command: hasRustup ? 'rustup' : 'cargo',
      args: [
        ...prefix,
        'bench',
        '--manifest-path',
        'rust/Cargo.toml',
        '--locked',
        '-p',
        'nwsapi',
        '--bench',
        'selectors',
        ...(debug ? ['--no-fail-fast'] : []),
      ],
    }
  }
  return {
    command: hasRustup ? 'rustup' : 'cargo',
    args: [
      ...prefix,
      'run',
      ...profileArgs,
      '--manifest-path',
      'rust/Cargo.toml',
      '--locked',
      '-p',
      'nwsapi',
      '--example',
      'bench_corpus',
      '--',
      corpusPath,
    ],
  }
}

export function runRustBench(
  options: {
    root?: string
    suite?: RustBenchSuite | undefined
    corpusPath?: string
    hasRustup?: boolean
    debug?: boolean
    jsonMode?: boolean
    run?: (command: string, args: readonly string[], cwd: string) => number
  } = {},
) {
  const root = options.root ?? REPO_ROOT
  const suite = options.suite ?? 'selectors'
  const corpusPath =
    options.corpusPath ?? path.join(root, '.tmp/rust-bench-corpus.json')
  const jsonMode = Boolean(
    suite === 'selectors' && (options.jsonMode || options.corpusPath),
  )
  if (!options.corpusPath && jsonMode) {
    mkdirSync(path.dirname(corpusPath), { recursive: true })
    writeFileSync(
      corpusPath,
      JSON.stringify(buildDefaultRustBenchCorpus(root), null, 2),
    )
  }
  const channel = readRustToolchainChannel(root)
  const step = rustBenchCommand(
    channel,
    corpusPath,
    options.hasRustup,
    Boolean(options.debug),
    jsonMode,
    suite,
  )
  const run =
    options.run ??
    ((command, args, cwd) =>
      spawnSync(command, args, { cwd, stdio: 'inherit' }).status ?? 1)
  return run(step.command, step.args, root)
}

export function main(args = process.argv.slice(2), log = console.log) {
  const startedAt = performance.now()
  const values = runCli(
    rustBenchParser,
    'bench:rust',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Run the Rust selector corpus/Divan bench, streaming bench (--suite stream), or native addon bench (--suite addon).`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const corpusPath =
    values.corpus ?? path.join(REPO_ROOT, '.tmp/rust-bench-corpus.json')
  const jsonMode = Boolean(
    values.suite === 'selectors' && (values.json || values.corpus),
  )
  const step = rustBenchCommand(
    readRustToolchainChannel(REPO_ROOT),
    corpusPath,
    commandOnPath('rustup'),
    values.debug,
    jsonMode,
    values.suite,
  )
  if (values.dryRun) {
    return emitResult(
      createResult({
        command: 'bench:rust',
        status: 'preview',
        startedAt,
        data: {
          suite: values.suite,
          executable: step.command,
          args: step.args,
          debug: values.debug,
          jsonMode,
          corpusPath: jsonMode ? corpusPath : undefined,
        },
        nextAction: `pnpm run bench:rust -- --suite ${values.suite}`,
      }),
      values.json,
      log,
    )
  }
  return runRustBench({
    suite: values.suite,
    ...(values.corpus ? { corpusPath: values.corpus } : {}),
    debug: values.debug,
    jsonMode,
  })
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
