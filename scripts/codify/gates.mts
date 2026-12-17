export interface CodifyGateStep {
  name: string
  entry: string
  args: string[]
  artifactDependent?: boolean | undefined
  required?: boolean | undefined
  pathMatchers?: readonly RegExp[] | undefined
}

export const CORE_CODIFY_GATES: readonly CodifyGateStep[] = [
  {
    name: 'codify:wiring:check',
    entry: 'scripts/codify/wiring/check.mts',
    args: [],
    required: true,
    pathMatchers: [
      /^package\.json$/,
      /^\.config\/(?:commands|playbooks)\.json$/,
      /^\.(?:agents|claude|codex|opencode|github)\//,
      /^mise\.toml$/,
      /^scripts\//,
    ],
  },
  {
    name: 'commands:check',
    entry: 'scripts/commands/check.mts',
    args: [],
    required: true,
    pathMatchers: [
      /^package\.json$/,
      /^\.config\/commands\.json$/,
      /^AGENTS\.md$/,
      /^mise\.toml$/,
      /^scripts\/run\/contract\.mts$/,
      /^scripts\/develop\/actions\.mts$/,
    ],
  },
  {
    name: 'codify:outputs:check',
    entry: 'scripts/codify/outputs/check.mts',
    args: [],
    required: true,
    pathMatchers: [
      /\.generated\./,
      /^\.config\/script-outputs\.json$/,
      /^scripts\/codify\/catalog\//,
      /^\.config\/commands\.json$/,
    ],
  },
  {
    name: 'codify:prose:check',
    entry: 'scripts/codify/prose/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^AGENTS\.md$/, /^agents\//, /^\.claude\/skills\//],
  },
  {
    name: 'codify:timeless-docs:check',
    entry: 'scripts/codify/timeless/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^AGENTS\.md$/, /^agents\//, /^\.claude\/skills\//],
  },
  {
    name: 'codify:hooks:check',
    entry: 'scripts/codify/hooks/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^scripts\/codify\/hooks\//, /^\.(?:agents|claude|codex)\//],
  },
  {
    name: 'codify:upstreams:check',
    entry: 'scripts/codify/upstreams/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^scripts\//, /^\.config\/oxlint\.json$/],
  },
  {
    name: 'agents:check',
    entry: 'scripts/agents/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^AGENTS\.md$/, /^agents\//, /^\.claude\/skills\//],
  },
  {
    name: 'docs:links:check',
    entry: 'scripts/docs/links/check.mts',
    args: [],
    required: true,
    pathMatchers: [/\.md$/],
  },
  {
    name: 'docs:fleet-enforcers:check',
    entry: 'scripts/docs/fleet-enforcers/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^docs\/fleet\//, /^AGENTS\.md$/, /^agents\//],
  },
  {
    name: 'script-entrypoints:check',
    entry: 'scripts/script-entrypoints/check.mts',
    args: ['--check'],
    required: true,
    pathMatchers: [/^package\.json$/, /^scripts\//],
  },
  {
    name: 'naming:check',
    entry: 'scripts/naming/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^src\//, /^scripts\//],
  },
  {
    name: 'workflows:check',
    entry: 'scripts/workflows/check.mts',
    args: [],
    required: true,
    pathMatchers: [/^\.github\//],
  },
  {
    name: 'es5-helpers:check',
    entry: 'scripts/es5-helpers/check.mts',
    args: [],
    artifactDependent: true,
    required: true,
    pathMatchers: [/^src\//, /^scripts\/build\//, /^scripts\/es5-helpers\//],
  },
  {
    name: 'size:check',
    entry: 'scripts/size/check.mts',
    args: [],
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
    pathMatchers: [/^rust\//, /^\.gitignore$/],
  },
  {
    name: 'rust:budget:check',
    entry: 'scripts/rust/budget/check.mts',
    args: [],
    pathMatchers: [/^rust\//, /^scripts\/rust\//],
  },
  {
    name: 'sync:3-ts:check',
    entry: 'scripts/sync/3-ts/check.mts',
    args: [],
    pathMatchers: [/^rust\/sync-manifest\.json$/, /^scripts\//, /^\.config\//],
  },
]
