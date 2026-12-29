import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { REPO_ROOT, isMainModule } from './lib/paths.mts'
import {
  BADGE_ASSET_PATH,
  SOCKET_BADGE_HTML,
  coverageBadgeRef,
  repoGitHubSlug,
} from './lib/coverage-badge.mts'
import { packManifest } from './publish/lib.mjs'

const require = createRequire(import.meta.url)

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
  ['Socket', 'Dev'].join(''),
  ['pu', 'lk'].join(''),
]

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
}

function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, '')
}

function extractHeadings(markdown: string): Set<string> {
  const headings = new Set<string>()
  const counts = new Map<string, number>()
  const stripped = stripCodeBlocks(markdown)
  for (const line of stripped.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+)$/.exec(line)
    if (!match) continue
    const raw = match[1]!.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    const base = slugifyHeading(raw)
    if (!base) continue
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    headings.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return headings
}

export function checkDirectoryLayout(files: string[]): string[] {
  const errors: string[] = []
  for (const file of files) {
    const normalized = file.replace(/\\/g, '/')
    for (const prefix of SEGREGATED_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        errors.push(`Segregated path is forbidden: ${normalized}`)
      }
    }
    if (/(?:^|\/)[^/]*-todo\.md$/i.test(normalized)) {
      errors.push(`Todo markdown file is forbidden: ${normalized}`)
    }
  }
  return errors
}

export function checkMarkdownLinks(root: string, mdFiles: string[]): string[] {
  const errors: string[] = []
  const headingCache = new Map<string, Set<string>>()
  const linkRe = /(?<!!)\[[^\]]+\]\(([^)]+)\)/g

  for (const rel of mdFiles) {
    const full = path.join(root, rel)
    if (!existsSync(full)) continue
    const content = stripCodeBlocks(readFileSync(full, 'utf8'))
    for (const match of content.matchAll(linkRe)) {
      const targetRaw = match[1]!.trim()
      if (
        !targetRaw ||
        targetRaw.startsWith('http://') ||
        targetRaw.startsWith('https://') ||
        targetRaw.startsWith('mailto:') ||
        targetRaw.startsWith('#')
      ) {
        continue
      }
      const [filePart, anchorPart] = targetRaw.split('#')
      if (!filePart) continue
      const resolved = path.resolve(path.dirname(full), filePart)
      if (!existsSync(resolved)) {
        errors.push(`Broken Markdown link in ${rel}: ${targetRaw}`)
        continue
      }
      if (anchorPart && resolved.endsWith('.md')) {
        let headings = headingCache.get(resolved)
        if (!headings) {
          headings = extractHeadings(readFileSync(resolved, 'utf8'))
          headingCache.set(resolved, headings)
        }
        if (!headings.has(anchorPart)) {
          errors.push(`Broken Markdown anchor in ${rel}: ${targetRaw}`)
        }
      }
    }
  }
  return errors
}

export function checkCacheDefaultsDocs(root: string): string[] {
  const errors: string[] = []
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  try {
    const factory = require(path.join(root, 'src/nwsapi.js')) as (
      global: Window,
    ) => { configure(name: string): number }
    const engine = factory(dom.window as unknown as Window)
    const limit = engine.configure('CACHE_LIMIT')
    const bytes = engine.configure('CACHE_BYTES')
    const mib = bytes / (1024 * 1024)

    const readme = readFileSync(path.join(root, 'README.md'), 'utf8')
    if (!readme.includes(`\`${limit}\` entries`)) {
      errors.push(`README.md does not document CACHE_LIMIT default ${limit}.`)
    }
    if (!readme.includes(`\`${mib} * 1024 * 1024\` estimated bytes`)) {
      errors.push(`README.md does not document CACHE_BYTES default ${mib} * 1024 * 1024.`)
    }

    const perfDocPath = path.join(root, 'docs/perf/selector-cache-admission.md')
    if (existsSync(perfDocPath)) {
      const perfDoc = readFileSync(perfDocPath, 'utf8')
      const formattedLimit = limit.toLocaleString('en-US')
      if (!perfDoc.includes(`current defaults are ${formattedLimit} entries and ${mib} MiB`)) {
        errors.push(
          `docs/perf/selector-cache-admission.md does not match defaults (${formattedLimit} entries, ${mib} MiB).`,
        )
      }
    }
  } finally {
    dom.window.close()
  }
  return errors
}

