import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const DEFAULT_TIMELESS_DOC_PATTERNS = [
  'AGENTS.md',
  'README.md',
  'agents/**/*.md',
  'docs/repo/**/*.md',
  '.claude/skills/**/SKILL.md',
] as const

export const TIMELESS_HISTORICAL_ARCHIVE_RE =
  /(?:^|\/)(?:journal\.md|changelog\.md|.*\b202\d-\d{2}-\d{2}\b.*|.*-outcome\.md|.*-plan\.md|.*-review.*\.md|survey-.*\.md|upstream-audit\.md|neural-planner-.*\.md|trained-has-planner\.md|docs\/repo\/perf\/review\.md)$/i

const ALLOW_DIRECTIVE_RE = /timeless-docs:\s*allow/u
const DATE_HEADER_RE = /^\s*Date:\s*20\d{2}-\d{2}-\d{2}\s*$/iu
const ISO_DATE_RE =
  /\b202[4-9]-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12][0-9]|3[01]))?\b/u
const STAGE_PHASE_RE =
  /\b(?:phases?\s+\d+[A-Za-z]?(?:\s*[-–—]\s*\d+[A-Za-z]?)?|\d+\s+phases)\b/iu
const STAGE_WAVE_RE =
  /\b(?:waves?\s+(?:CF-)?\d+[A-Za-z]?(?:\s*[-–—]\s*(?:CF-)?\d+[A-Za-z]?)?|(?:two|three|four|five|\d+)-wave|cleanup\s+wave)\b/iu
const ROLLOUT_VERSION_RE =
  /\bv\d+(?:\.\d+)?\s+(?:rewrite|implementation|migration|rollout|plan|roadmap|prototype|milestone|cutover)\b/iu
const SHIPPED_RE = /\bshipped\b/iu

export interface TimelessDocViolation {
  file: string
  line: number
  rule:
    | 'dated-doc-entry'
    | 'stage-phase-label'
    | 'stage-wave-label'
    | 'rollout-version-label'
    | 'shipped-label'
  match: string
  message: string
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
    rule: Exclude<TimelessDocViolation['rule'], 'dated-doc-entry'>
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

export function cleanTimelessDocsText(text: string): {
  changed: boolean
  text: string
  fixesApplied: number
} {
  let fixesApplied = 0
  const lines = text.split('\n').filter(line => {
    if (DATE_HEADER_RE.test(line)) {
      fixesApplied += 1
      return false
    }
    return true
  })
  const updated = lines
    .map(line => {
      if (ALLOW_DIRECTIVE_RE.test(line)) {
        return line
      }
      const next = line.replace(/\bshipped\b/giu, 'published')
      if (next !== line) {
        fixesApplied += 1
      }
      return next
    })
    .join('\n')
  return { changed: updated !== text, text: updated, fixesApplied }
}

export function collectTimelessDocFiles(
  root = REPO_ROOT,
  patterns: readonly string[] = DEFAULT_TIMELESS_DOC_PATTERNS,
): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    for (const file of globSync(pattern, { cwd: root })) {
      const normalized = normalizePath(file)
      if (
        existsSync(path.join(root, normalized)) &&
        !TIMELESS_HISTORICAL_ARCHIVE_RE.test(normalized)
      ) {
        found.add(normalized)
      }
    }
  }
  return [...found].toSorted((left, right) => left.localeCompare(right))
}

export function checkTimelessDocs(
  root = REPO_ROOT,
  options: {
    patterns?: readonly string[] | undefined
    fix?: boolean | undefined
  } = {},
) {
  const startedAt = performance.now()
  const files = collectTimelessDocFiles(root, options.patterns)
  const violations: TimelessDocViolation[] = []
  let fixedFiles = 0
  for (const file of files) {
    const abs = path.join(root, file)
    let text = readFileSync(abs, 'utf8')
    if (options.fix) {
      const cleaned = cleanTimelessDocsText(text)
      if (cleaned.changed) {
        writeFileSync(abs, cleaned.text, 'utf8')
        text = cleaned.text
        fixedFiles += 1
      }
    }
    violations.push(...scanTimelessDocsText(file, text))
  }
  const findings: ResultFinding[] = violations.map(item => ({
    severity: 'error',
    code: `TIMELESS_DOCS_${item.rule.toUpperCase().replaceAll('-', '_')}`,
    file: `${item.file}:${item.line}`,
    message: item.message,
  }))
  return createResult({
    command: 'codify:timeless-docs:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      scannedFiles: files.length,
      violations: violations.length,
      fixedFiles,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Remove dates, stage/wave labels, or "shipped" wording from governance markdown.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:timeless-docs:check',
      brief: message`Verify governance docs stay timeless (no dated headers, phase/wave labels, or "shipped" phrasing).`,
      description:
        'Check governance markdown files for dated entries and implementation-stage labels.',
      mutates: false,
      extraParsers: {
        fix: withDefault(flag('--fix'), false),
      },
      extraOptions: ['--fix'],
    },
    args,
    values => checkTimelessDocs(root, { fix: values.fix }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
