import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const DEFAULT_PROSE_RECIPE_PATTERNS = [
  'AGENTS.md',
  'README.md',
  'agents/**/*.md',
  'docs/repo/**/*.md',
  'docs/shared/**/*.md',
  '.claude/skills/**/*.md',
  'rust/**/*.md',
] as const

export const HISTORICAL_ARCHIVE_RE =
  /(?:^|\/)(?:journal\.md|changelog\.md|.*\b202\d-\d{2}-\d{2}\b.*|.*-outcome\.md|.*-plan\.md|.*-review.*\.md|survey-.*\.md|upstream-audit\.md|neural-planner-.*\.md|trained-has-planner\.md|docs\/repo\/perf\/review\.md)$/i

const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh'])
const ALLOW_DIRECTIVE = /<!--\s*code-is-law:\s*allow-shell\s*-->/u
const LOOP_PATTERN = /\b(?:for|while)\s+[^\n]+(?:\n\s*|;\s*)do\b/u
const EVAL_PATTERN =
  /\b(?:node|python3?|perl|ruby|bash|sh|zsh)\s+(?:-e|--eval|-c)\s+/u
const HEREDOC_PATTERN =
  /\b(?:node|python3?|bash|sh|zsh|ruby|perl)\b[^\n]*<<-?\s*['"]?[A-Za-z0-9_]+['"]?/u
const FORBIDDEN_RUNNER_PATTERN =
  /(?:^|[;&|(]\s*)(?:(?:npx|tsx|ts-node|corepack)\b|pnpm\s+dlx\b)|\bnode\b[^\n;&|]*--experimental-strip-types\b/mu

export interface ProseRecipeViolation {
  file: string
  line: number
  rule:
    | 'long-shell-recipe'
    | 'inline-shell-loop'
    | 'inline-eval-recipe'
    | 'inline-heredoc-recipe'
    | 'forbidden-prose-runner'
  message: string
}

export function evaluateProseShellBlock(
  file: string,
  startLine: number,
  bodyLines: readonly string[],
  maxLines: number,
): ProseRecipeViolation | undefined {
  const commandLines = bodyLines.filter(line => {
    const trimmed = line.trim()
    return trimmed.length > 0 && !trimmed.startsWith('#')
  })
  const joined = commandLines.join('\n')
  if (EVAL_PATTERN.test(joined)) {
    return {
      file,
      line: startLine,
      rule: 'inline-eval-recipe',
      message:
        'Markdown shell block embeds an inline eval command; move it to a committed .mts script.',
    }
  }
  if (HEREDOC_PATTERN.test(joined)) {
    return {
      file,
      line: startLine,
      rule: 'inline-heredoc-recipe',
      message:
        'Markdown shell block embeds a heredoc script; move it to a committed .mts script.',
    }
  }
  if (LOOP_PATTERN.test(joined)) {
    return {
      file,
      line: startLine,
      rule: 'inline-shell-loop',
      message:
        'Markdown shell block embeds a shell loop; move imperative logic into a committed .mts script.',
    }
  }
  if (FORBIDDEN_RUNNER_PATTERN.test(joined)) {
    return {
      file,
      line: startLine,
      rule: 'forbidden-prose-runner',
      message:
        'Markdown shell block uses a forbidden runner (npx/pnpm dlx/tsx/ts-node/corepack); use pnpm run scripts.',
    }
  }
  if (commandLines.length > maxLines) {
    return {
      file,
      line: startLine,
      rule: 'long-shell-recipe',
      message: `Markdown shell block has ${commandLines.length} command lines (limit ${maxLines}); move it into a committed .mts script.`,
    }
  }
  return undefined
}

export function scanProseRecipeText(
  file: string,
  text: string,
  maxLines = 6,
): ProseRecipeViolation[] {
  const lines = text.split(/\r?\n/)
  const violations: ProseRecipeViolation[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let fenceLang = ''
  let fenceStart = 0
  let allowed = false
  let buffer: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const trimmed = line.trim()
    if (!inFence) {
      const open = /^(`{3,}|~{3,})([a-zA-Z0-9_-]*)\s*$/u.exec(trimmed)
      if (open) {
        inFence = true
        fenceChar = open[1]![0]!
        fenceLen = open[1]!.length
        fenceLang = open[2]!.toLowerCase()
        fenceStart = index + 1
        allowed = index > 0 && ALLOW_DIRECTIVE.test(lines[index - 1]!)
        buffer = []
      }
      continue
    }
    const closeMatch =
      fenceChar === '`'
        ? /^(`{3,})\s*$/u.exec(trimmed)
        : /^(~{3,})\s*$/u.exec(trimmed)
    if (closeMatch && closeMatch[1]!.length >= fenceLen) {
      if (SHELL_LANGS.has(fenceLang) && !allowed) {
        const hit = evaluateProseShellBlock(file, fenceStart, buffer, maxLines)
        if (hit) {
          violations.push(hit)
        }
      }
      inFence = false
      buffer = []
      continue
    }
    buffer.push(line)
  }
  return violations
}

export function collectProseRecipeFiles(
  root = REPO_ROOT,
  patterns: readonly string[] = DEFAULT_PROSE_RECIPE_PATTERNS,
): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    for (const file of globSync(pattern, { cwd: root })) {
      const normalized = normalizePath(file)
      const abs = path.join(root, normalized)
      if (
        existsSync(abs) &&
        statSync(abs).isFile() &&
        !HISTORICAL_ARCHIVE_RE.test(normalized)
      ) {
        found.add(normalized)
      }
    }
  }
  return [...found].toSorted((left, right) => left.localeCompare(right))
}

export function checkProseRecipes(
  root = REPO_ROOT,
  options: {
    patterns?: readonly string[] | undefined
    maxLines?: number | undefined
  } = {},
) {
  const startedAt = performance.now()
  const files = collectProseRecipeFiles(root, options.patterns)
  const violations: ProseRecipeViolation[] = []
  for (const file of files) {
    const text = readFileSync(path.join(root, file), 'utf8')
    violations.push(...scanProseRecipeText(file, text, options.maxLines ?? 6))
  }
  const findings: ResultFinding[] = violations.map(item => ({
    severity: 'error',
    code: `PROSE_RECIPE_${item.rule.toUpperCase().replaceAll('-', '_')}`,
    file: `${item.file}:${item.line}`,
    message: item.message,
  }))
  return createResult({
    command: 'codify:prose:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { scannedFiles: files.length, violations: violations.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Move imperative shell recipes out of markdown docs into committed .mts scripts.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:prose:check',
      brief: message`Enforce prose-vs-code discipline by flagging imperative shell loops, evals, heredocs, and long recipes in agent docs.`,
      description:
        'Flag imperative shell recipes embedded in AGENTS.md, agents/, and skill docs.',
      mutates: false,
    },
    args,
    () => checkProseRecipes(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