export function checkVersionSync(root: string): string[] {
  const errors: string[] = []
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    version: string
  }
  const bower = JSON.parse(readFileSync(path.join(root, 'bower.json'), 'utf8')) as {
    version: string
  }
  const buildVersion = readFileSync(path.join(root, 'build/VERSION'), 'utf8').trim()
  const buildHeader = readFileSync(path.join(root, 'build/HEADER'), 'utf8')
  const srcHeader = readFileSync(path.join(root, 'src/nwsapi.js'), 'utf8').slice(0, 512)

  if (bower.version !== pkg.version) {
    errors.push(`bower.json version ${bower.version} !== package.json ${pkg.version}`)
  }
  if (buildVersion !== pkg.version) {
    errors.push(`build/VERSION ${buildVersion} !== package.json ${pkg.version}`)
  }
  if (!buildHeader.includes(`NWSAPI ${pkg.version}`)) {
    errors.push(`build/HEADER missing NWSAPI ${pkg.version}`)
  }
  if (!srcHeader.includes(`Version: ${pkg.version}`)) {
    errors.push(`src/nwsapi.js header missing Version: ${pkg.version}`)
  }
  return errors
}

export function checkPackageManifest(root: string): string[] {
  const errors: string[] = []
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    main?: string
    scripts?: Record<string, string>
  }
  const packed = packManifest(pkg) as Record<string, unknown>
  for (const forbidden of [
    'scripts',
    'devDependencies',
    'packageManager',
  ]) {
    if (forbidden in packed) {
      errors.push(`packManifest leaked ${forbidden}`)
    }
  }
  if (!pkg.main || !existsSync(path.resolve(root, pkg.main + '.js'))) {
    errors.push(`package.json main does not resolve to src/nwsapi.js`)
  }
  for (const scriptName of ['typecheck', 'check', 'lint', 'test', 'cover']) {
    if (!pkg.scripts?.[scriptName]) {
      errors.push(`package.json missing required script '${scriptName}'`)
    }
  }
  return errors
}

export function checkWorkflows(root: string): string[] {
  const errors: string[] = []
  const workflowFiles: string[] = []
  const workflowsDir = path.join(root, '.github/workflows')
  if (existsSync(workflowsDir)) {
    for (const name of readdirSync(workflowsDir)) {
      if (name.endsWith('.yml') || name.endsWith('.yaml')) {
        workflowFiles.push(path.join('.github/workflows', name))
      }
    }
  }
  const actionsDir = path.join(root, '.github/actions')
  if (existsSync(actionsDir)) {
    for (const entry of readdirSync(actionsDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && (entry.name.endsWith('.yml') || entry.name.endsWith('.yaml'))) {
        workflowFiles.push(path.relative(root, path.join(entry.parentPath, entry.name)))
      }
    }
  }

  for (const rel of workflowFiles) {
    const content = readFileSync(path.join(root, rel), 'utf8')
    if (rel.startsWith('.github/workflows/') && !/^permissions:/m.test(content)) {
      errors.push(`Workflow ${rel} missing top-level permissions:`)
    }
    for (const match of content.matchAll(/uses:\s*([^\s#]+)/g)) {
      const ref = match[1]!
      if (ref.startsWith('./') || ref.startsWith('../')) continue
      if (!/@[0-9a-f]{40}$/.test(ref)) {
        errors.push(`Unpinned action in ${rel}: ${ref}`)
      }
    }
    if (new RegExp(`\\b${['Expand', 'Archive'].join('-')}\\b`, 'i').test(content)) {
      errors.push(`Workflow ${rel} uses forbidden PowerShell archive cmdlet`)
    }
    if (/--globalconfig[^\n]*\.npmrc/.test(content)) {
      errors.push(`Workflow ${rel} passes .npmrc to --globalconfig`)
    }
  }

  const ciPath = path.join(root, '.github/workflows/ci.yml')
  if (existsSync(ciPath)) {
    const ci = readFileSync(ciPath, 'utf8')
    for (const cmd of ['npm run lint', 'npm test', 'npm run cover']) {
      if (!ci.includes(cmd)) {
        errors.push(`.github/workflows/ci.yml missing '${cmd}'`)
      }
    }
  }
  return errors
}

export function checkForbiddenResidue(root: string, files: string[]): string[] {
  const errors: string[] = []
  for (const rel of files) {
    const normalized = rel.replace(/\\/g, '/')
    if (
      normalized.startsWith('node_modules/') ||
      normalized.startsWith('.cache/') ||
      normalized.startsWith('upstream/') ||
      /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|tgz)$/i.test(normalized)
    ) {
      continue
    }
    const full = path.join(root, rel)
    if (!existsSync(full)) continue
    const content = readFileSync(full, 'utf8')
    for (const token of FORBIDDEN_TOKENS) {
      if (content.includes(token)) {
        errors.push(`Forbidden token '${token}' found in ${normalized}`)
      }
    }
  }
  return errors
}

export function checkCommitConventions({
  subject,
  gpgSignConfig,
}: {
  subject: string
  gpgSignConfig?: string
}): string[] {
  const errors: string[] = []
  const trimmed = subject.trim()
  const conventionalRe =
    /^(?:(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^)]+\))?!?: .+|Merge pull request #\d+|Merge [0-9a-f]{40} into [0-9a-f]{40})$/
  if (!conventionalRe.test(trimmed)) {
    errors.push(`Commit subject does not follow Conventional Commits: ${trimmed}`)
  }
  if (gpgSignConfig === 'false') {
    errors.push('git config commit.gpgsign must not be false')
  }
  return errors
}

function listTrackedFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files'], {
      cwd: root,
      encoding: 'utf8',
    })
    return out.split(/\r?\n/).filter(Boolean)
  } catch {
    return []
  }
}

export function checkReadmeBadges(root: string): string[] {
  const errors: string[] = []
  const readmePath = path.join(root, 'README.md')
  const badgePath = path.join(root, BADGE_ASSET_PATH)
  if (!existsSync(readmePath)) {
    return ['Missing README.md']
  }
  const readme = readFileSync(readmePath, 'utf8')
  if (/img\.shields\.io/i.test(readme)) {
    errors.push('README.md must not reference img.shields.io badges.')
  }
  if (!existsSync(badgePath)) {
    errors.push(`Missing generated coverage badge at ${BADGE_ASSET_PATH}. Run npm run cover:badge.`)
  } else {
    const svg = readFileSync(badgePath, 'utf8')
    if (!/aria-label="Coverage: \d+%"/.test(svg)) {
      errors.push(`${BADGE_ASSET_PATH} must contain aria-label="Coverage: <pct>%".`)
    }
    const expectedRef = coverageBadgeRef(repoGitHubSlug(root), svg)
    if (!readme.includes(expectedRef)) {
      errors.push(`README.md coverage badge is stale or missing. Expected: ${expectedRef}`)
    }
  }
  if (!readme.includes(SOCKET_BADGE_HTML)) {
    errors.push('README.md must include the linked Socket score badge.')
  }
  return errors
}

export function runAllChecks(root = REPO_ROOT): string[] {
  const tracked = listTrackedFiles(root)
  const mdFiles = ['README.md', 'SECURITY.md', ...tracked.filter(f => f.startsWith('docs/') && f.endsWith('.md'))]
  const uniqueMd = [...new Set(mdFiles)]

  let subject = 'ci: check'
  let gpgSignConfig = ''
  try {
    subject = execFileSync('git', ['log', '-1', '--pretty=%s'], {
      cwd: root,
      encoding: 'utf8',
    })
    if (/^Merge [0-9a-f]{40} into [0-9a-f]{40}$/.test(subject.trim())) {
      try {
        subject = execFileSync('git', ['log', '-1', '--pretty=%s', 'HEAD^2'], {
          cwd: root,
          encoding: 'utf8',
        })
      } catch {
        // Shallow clone: fall back to merge commit subject
      }
    }
    gpgSignConfig = execFileSync('git', ['config', '--get', 'commit.gpgsign'], {
      cwd: root,
      encoding: 'utf8',
    }).trim()
  } catch {
    // Ignore when outside git or unset
  }

  return [
    ...checkDirectoryLayout(tracked),
    ...checkMarkdownLinks(root, uniqueMd),
    ...checkCacheDefaultsDocs(root),
    ...checkVersionSync(root),
    ...checkPackageManifest(root),
    ...checkWorkflows(root),
    ...checkForbiddenResidue(root, tracked),
    ...checkReadmeBadges(root),
    ...checkCommitConventions({ subject, gpgSignConfig }),
  ]
}

if (isMainModule(import.meta.url)) {
  const errors = runAllChecks()
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`[check] ${error}`)
    }
    process.exitCode = 1
  }
}
