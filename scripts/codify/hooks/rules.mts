import {
  evaluateWriteContentRules,
  evaluateWriteRules,
  isGeneratedPath,
  matchesOutputDirRule,
  type ProtectedOutputDirRule,
} from './write-rules.mts'

export {
  evaluateWriteContentRules,
  evaluateWriteRules,
  isGeneratedPath,
  matchesOutputDirRule,
  type ProtectedOutputDirRule,
}

export type HookViolationRule =
  | 'canonical-script-redirect'
  | 'inline-eval'
  | 'heredoc-script'
  | 'inline-file-mutation'
  | 'forbidden-tool-invocation'
  | 'script-output-write'
  | 'shell-loop'
  | 'pipe-to-runtime'
  | 'piped-exit-code-masked'
  | 'unbounded-git-clone'
  | 'direct-local-publish'
  | 'forbidden-bypass-git-hooks-or-signing'
  | 'forbidden-git-reset-hard'
  | 'forbidden-git-clean-fdx'
  | 'forbidden-bare-dash-pnpm-run'
  | 'timeless-docs'
  | 'source-invariants'
  | 'plan-location'
  | 'report-location'
  | 'unsafe-file-deletion'
  | 'shell-security'

export interface HookViolation {
  rule: HookViolationRule
  message: string
  guidance: string
}

export interface CommandRedirectRule {
  pattern: RegExp
  canonicalCommand: string
  reason: string
  requiresRust?: boolean | undefined
}

