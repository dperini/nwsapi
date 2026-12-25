export const TIMELESS_HISTORICAL_ARCHIVE_RE =
  /(?:^|\/)(?:journal\.md|changelog\.md|.*\b202\d-\d{2}-\d{2}\b.*|.*-outcome\.md|.*-plan\.md|.*-review.*\.md|survey-.*\.md|upstream-audit\.md|neural-planner-.*\.md|trained-has-planner\.md|docs\/repo\/perf\/review\.md)$/i

export const ALLOW_DIRECTIVE_RE = /timeless-docs:\s*allow/u
export const DATE_HEADER_RE = /^\s*Date:\s*20\d{2}-\d{2}-\d{2}\s*$/iu
const ISO_DATE_RE =
  /\b202[4-9]-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12][0-9]|3[01]))?\b/u
const STAGE_PHASE_RE =
  /\b(?:phases?\s+\d+[A-Za-z]?(?:\s*[-–—]\s*\d+[A-Za-z]?)?|\d+\s+phases)\b/iu
const STAGE_WAVE_RE =
  /\b(?:waves?\s+(?:CF-)?\d+[A-Za-z]?(?:\s*[-–—]\s*(?:CF-)?\d+[A-Za-z]?)?|(?:two|three|four|five|\d+)-wave|cleanup\s+wave)\b/iu
const ROLLOUT_VERSION_RE =
  /\bv\d+(?:\.\d+)?\s+(?:rewrite|implementation|migration|rollout|plan|roadmap|prototype|milestone|cutover)\b/iu
const SHIPPED_RE = /\bshipped\b/iu
const TEMPORAL_QUALIFIER_RE =
  /\b(?:as of today|currently\s+(?:has|supports|uses|passes|fails)|previously\s+(?:had|used|was)|recently\s+(?:added|fixed|updated)|TODO:)/iu

export type TimelessRuleId =
  | 'dated-doc-entry'
  | 'stage-phase-label'
  | 'stage-wave-label'
  | 'rollout-version-label'
  | 'shipped-label'
  | 'temporal-qualifier'

export interface TimelessDocViolation {
  file: string
  line: number
  rule: TimelessRuleId
  match: string
  message: string
}

export function isTimelessDocPath(normalizedPath: string): boolean {
  return (
    normalizedPath === 'AGENTS.md' ||
    normalizedPath === 'README.md' ||
    (normalizedPath.startsWith('agents/') && normalizedPath.endsWith('.md')) ||
    (normalizedPath.startsWith('.claude/skills/') &&
      normalizedPath.endsWith('/SKILL.md')) ||
    (normalizedPath.startsWith('docs/repo/') && normalizedPath.endsWith('.md'))
  )
}

export function stripNonProseTokens(line: string): string {
  return line
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/`[^`]*`/gu, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, ' ')
    .replace(/"[^"]*"/gu, ' ')
}

export function checkTimelessLine(
  file: string,
  lineNum: number,
  line: string,
): TimelessDocViolation[] {
  const hits: TimelessDocViolation[] = []
  if (DATE_HEADER_RE.test(line)) {
    hits.push({
      file,
      line: lineNum,
      rule: 'dated-doc-entry',
      match: line.trim(),
      message: `Remove dated header "${line.trim()}"; keep documentation timeless.`,
    })
    return hits
  }
  const plain = stripNonProseTokens(line)
  const iso = ISO_DATE_RE.exec(plain)
  if (iso) {
    hits.push({
      file,
      line: lineNum,
      rule: 'dated-doc-entry',
      match: iso[0],
      message: `Remove date "${iso[0]}" from governance prose; keep documentation timeless.`,
    })
  }
  const rules: ReadonlyArray<{
    rule: Exclude<TimelessRuleId, 'dated-doc-entry'>
    re: RegExp
    label: string
  }> = [
    { rule: 'stage-phase-label', re: STAGE_PHASE_RE, label: 'phase label' },
    { rule: 'stage-wave-label', re: STAGE_WAVE_RE, label: 'wave label' },
    {
      rule: 'rollout-version-label',
      re: ROLLOUT_VERSION_RE,
      label: 'rollout version label',
    },
    { rule: 'shipped-label', re: SHIPPED_RE, label: '"shipped" phrasing' },
    {
      rule: 'temporal-qualifier',
      re: TEMPORAL_QUALIFIER_RE,
      label: 'temporal phrasing',
    },
  ]
  for (const item of rules) {
    const match = item.re.exec(plain)
    if (match) {
      hits.push({
        file,
        line: lineNum,
        rule: item.rule,
        match: match[0],
        message: `Remove ${item.label} "${match[0]}"; describe current behavior directly.`,
      })
    }
  }
  return hits
}

export function scanTimelessDocsText(
  file: string,
  text: string,
): TimelessDocViolation[] {
  const lines = text.split(/\r?\n/)
  const violations: TimelessDocViolation[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const trimmed = line.trim()
    if (!inFence) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed)
      if (open) {
        inFence = true
        fenceChar = open[1]![0]!
        fenceLen = open[1]!.length
        continue
      }
      if (!ALLOW_DIRECTIVE_RE.test(line)) {
        violations.push(...checkTimelessLine(file, index + 1, line))
      }
      continue
    }
    const close =
      fenceChar === '`'
        ? /^(`{3,})\s*$/.exec(trimmed)
        : /^(~{3,})\s*$/.exec(trimmed)
    if (close && close[1]!.length >= fenceLen) {
      inFence = false
    }
  }
  return violations
}
