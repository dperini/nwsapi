import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { normalizePath, REPO_ROOT } from '../lib/paths.mts'
import type { ResultFinding } from '../lib/result.mts'

const SEGREGATED_PREFIXES = [
  'docs/repo/',
  'docs/shared/',
  '.config/repo/',
  '.github/actions/repo/',
  'assets/repo/',
  'test/repo/',
]

const FORBIDDEN_TOKENS = [
  ['wheel', 'house'].join(''),
  ['sdx', 'gen'].join(''),
  ['ultra', 'think'].join(''),
  ['node-', 'smol'].join(''),
  ['node:', 'smol'].join(''),
  ['abi', 'tious'].join(''),
  ['pu', 'lk'].join(''),
]

export function checkDirectoryLayout(
  files: readonly string[],
): ResultFinding[] {
  const findings: ResultFinding[] = []
  for (const file of files) {
    const normalized = normalizePath(file)
    for (const prefix of SEGREGATED_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        findings.push({
          severity: 'error',
          code: 'SEGREGATED_LAYOUT_PATH',
          file: normalized,
          message: `Segregated path is forbidden: ${normalized}`,
        })
      }
    }
    if (/(?:^|\/)[^/]*-todo\.md$/i.test(normalized)) {
      findings.push({
        severity: 'error',
        code: 'FORBIDDEN_TODO_MARKDOWN',
        file: normalized,
        message: `Todo markdown file is forbidden: ${normalized}`,
      })
    }
  }
  return findings
}

export function checkForbiddenResidue(
  root: string,
  files: readonly string[],
): ResultFinding[] {
  const findings: ResultFinding[] = []
  for (const rel of files) {
    const normalized = normalizePath(rel)
    if (
      normalized.startsWith('node_modules/') ||
      normalized.startsWith('.cache/') ||
      normalized.startsWith('upstream/') ||
      /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|tgz|mp3|mp4|wasm|pt)$/i.test(
        normalized,
      )
    ) {
      continue
    }
    const full = path.join(root, rel)
    if (!existsSync(full)) {
      continue
    }
    const raw = readFileSync(full, 'utf8')
    const content = raw
      .replace(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+/g, '')
      .toLowerCase()
    for (const token of FORBIDDEN_TOKENS) {
      if (content.includes(token.toLowerCase())) {
        findings.push({
          severity: 'error',
          code: 'FORBIDDEN_RESIDUE_TOKEN',
          file: normalized,
          message: `Forbidden token '${token}' found in ${normalized}`,
        })
      }
    }
  }
  return findings
}

export function checkCacheDefaultsDocs(root: string): ResultFinding[] {
  const findings: ResultFinding[] = []
  const runtimePath = path.join(root, 'src/core/initialize/runtime.mts')
  const reportPath = path.join(root, 'scripts/bench/cache/report.mts')
  if (!existsSync(runtimePath) || !existsSync(reportPath)) {
    return findings
  }
  const runtime = readFileSync(runtimePath, 'utf8')
  const report = readFileSync(reportPath, 'utf8')
  if (
    runtime.includes('CACHE_LIMIT: 4096') &&
    runtime.includes('CACHE_BYTES: 4 * 1024 * 1024') &&
    !report.includes('4,096 entries and 4MiB')
  ) {
    findings.push({
      severity: 'error',
      code: 'CACHE_DEFAULTS_DOC_DRIFT',
      file: 'scripts/bench/cache/report.mts',
      message:
        'scripts/bench/cache/report.mts must document 4,096 entries and 4MiB matching src/core/initialize/runtime.mts.',
    })
  }
  return findings
}

export function checkCommitConventions({
  subject,
  gpgSignConfig,
}: {
  subject: string
  gpgSignConfig?: string
}): ResultFinding[] {
  const findings: ResultFinding[] = []
  const trimmed = subject.trim()
  const conventionalRe =
    /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^)]+\))?!?: .+|Merge pull request #\d+/
  if (!conventionalRe.test(trimmed)) {
    findings.push({
      severity: 'error',
      code: 'NON_CONVENTIONAL_COMMIT',
      message: `Commit subject does not follow Conventional Commits: ${trimmed}`,
    })
  }
  if (gpgSignConfig === 'false') {
    findings.push({
      severity: 'error',
      code: 'GPG_SIGN_DISABLED',
      message: 'git config commit.gpgsign must not be false',
    })
  }
  return findings
}

export function listTrackedFiles(root: string): string[] {
  try {
    return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean)
  } catch {
    return []
  }
}

export function checkReadmeBadges(root: string): ResultFinding[] {
  const findings: ResultFinding[] = []
  const readmePath = path.join(root, 'README.md')
  if (!existsSync(readmePath)) {
    return findings
  }
  const readme = readFileSync(readmePath, 'utf8')
  if (/img\.shields\.io/i.test(readme)) {
    findings.push({
      severity: 'error',
      code: 'FORBIDDEN_SHIELDS_BADGE',
      file: 'README.md',
      message: 'README.md must not reference img.shields.io badges.',
    })
  }
  if (
    !readme.includes(
      '<a href="https://socket.dev/npm/package/nwsapi"><picture><img src="https://socket.dev/api/badge/npm/package/nwsapi" height="20" alt="Socket Badge" /></picture></a>',
    )
  ) {
    findings.push({
      severity: 'error',
      code: 'MISSING_SOCKET_BADGE',
      file: 'README.md',
      message: 'README.md must include the linked Socket score badge.',
    })
  }
  return findings
}

export function collectRepositoryGuardrailFindings(
  root = REPO_ROOT,
): ResultFinding[] {
  const tracked = listTrackedFiles(root)
  const findings: ResultFinding[] = [
    ...checkDirectoryLayout(tracked),
    ...checkForbiddenResidue(root, tracked),
    ...checkCacheDefaultsDocs(root),
    ...checkReadmeBadges(root),
  ]
  try {
    const subject = execFileSync('git', ['log', '-1', '--pretty=%s'], {
      cwd: root,
      encoding: 'utf8',
    })
    const gpgSignConfig = execFileSync(
      'git',
      ['config', '--get', 'commit.gpgsign'],
      { cwd: root, encoding: 'utf8' },
    ).trim()
    findings.push(...checkCommitConventions({ subject, gpgSignConfig }))
  } catch {
    // Ignore when outside git or unset
  }
  return findings
}