export const COMMAND_REDIRECT_RULES: readonly CommandRedirectRule[] = [
  {
    pattern: /(?:^|[;&|]\s*)gh\s+pr\s+(?:create|edit|view|checks)\b/u,
    canonicalCommand: 'pnpm run git:pr',
    reason: 'Use canonical PR helper instead of raw `gh pr`.',
  },
  {
    pattern:
      /(?:^|[;&|]\s*)gh\s+issue\s+(?:list|view|comment|edit|close|reopen)\b/u,
    canonicalCommand: 'pnpm run git:issue',
    reason: 'Use canonical issue helper instead of raw `gh issue`.',
  },
  {
    pattern: /(?:^|[;&|]\s*)gh\s+run\s+(?:list|view|watch)\b/u,
    canonicalCommand: 'pnpm run ci:status',
    reason: 'Use canonical CI status/triage CLI instead of raw `gh run`.',
  },
  {
    pattern: /(?:^|[;&|]\s*)gh\s+release\b/u,
    canonicalCommand: 'pnpm run release:status',
    reason: 'Use canonical release CLI instead of raw `gh release`.',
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
    pattern:
      /(?:^|[;&|]\s*)ln\s+-[A-Za-z]*s[A-Za-z]*\s+[^\n;&|]*\bnode_modules\b/u,
    canonicalCommand: 'pnpm run worktree:ensure-deps',
    reason:
      'Never create persistent `node_modules` symlinks manually; use managed worktree dependency leases.',
  },
  {
    pattern: /(?:^|[;&|]\s*)(?:wasm-bindgen|wasm-opt)\b/u,
    canonicalCommand: 'pnpm run rust:build',
    reason: 'Use canonical deterministic Rust/WASM build pipeline.',
    requiresRust: true,
  },
  {
    pattern: /(?:^|[;&|]\s*)(?:cargo\s+llvm-cov|llvm-cov)\b/u,
    canonicalCommand: 'pnpm run rust:cover',
    reason:
      'Use canonical `pnpm run rust:cover` instead of raw `cargo llvm-cov` or `llvm-cov`.',
    requiresRust: true,
  },
  {
    pattern: /(?:^|[;&|]\s*)cargo\s+(?:build|check|clippy|test|fmt|tree)\b/u,
    canonicalCommand: 'pnpm run rust:check',
    reason:
      'Use canonical `pnpm run rust:check`, `pnpm run rust:build`, or `pnpm run rust:budget:check` instead of raw `cargo`.',
    requiresRust: true,
  },
  {
    pattern: /(?:^|[;&|]\s*)rustup\b/u,
    canonicalCommand: 'pnpm run setup:rust',
    reason: 'Use canonical `pnpm run setup:rust` instead of raw `rustup`.',
    requiresRust: true,
  },
  {
    pattern:
      /(?:^|[;&|]\s*)git\s+push\b[^\n;&|]*(?:--force(?:-with-lease)?|-f\b)[^\n;&|]*prerelease\/3-rs\b/u,
    canonicalCommand: 'pnpm run git:push:3-rs',
    reason:
      'Use rollback-safe gated `pnpm run git:push:3-rs` instead of raw force-pushing prerelease/3-rs.',
    requiresRust: true,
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
const SHELL_LOOP_RE =
  /(?:^|[;&|\n]\s*)(?:for\s+\w+\s+in\b|while\s+[^\n;]+;\s*do\b|until\s+[^\n;]+;\s*do\b)/u
const PIPE_TO_RUNTIME_RE =
  /\|\s*(?:ba|z|da|k)?sh\b|\|\s*(?:node|bun|deno|python3?|perl|ruby)\b(?:\s|$)/u
const PIPED_EXIT_MASKED_RE =
  /\bpnpm\s+run\s+(?:test|check|build|lint|format|type:check|security|rust:|check:codify)[^\n|;&]*\|\s*(?:head|tail|grep|rg|sed|awk|wc|cut|sort)\b/u
const UNBOUNDED_GIT_CLONE_RE =
  /(?:^|[;&|]\s*)git\s+clone\b(?![^\n;&|]*(?:--depth\b|--filter=))/u
const DIRECT_LOCAL_PUBLISH_RE =
  /(?:^|[;&|]\s*)(?:npm|pnpm)\s+(?:publish|pack)\b/u
const BYPASS_GIT_HOOKS_OR_SIGNING_RE =
  /(?:^|[;&|]\s*)git\s+(?:commit|push|merge|rebase)\b[^\n;&|]*(?:--no-verify\b|--no-gpg-sign\b|-c\s+commit\.gpgsign=false\b)/u
const GIT_RESET_HARD_RE = /(?:^|[;&|]\s*)git\s+reset\s+--hard\b/u
const GIT_CLEAN_FDX_RE =
  /(?:^|[;&|]\s*)git\s+clean\b[^\n;&|]*(?:-[A-Za-z]*f[A-Za-z]*[dx]|-[A-Za-z]*[dx][A-Za-z]*f)/u
const BARE_DASH_PNPM_RUN_RE =
  /(?:^|[;&|]\s*)pnpm\s+run\s+(?:do|play)\s+[^\n;&|]*\s--\s+--/u
const RM_RF_CMD_RE =
  /(?:^|[;&|]\s*)rm\s+(?:-[A-Za-z]*r[A-Za-z]*f|-[A-Za-z]*f[A-Za-z]*r|--recursive\s+--force|--force\s+--recursive)\s+([^\n;&|]+)/gu
const SAFE_RM_TARGET_RE =
  /^(?:\.?\/?(?:\.cache|\.tmp|dist|coverage|rust\/target)(?:\/|$)|\/(?:private\/)?tmp\/|\/var\/folders\/)/u
const CHMOD_777_RE = /(?:^|[;&|]\s*)chmod\s+(?:-R\s+)?0?777\b/u
const SHELL_EVAL_SUBSHELL_RE = /(?:^|[;&|]\s*)eval\s+["']?\$\(/u
const SECRET_EXFIL_RE =
  /\b(?:curl|wget|nc|ncat)\b[^\n;&|]*(?:\.env\b|\.npmrc\b|id_rsa\b|GITHUB_TOKEN\b|NPM_TOKEN\b)/u

export function evaluateShellSecurityRules(
  stripped: string,
  rawCommand: string,
): HookViolation[] {
  const violations: HookViolation[] = []
  for (const match of rawCommand.matchAll(RM_RF_CMD_RE)) {
    const targets = (match[1] ?? '')
      .trim()
      .split(/\s+/u)
      .filter(tok => tok && !tok.startsWith('-'))
    const unsafe = targets.find(target => !SAFE_RM_TARGET_RE.test(target))
    if (unsafe) {
      violations.push({
        rule: 'unsafe-file-deletion',
        message: `Recursive forced deletion \`rm -rf ${unsafe}\` is blocked outside managed scratch/build directories.`,
        guidance:
          'Use `pnpm run clean`, `pnpm run worktree:sweep`, or target only `.cache/`, `.tmp/`, `dist/`, or `/tmp/`.',
      })
      break
    }
  }
  if (CHMOD_777_RE.test(stripped)) {
    violations.push({
      rule: 'shell-security',
      message:
        'World-writable `chmod 777` is blocked by shell security policy.',
      guidance:
        'Use least-privilege permissions (e.g. `chmod 755` or `chmod 600`).',
    })
  }
  if (SHELL_EVAL_SUBSHELL_RE.test(rawCommand)) {
    violations.push({
      rule: 'shell-security',
      message:
        'Dynamic `eval "$(...)"` execution is blocked by shell security policy.',
      guidance:
        'Avoid shell `eval`; pass explicit arguments or use a typed .mts script.',
    })
  }
  if (SECRET_EXFIL_RE.test(rawCommand)) {
    violations.push({
      rule: 'shell-security',
      message: 'Network command referencing secret files or tokens is blocked.',
      guidance:
        'Never pass `.env`, `.npmrc`, private keys, or tokens to ad-hoc network commands.',
    })
  }
  return violations
}

export function stripQuotedShellArgs(command: string): string {
  let out = ''
  let quote: '' | "'" | '"' = ''
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = ''
        out += "''"
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        i += 1
        continue
      }
      if (ch === '"') {
        quote = ''
        out += '""'
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

export function findShellRedirect(
  command: string,
  extraRules: readonly CommandRedirectRule[] = [],
  hasRust = true,
): CommandRedirectRule | undefined {
  const matchesRule = (rule: CommandRedirectRule) =>
    (!rule.requiresRust || hasRust) && rule.pattern.test(command)
  return (
    COMMAND_REDIRECT_RULES.find(matchesRule) ?? extraRules.find(matchesRule)
  )
}

export function detectShellOutputWrite(
  command: string,
  outputs: ReadonlySet<string>,
  outputDirs: readonly ProtectedOutputDirRule[] = [],
): HookViolation | undefined {
  for (const match of command.matchAll(SHELL_WRITE_TARGET_RE)) {
    const rawTarget = (match[1] ?? '').replace(/^\.\//, '')
    if (
      rawTarget &&
      (outputs.has(rawTarget) ||
        isGeneratedPath(rawTarget) ||
        matchesOutputDirRule(rawTarget, outputDirs))
    ) {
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

export function evaluateShellSafetyRules(
  stripped: string,
  rawCommand: string,
): HookViolation[] {
  const violations: HookViolation[] = []
  if (SHELL_LOOP_RE.test(stripped)) {
    violations.push({
      rule: 'shell-loop',
      message:
        'Ad-hoc shell loop (`for`/`while`/`until`) is blocked under codify.',
      guidance:
        'Encode repeatable iteration in a committed typed .mts script (`pnpm run codify:scaffold`).',
    })
  }
  if (PIPE_TO_RUNTIME_RE.test(stripped)) {
    violations.push({
      rule: 'pipe-to-runtime',
      message:
        'Piping output directly into a shell or script runtime is blocked.',
      guidance:
        'Use a committed .mts script with explicit argument and integrity checks.',
    })
  }
  if (
    PIPED_EXIT_MASKED_RE.test(stripped) &&
    !/set\s+-[a-z]*o\s+pipefail/.test(stripped)
  ) {
    violations.push({
      rule: 'piped-exit-code-masked',
      message:
        'Piping verification commands into a filter masks their exit code.',
      guidance:
        'Run the command directly (with `--json` if needed) or enable `set -o pipefail`.',
    })
  }
  if (UNBOUNDED_GIT_CLONE_RE.test(stripped)) {
    violations.push({
      rule: 'unbounded-git-clone',
      message:
        'Unbounded `git clone` without `--depth` or `--filter` is blocked.',
      guidance:
        'Use `pnpm run upstream:clone` or pass `--depth 1` / `--filter=blob:none`.',
    })
  }
  if (DIRECT_LOCAL_PUBLISH_RE.test(stripped)) {
    violations.push({
      rule: 'direct-local-publish',
      message: 'Direct `npm/pnpm pack` or `publish` is blocked locally.',
      guidance:
        'Use `pnpm run package` for local tarballs or `pnpm run release:prepare` / OIDC CI staging.',
    })
  }
  if (BYPASS_GIT_HOOKS_OR_SIGNING_RE.test(stripped)) {
    violations.push({
      rule: 'forbidden-bypass-git-hooks-or-signing',
      message:
        'Bypassing git hooks or commit signing (`--no-verify` / `--no-gpg-sign`) is blocked.',
      guidance:
        'Fix the underlying hook/signing issue instead of bypassing it.',
    })
  }
  if (GIT_RESET_HARD_RE.test(stripped)) {
    violations.push({
      rule: 'forbidden-git-reset-hard',
      message: 'Destructive `git reset --hard` is blocked.',
      guidance:
        'Use non-destructive git operations or `pnpm run git:push:3-rs` for backup-protected 3-rs updates.',
    })
  }
  if (GIT_CLEAN_FDX_RE.test(stripped)) {
    violations.push({
      rule: 'forbidden-git-clean-fdx',
      message: 'Destructive `git clean -f -d/-x` is blocked.',
      guidance: 'Use `pnpm run clean` for managed repository cleanup.',
    })
  }
  if (BARE_DASH_PNPM_RUN_RE.test(rawCommand)) {
    violations.push({
      rule: 'forbidden-bare-dash-pnpm-run',
      message:
        'Redundant bare `--` separator before flags in `pnpm run do/play` is blocked.',
      guidance:
        'Pass flags directly or use a single `--` only when separating forwarded args.',
    })
  }
  return violations
}

export function evaluateShellRules(
  command: string,
  options: {
    scriptOutputs?: readonly string[] | undefined
    outputDirs?: readonly ProtectedOutputDirRule[] | undefined
    extraRedirects?: readonly CommandRedirectRule[] | undefined
    maxInlineChars?: number | undefined
    hasRust?: boolean | undefined
  } = {},
): HookViolation[] {
  const trimmed = command.trim()
  if (!trimmed) {
    return []
  }
  const stripped = stripQuotedShellArgs(trimmed)
  const violations: HookViolation[] = []
  const outputHit = detectShellOutputWrite(
    trimmed,
    new Set(options.scriptOutputs ?? []),
    options.outputDirs ?? [],
  )
  if (outputHit) {
    violations.push(outputHit)
  }
  const redirect = findShellRedirect(
    stripped,
    options.extraRedirects,
    options.hasRust ?? true,
  )
  if (redirect) {
    violations.push({
      rule: 'canonical-script-redirect',
      message: redirect.reason,
      guidance: `Run \`${redirect.canonicalCommand}\` instead (or discover via \`pnpm run do "<intent>"\`).`,
    })
  }
  if (FORBIDDEN_TOOL_RE.test(stripped)) {
    violations.push({
      rule: 'forbidden-tool-invocation',
      message:
        'Ad-hoc runner (npx/pnpm dlx/tsx/ts-node/corepack/--experimental-strip-types) is blocked.',
      guidance: 'Use `pnpm run <script>` or native `node scripts/...mts`.',
    })
  }
  if (INPLACE_MUTATION_RE.test(stripped)) {
    violations.push({
      rule: 'inline-file-mutation',
      message: 'In-place sed/perl/ruby/awk file rewriting is blocked.',
      guidance:
        'Use structured edits or a committed .mts script under scripts/.',
    })
  }
  if (HEREDOC_RUNTIME_RE.test(stripped)) {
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
  violations.push(...evaluateShellSafetyRules(stripped, trimmed))
  violations.push(...evaluateShellSecurityRules(stripped, trimmed))
  return violations
}
