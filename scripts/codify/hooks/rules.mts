export type HookViolationRule =
  | 'canonical-script-redirect'
  | 'inline-eval'
  | 'heredoc-script'
  | 'inline-file-mutation'
  | 'forbidden-tool-invocation'
  | 'script-output-write'

export interface HookViolation {
  rule: HookViolationRule
  message: string
  guidance: string
}

export interface CommandRedirectRule {
  pattern: RegExp
  canonicalCommand: string
  reason: string
}

export const COMMAND_REDIRECT_RULES: readonly CommandRedirectRule[] = [
  {
    pattern: /(?:^|[;&|]\s*)gh\s+pr\s+(?:create|edit|view|checks)\b/u,
    canonicalCommand: 'pnpm run git:pr',
    reason: 'Use canonical PR helper instead of raw `gh pr`.',
  },
  {
    pattern: /(?:^|[;&|]\s*)gh\s+run\s+(?:list|view|watch)\b/u,
    canonicalCommand: 'pnpm run ci:status',
    reason: 'Use canonical CI status/triage CLI instead of raw `gh run`.',
  },
  {
    pattern:
      /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+|node\s+node_modules\/vitest\/)?vitest(?:\.mjs)?\b/u,
    canonicalCommand: 'pnpm run test',
    reason: 'Use canonical test runner instead of invoking `vitest` directly.',
  },
  {
    pattern: /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+)?oxlint\b/u,
    canonicalCommand: 'pnpm run lint:check',
    reason: 'Use canonical lint gate instead of invoking `oxlint` directly.',
  },
  {
    pattern: /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+)?oxfmt\b/u,
    canonicalCommand: 'pnpm run format:check',
    reason: 'Use canonical format gate instead of invoking `oxfmt` directly.',
  },
  {
    pattern: /(?:^|[;&|]\s*)(?:pnpm\s+exec\s+)?portless\b/u,
    canonicalCommand: 'pnpm run report:serve',
    reason: 'Use canonical `report:serve` script instead of raw `portless`.',
  },
  {
    pattern: /(?:^|[;&|]\s*)git\s+worktree\s+add\b/u,
    canonicalCommand: 'pnpm run worktree:create',
    reason: 'Use canonical worktree creator instead of raw `git worktree add`.',
  },
  {
    pattern: /(?:^|[;&|]\s*)git\s+worktree\s+(?:remove|prune)\b/u,
    canonicalCommand: 'pnpm run worktree:sweep',
    reason:
      'Use canonical worktree sweeper instead of raw `git worktree remove/prune`.',
  },
  {
    pattern: /(?:^|[;&|]\s*)(?:wasm-bindgen|wasm-opt)\b/u,
    canonicalCommand: 'pnpm run rust:build',
    reason: 'Use canonical deterministic Rust/WASM build pipeline.',
  },
]

const INLINE_EVAL_RE =
  /(?:^|[;&|]\s*)(?:node|bun|deno|python3?|ruby|perl)\b[^\n]*?(?:\s(?:-e|--eval|-p|-c)\s)/u
