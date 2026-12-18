import type { HookViolation } from './rules.mts'

export interface ProtectedOutputDirRule {
  dir: string
  ext: string
  recursive?: boolean | undefined
}

const TIMELESS_DOC_FORBIDDEN_RE =
  /\b(?:as of today|currently\s+(?:has|supports|uses|passes|fails)|previously\s+(?:had|used|was)|recently\s+(?:added|fixed|updated)|TODO:)/i
const HISTORICAL_ARCHIVE_RE =
  /(?:^|\/)(?:journal\.md|changelog\.md|.*\b202\d-\d{2}-\d{2}\b.*|.*-outcome\.md|.*-plan\.md|.*-review.*\.md)$/i
const SOURCE_INVARIANT_RULES: ReadonlyArray<{
  pattern: RegExp
  message: string
  guidance: string
}> = [
  {
    pattern: /from\s+['"]node:fs\/promises['"]/u,
    message: 'Importing `node:fs/promises` violates repo oxlint policy.',
    guidance: 'Use synchronous `node:fs` helpers unless explicitly exempt.',
  },
  {
    pattern: /\/\/\s*(?:TODO|FIXME)\b/u,
    message: 'TODO/FIXME comments are forbidden by `nwsapi/no-todo-comments`.',
    guidance: 'Resolve the work or track it in a formal issue/plan.',
  },
  {
    pattern: /\bdebugger\s*;?/u,
    message: '`debugger` statements are forbidden in source and script files.',
    guidance: 'Remove the `debugger` statement before writing.',
  },
]

export function isGeneratedPath(relPath: string): boolean {
  return /(?:^|\/)[^/]+\.generated\.[^/]+$/u.test(relPath)
}

export function matchesOutputDirRule(
  relPath: string,
  rules: readonly ProtectedOutputDirRule[],
): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  return rules.some(rule => {
    const prefix = `${rule.dir.replace(/\\/g, '/').replace(/\/$/, '')}/`
    if (!normalized.startsWith(prefix) || !normalized.endsWith(rule.ext)) {
      return false
    }
    return rule.recursive || !normalized.slice(prefix.length).includes('/')
  })
}

export function evaluateWriteContentRules(
  normalizedPath: string,
  content: string,
): HookViolation[] {
  if (!content) {
    return []
  }
  const violations: HookViolation[] = []
  const isTimelessDoc =
    normalizedPath === 'AGENTS.md' ||
    normalizedPath.startsWith('agents/') ||
    normalizedPath.startsWith('.claude/skills/') ||
    (normalizedPath.startsWith('docs/repo/') && normalizedPath.endsWith('.md'))
  if (
    isTimelessDoc &&
    !HISTORICAL_ARCHIVE_RE.test(normalizedPath) &&
    TIMELESS_DOC_FORBIDDEN_RE.test(content)
  ) {
    violations.push({
      rule: 'timeless-docs',
      message: `Temporal phrasing detected in "${normalizedPath}".`,
      guidance:
        'Write evergreen present-tense documentation without temporal qualifiers ("as of today", "currently", "recently added").',
    })
  }
  const isRepoTs =
    (normalizedPath.startsWith('src/') ||
      normalizedPath.startsWith('scripts/')) &&
    normalizedPath.endsWith('.mts')
  if (isRepoTs) {
    for (const rule of SOURCE_INVARIANT_RULES) {
      if (rule.pattern.test(content)) {
        violations.push({
          rule: 'source-invariants',
          message: `${normalizedPath}: ${rule.message}`,
          guidance: rule.guidance,
        })
      }
    }
  }
  return violations
}

export function evaluateWriteRules(
  relPath: string,
  scriptOutputs: readonly string[] = [],
  content?: string | undefined,
): HookViolation[] {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized) {
    return []
  }
  const violations: HookViolation[] = []
  if (scriptOutputs.includes(normalized) || isGeneratedPath(normalized)) {
    violations.push({
      rule: 'script-output-write',
      message: `Direct edit/write to generated output "${normalized}" is blocked.`,
      guidance:
        'Update its owning .mts generator in .config/script-outputs.json and regenerate it.',
    })
  }
  if (content) {
    violations.push(...evaluateWriteContentRules(normalized, content))
  }
  return violations
}
