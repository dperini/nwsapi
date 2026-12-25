import { expect, test } from 'vitest'
import {
  loadRoutableCommands,
  rankCommandIntent,
  type CommandEntry,
} from '../../../../scripts/codify/intent.mts'
import { lookupCommands } from '../../../../scripts/develop/lookup/run.mts'
import { REPO_ROOT } from '../../../../scripts/lib/paths.mts'

const routableCommands = loadRoutableCommands(REPO_ROOT)

const GOLDEN_3TS_PROMPTS: ReadonlyArray<
  readonly [prompt: string, expectedTop: readonly string[]]
> = [
  // Previously misfiring prompts called out in Round 2 audit
  ['run browser tests', ['test:browser']],
  ['update dependencies', ['dependency:update']],
  ['run wpt tests', ['test:wpt']],
  ['clean up worktrees', ['worktree:sweep']],
  ['symlink node_modules', ['worktree:ensure-deps']],
  // Core build, test, check, lint, format
  ['build distribution bundles', ['build']],
  ['run all repository checks', ['check']],
  ['run unit tests', ['test:unit', 'test']],
  ['run integration tests', ['test:integration']],
  ['run code coverage', ['cover']],
  ['check lint errors', ['lint:check']],
  ['check formatting', ['format:check']],
  ['format code', ['format']],
  ['check typescript types', ['type:check']],
  ['run fuzz tests', ['test:fuzz']],
  ['replay fuzz corpus', ['test:fuzz:replay']],
  ['test package interoperability', ['test:package']],
  ['check bundle size budget', ['size:check']],
  ['update bundle size budget', ['size:update']],
  ['check es5 helpers in dist', ['es5-helpers:check']],
  ['verify api docs', ['api:check']],
  ['check markdown links in docs', ['docs:links:check']],
  ['audit fleet enforcers', ['docs:fleet-enforcers:check']],
  ['check agent aliases and skills', ['agents:check']],
  ['setup agent aliases', ['setup:agents']],
  ['install git hooks', ['setup:hooks']],
  // Codify platform
  ['check codify governance', ['check:codify']],
  ['code as law audit', ['check:codify']],
  ['fix codify issues', ['fix:codify']],
  ['check script wiring', ['codify:wiring:check']],
  ['check generated outputs provenance', ['codify:outputs:check']],
  ['check prose shell recipes', ['codify:prose:check']],
  ['check timeless docs', ['codify:timeless-docs:check']],
  ['check pretooluse hooks', ['codify:hooks:check']],
  ['check law upstreams', ['codify:upstreams:check']],
  ['mine uncodified laws', ['codify:mine']],
  ['codify compliance scorecard', ['codify:scorecard']],
  ['scaffold a new script', ['codify:scaffold']],
  ['ship codify across branches', ['codify:ship']],
  // Everyday agent scripts & playbooks
  ['run playbook', ['play']],
  ['list benchmarks atlas', ['bench:atlas']],
  ['compare benchmarks against baseline', ['bench:compare']],
  ['serve performance report', ['report:serve']],
  ['open pull request', ['git:pr']],
  ['list github issues', ['git:issue']],
  ['squash commits and push', ['git:ship']],
  ['check explicit state machines', ['codify:state-machines:check']],
  ['run pr-ready playbook', ['play pr-ready']],
  ['sync git branch', ['git:sync']],
  ['check git hygiene', ['git:hygiene']],
  ['triage failed ci run', ['ci:triage']],
  ['check github actions ci status', ['ci:status']],
  ['prune stale ci jobs', ['ci:prune']],
  ['create new git worktree', ['worktree:create']],
  ['diagnose checkout environment doctor', ['doctor']],
  ['verify staged changes get green', ['get-green']],
  ['security audit workflows', ['security']],
]

test('golden 3-ts prompt suite has at least 40 cases and routes top-1 accurately', () => {
  expect(GOLDEN_3TS_PROMPTS.length).toBeGreaterThanOrEqual(40)
  for (const [prompt, expectedTop] of GOLDEN_3TS_PROMPTS) {
    const matches = rankCommandIntent(routableCommands, prompt, 5)
    expect(
      expectedTop,
      `Prompt "${prompt}" routed to "${matches[0]?.name ?? 'none'}" (top 3: ${matches
        .slice(0, 3)
        .map(m => m.name)
        .join(', ')})`,
    ).toContain(matches[0]?.name)
  }
})