const FILE_MUTATION_RE =
  /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rm(?:Sync)?|unlink(?:Sync)?|rename(?:Sync)?|mkdir(?:Sync)?|open\s*\([^)]*['"][wa])/u
const HEREDOC_RUNTIME_RE =
  /\b(?:node|python3?|bash|sh|zsh|ruby|perl)\b[^\n]*<<-?\s*['"]?[A-Za-z0-9_]+['"]?/u
const INPLACE_MUTATION_RE =
  /(?:^|[;&|]\s*)(?:sed(?:\s+-[A-Za-z]+)*\s+(?:-[A-Za-z]*i|--in-place)\b|(?:perl|ruby)\s+-[a-zA-Z]*i|g?awk\s+-i\s+inplace\b)/u
const FORBIDDEN_TOOL_RE =
  /(?:^|[;&|(]\s*)(?:(?:npx|tsx|ts-node|corepack)\b|pnpm\s+dlx\b)|\bnode\b[^\n;&|]*--experimental-strip-types\b/u
const SHELL_WRITE_TARGET_RE =
  /(?:>>?|\|\s*tee(?:\s+-a)?|\b(?:cp|mv)\s+\S+)\s+['"]?([^\s'"|;&]+)/gu

export function isGeneratedPath(relPath: string): boolean {
  return /(?:^|\/)[^/]+\.generated\.[^/]+$/u.test(relPath)
}

export function findShellRedirect(
  command: string,
  extraRules: readonly CommandRedirectRule[] = [],
): CommandRedirectRule | undefined {
  return (
    COMMAND_REDIRECT_RULES.find(rule => rule.pattern.test(command)) ??
    extraRules.find(rule => rule.pattern.test(command))
  )
}

export function detectShellOutputWrite(
  command: string,
  outputs: ReadonlySet<string>,
): HookViolation | undefined {
  for (const match of command.matchAll(SHELL_WRITE_TARGET_RE)) {
    const rawTarget = (match[1] ?? '').replace(/^\.\//, '')
    if (rawTarget && (outputs.has(rawTarget) || isGeneratedPath(rawTarget))) {
      return {
        rule: 'script-output-write',
        message: `Direct shell write to generated output "${rawTarget}" is blocked.`,
        guidance:
          'Edit the owning .mts generator listed in .config/script-outputs.json and rerun it instead.',
      }
    }
  }
  return undefined
}

export function detectInlineEvalViolation(
  command: string,
  maxChars: number,
): HookViolation | undefined {
  if (!INLINE_EVAL_RE.test(command)) {
    return undefined
  }
  if (
    FILE_MUTATION_RE.test(command) ||
    command.length > maxChars ||
    command.includes('\n')
  ) {
    return {
      rule: 'inline-eval',
      message: 'Inline eval mutation or multi-line script is blocked.',
      guidance:
        'Put reusable logic in a committed .mts script (`pnpm run codify:scaffold`).',
    }
  }
  return undefined
}

export function evaluateShellRules(
  command: string,
  options: {
    scriptOutputs?: readonly string[] | undefined
    extraRedirects?: readonly CommandRedirectRule[] | undefined
    maxInlineChars?: number | undefined
  } = {},
): HookViolation[] {
  const trimmed = command.trim()
  if (!trimmed) {
    return []
  }
  const violations: HookViolation[] = []
  const outputHit = detectShellOutputWrite(
    trimmed,
    new Set(options.scriptOutputs ?? []),
  )
  if (outputHit) {
    violations.push(outputHit)
  }
  const redirect = findShellRedirect(trimmed, options.extraRedirects)
  if (redirect) {
    violations.push({
      rule: 'canonical-script-redirect',
      message: redirect.reason,
      guidance: `Run \`${redirect.canonicalCommand}\` instead (or discover via \`pnpm run do "<intent>"\`).`,
    })
  }
  if (FORBIDDEN_TOOL_RE.test(trimmed)) {
    violations.push({
      rule: 'forbidden-tool-invocation',
      message:
        'Ad-hoc runner (npx/pnpm dlx/tsx/ts-node/corepack/--experimental-strip-types) is blocked.',
      guidance: 'Use `pnpm run <script>` or native `node scripts/...mts`.',
    })
  }
  if (INPLACE_MUTATION_RE.test(trimmed)) {
    violations.push({
      rule: 'inline-file-mutation',
      message: 'In-place sed/perl/ruby/awk file rewriting is blocked.',
      guidance:
        'Use structured edits or a committed .mts script under scripts/.',
    })
  }
  if (HEREDOC_RUNTIME_RE.test(trimmed)) {
    violations.push({
      rule: 'heredoc-script',
      message: 'Heredoc script fed to a runtime is blocked under codify.',
      guidance:
        'Commit the script as a typed .mts file under scripts/ (`pnpm run codify:scaffold`).',
    })
  }
  const evalHit = detectInlineEvalViolation(
    trimmed,
    options.maxInlineChars ?? 160,
  )
  if (evalHit) {
    violations.push(evalHit)
  }
  return violations
}

export function evaluateWriteRules(
  relPath: string,
  scriptOutputs: readonly string[] = [],
): HookViolation[] {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized) {
    return []
  }
  if (scriptOutputs.includes(normalized) || isGeneratedPath(normalized)) {
    return [
      {
        rule: 'script-output-write',
        message: `Direct edit/write to generated output "${normalized}" is blocked.`,
        guidance:
          'Update its owning .mts generator in .config/script-outputs.json and regenerate it.',
      },
    ]
  }
  return []
}
