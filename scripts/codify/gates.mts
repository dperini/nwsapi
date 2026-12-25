export interface CodifyGateFixCommand {
  name: string
  entry: string
  args: string[]
  description: string
  requiresOptIn?: 'sync' | undefined
}

export type CodifyGateGroup =
  | 'wiring'
  | 'registry'
  | 'outputs'
  | 'prose'
  | 'hooks'
  | 'upstreams'
  | 'quality'
  | 'rust'

export interface CodifyGateStep {
  name: string
  entry: string
  args: string[]
  group?: CodifyGateGroup | undefined
  artifactDependent?: boolean | undefined
  required?: boolean | undefined
  pathMatchers?: readonly RegExp[] | undefined
  fixCommand?: CodifyGateFixCommand | undefined
}

export const CORE_CODIFY_GATES: readonly CodifyGateStep[] = [
  {
    name: 'codify:wiring:check',
    entry: 'scripts/codify/wiring/check.mts',
    args: [],
    group: 'wiring',
    required: true,
    pathMatchers: [
      /^package\.json$/,
      /^\.config\/(?:commands|playbooks|script-outputs)\.json$/,
      /^\.(?:agents|claude|codex|opencode|github|githooks)\//,
      /^rust\/(?:Cargo\.toml|budgets\.json|crates\.json)$/,
      /^mise\.toml$/,
      /^scripts\//,
    ],
  },
  {
    name: 'commands:check',
    entry: 'scripts/commands/check.mts',
    args: [],
    group: 'registry',
    required: true,
    fixCommand: {
      name: 'commands:update',
      entry: 'scripts/commands/check.mts',
      args: ['--update'],
      description:
        'Synchronize generated AGENTS.md tables (commands, playbooks, gates, skills) from declarative configs.',
    },
    pathMatchers: [
      /^package\.json$/,
      /^\.config\/(?:commands|playbooks)\.json$/,
      /^AGENTS\.md$/,
      /^agents\/codify\.md$/,
      /^docs\/repo\/development\/agent-guidance\.md$/,
      /^mise\.toml$/,
      /^scripts\/run\/contract\.mts$/,
      /^scripts\/develop\/actions\.mts$/,
    ],
  },
  {
    name: 'codify:outputs:check',
    entry: 'scripts/codify/outputs/check.mts',
    args: [],
    group: 'outputs',
    required: true,
    fixCommand: {
      name: 'codify:catalog:update',
      entry: 'scripts/codify/catalog/update.mts',
      args: [],
      description:
        'Regenerate .config/scripts-catalog.generated.json from commands and AST script metadata.',
    },
    pathMatchers: [
      /\.generated\./,
      /^\.config\/script-outputs\.json$/,
      /^scripts\/codify\/(?:catalog|hooks)\//,
      /^scripts\/gen\/(?:type-union|has)-route-decision\.mts$/,
      /^\.config\/commands\.json$/,
    ],
  },
  {
    name: 'codify:prose:check',
    entry: 'scripts/codify/prose/check.mts',
    args: [],
    group: 'prose',
    required: true,
    pathMatchers: [
      /^AGENTS\.md$/,
      /^README\.md$/,
      /^agents\//,
      /^\.claude\/skills\//,
      /^docs\/repo\//,
      /^docs\/fleet\//,
      /^rust\/.*\.md$/,
    ],
  },
  {
    name: 'codify:timeless-docs:check',
    entry: 'scripts/codify/timeless/check.mts',
    args: [],
    group: 'prose',
    required: true,
    fixCommand: {
      name: 'codify:timeless-docs:fix',
      entry: 'scripts/codify/timeless/check.mts',
      args: ['--fix'],
      description:
        'Apply safe mechanical timeless-docs fixes to governance markdown.',
    },
    pathMatchers: [
      /^AGENTS\.md$/,
      /^README\.md$/,
      /^agents\//,
      /^\.claude\/skills\//,
      /^docs\/repo\//,
    ],
  },
  {
    name: 'codify:hooks:check',
    entry: 'scripts/codify/hooks/check.mts',
    args: [],
    group: 'hooks',
    required: true,
    fixCommand: {
      name: 'build:codify',
      entry: 'scripts/codify/hooks/build.mts',
      args: [],
      description:
        'Rebuild Rolldown-bundled codify PreToolUse hook scripts/codify/hooks/dist.generated.mjs.',
    },
    pathMatchers: [/^scripts\/codify\/hooks\//, /^\.(?:agents|claude|codex)\//],
  },
  {
    name: 'codify:upstreams:check',
    entry: 'scripts/codify/upstreams/check.mts',
    args: [],
    group: 'upstreams',
    required: true,
    pathMatchers: [/^scripts\//, /^\.config\/oxlint\.json$/],
  },
  {
    name: 'codify:state-machines:check',
    entry: 'scripts/codify/state-machines/check.mts',
    args: [],
    group: 'quality',
    required: true,
    pathMatchers: [/^scripts\//],
  },
  {
    name: 'agents:check',
    entry: 'scripts/agents/check.mts',
    args: [],
    group: 'prose',
    required: true,
    fixCommand: {
      name: 'setup:agents',
      entry: 'scripts/setup/agents.mts',
      args: [],
      description:
        'Refresh generated CLAUDE.md and .agents/skills/* aliases from shared guidance.',
    },
    pathMatchers: [/^AGENTS\.md$/, /^agents\//, /^\.claude\/skills\//],
  },
  {
    name: 'docs:links:check',
    entry: 'scripts/docs/links/check.mts',
    args: [],
    group: 'prose',
    required: true,
    pathMatchers: [/\.md$/],
  },
  {
    name: 'docs:fleet-enforcers:check',
    entry: 'scripts/docs/fleet-enforcers/check.mts',
    args: [],
    group: 'prose',
    required: true,
    pathMatchers: [/^docs\/fleet\//, /^AGENTS\.md$/, /^agents\//],
  },
  {
    name: 'script-entrypoints:check',
    entry: 'scripts/script-entrypoints/check.mts',
    args: ['--check', '--strict'],
    group: 'quality',
    required: true,
    pathMatchers: [/^package\.json$/, /^scripts\//],
  },
  {
    name: 'scripts:tests:check',
    entry: 'scripts/codify/script-tests/check.mts',
    args: [],
    group: 'quality',
    required: true,
    pathMatchers: [/^package\.json$/, /^scripts\//, /^test\/repo\/unit\//],
  },
  {
    name: 'naming:check',
    entry: 'scripts/naming/check.mts',
    args: [],
    group: 'quality',
    required: true,
    pathMatchers: [/^src\//, /^scripts\//],
  },
  {
    name: 'workflows:check',
    entry: 'scripts/workflows/check.mts',
    args: [],
    group: 'quality',
    required: true,
    pathMatchers: [/^\.github\//],
  },
  {
    name: 'es5-helpers:check',
    entry: 'scripts/es5-helpers/check.mts',
    args: [],
    group: 'quality',
    artifactDependent: true,
    required: true,
    pathMatchers: [/^src\//, /^scripts\/build\//, /^scripts\/es5-helpers\//],
  },
  {
    name: 'size:check',
    entry: 'scripts/size/check.mts',
    args: [],
    group: 'quality',
    artifactDependent: true,
    required: true,
    pathMatchers: [
      /^src\//,
      /^\.config\/size-budget\.json$/,
      /^scripts\/size\//,
    ],
  },
]

export const OPTIONAL_RUST_CODIFY_GATES: readonly CodifyGateStep[] = [
  {
    name: 'rust:gitignore:check',
    entry: 'scripts/rust/gitignore/check.mts',
    args: [],
    group: 'rust',
    pathMatchers: [/^rust\//, /^\.gitignore$/],
  },
  {
    name: 'rust:budget:check',
    entry: 'scripts/rust/budget/check.mts',
    args: [],
    group: 'rust',
    pathMatchers: [/^rust\//, /^scripts\/rust\//, /^rust-toolchain\.toml$/],
  },
  {
    name: 'rust:audit',
    entry: 'scripts/rust/audit/run.mts',
    args: ['--offline'],
    group: 'rust',
    pathMatchers: [/^rust\/Cargo\.(?:toml|lock)$/, /^rust\/deny\.toml$/],
  },
  {
    name: 'rust:abi:check',
    entry: 'scripts/rust/abi/check.mts',
    args: [],
    group: 'rust',
    pathMatchers: [
      /^rust\/(?:node|wasm|stream-wasm)\/src\//,
      /^src\/adapter\/(?:native|wasm)\/types\.mts$/,
      /^scripts\/rust\/abi\//,
    ],
  },
  {
    name: 'sync:3-ts:check',
    entry: 'scripts/sync/3-ts/check.mts',
    args: [],
    group: 'rust',
    fixCommand: {
      name: 'sync:3-ts',
      entry: 'scripts/sync/3-ts/run.mts',
      args: ['--apply'],
      description:
        'Sync shared codify files declared in rust/sync-manifest.json from prerelease/3-ts.',
      requiresOptIn: 'sync',
    },
    pathMatchers: [
      /^rust\/sync-manifest\.json$/,
      /^scripts\//,
      /^\.config\//,
      /^\.github\//,
      /^\.agents\//,
      /^\.claude\//,
      /^\.codex\//,
      /^agents\//,
      /^test\/repo\/unit\//,
    ],
  },
]