test('wiz lookup uses the exact same ranking engine as do', () => {
  for (const [prompt] of GOLDEN_3TS_PROMPTS.slice(0, 15)) {
    const routed = rankCommandIntent(routableCommands, prompt, 5)
    const lookedUp = lookupCommands(prompt, { root: REPO_ROOT, limit: 5 })
    const data = lookedUp.data as { matches: typeof routed }
    expect(data.matches.map(m => m.name)).toEqual(routed.map(m => m.name))
  }
})

test('rust and wasm intents route accurately when rust commands are present', () => {
  const syntheticRustCommands: CommandEntry[] = [
    ...routableCommands,
    {
      name: 'rust:build',
      category: 'rust',
      description:
        'Deterministically build dist/nwsapi.node, browser WASM pkg/, and streaming WASM pkg-stream/.',
      command: 'node scripts/run.mts scripts/rust/build.mts',
      entry: 'scripts/rust/build.mts',
      keywords: [
        'rust',
        'wasm',
        'node',
        'build',
        'compile',
        'simd',
        'wasm-opt',
      ],
      intents: [
        'build wasm',
        'build rust',
        'compile wasm',
        'build native addon',
      ],
      featured: true,
    },
    {
      name: 'rust:budget:check',
      category: 'check',
      description:
        'Enforce zero Cranelift crates and raw/brotli WASM and Node size ceilings from rust/budgets.json.',
      command: 'node scripts/run.mts scripts/rust/budget/check.mts',
      entry: 'scripts/rust/budget/check.mts',
      keywords: [
        'rust',
        'wasm',
        'size',
        'budget',
        'check',
        'brotli',
        'cranelift',
      ],
      intents: ['check wasm size', 'check rust budget', 'wasm size budget'],
      featured: true,
    },
    {
      name: 'test:native',
      category: 'test',
      description:
        'Run fail-closed native Node addon and browser WASM integration tests (0 skipped).',
      command: 'node scripts/run.mts scripts/rust/test-native.mts',
      entry: 'scripts/rust/test-native.mts',
      keywords: ['test', 'native', 'wasm', 'rust', 'addon', 'integration'],
      intents: [
        'test wasm',
        'test native',
        'run wasm tests',
        'run rust integration tests',
      ],
      featured: true,
    },
    {
      name: 'bench:rust',
      category: 'bench',
      description:
        'Run the Rust selector benchmark suite or JSON corpus benchmark.',
      command: 'node scripts/run.mts scripts/rust/bench.mts',
      entry: 'scripts/rust/bench.mts',
      keywords: ['bench', 'benchmark', 'rust', 'divan', 'selectors', 'corpus'],
      intents: ['benchmark rust', 'run rust benchmarks', 'bench rust'],
      featured: true,
    },
    {
      name: 'rust:bloat',
      category: 'rust',
      description:
        'Analyze WASM and Rust binary size breakdown via twiggy, cargo-bloat, or section inspection.',
      command: 'node scripts/run.mts scripts/rust/bloat/run.mts',
      entry: 'scripts/rust/bloat/run.mts',
      keywords: ['rust', 'wasm', 'bloat', 'twiggy', 'size', 'profile'],
      intents: ['analyze wasm bloat', 'rust binary bloat', 'twiggy wasm'],
      featured: true,
    },
  ]
  const rustPrompts: ReadonlyArray<readonly [string, string]> = [
    ['build wasm', 'rust:build'],
    ['check wasm size', 'rust:budget:check'],
    ['test wasm', 'test:native'],
    ['benchmark rust', 'bench:rust'],
    ['analyze wasm bloat', 'rust:bloat'],
  ]
  for (const [prompt, expected] of rustPrompts) {
    const matches = rankCommandIntent(syntheticRustCommands, prompt, 5)
    expect(
      matches[0]?.name,
      `Rust prompt "${prompt}" routed to "${matches[0]?.name ?? 'none'}"`,
    ).toBe(expected)
  }
})
