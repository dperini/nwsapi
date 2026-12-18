import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export function isTrackedRustFile(filename: string): boolean {
  return (
    filename.endsWith('.rs') ||
    filename.endsWith('.json') ||
    filename.endsWith('.html') ||
    filename.endsWith('.css') ||
    filename.endsWith('.md') ||
    filename === 'Cargo.toml' ||
    filename === 'Cargo.lock' ||
    filename.startsWith('LICENSE')
  )
}

export function collectRustSourceFiles(root = REPO_ROOT): string[] {
  const rustDir = path.join(root, 'rust')
  if (!existsSync(rustDir)) {
    return []
  }
  const files: string[] = []
  const visit = (directory: string) => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, item.name)
      const relative = normalizePath(path.relative(root, absolute))
      if (relative === 'rust/target' || relative.startsWith('rust/target/')) {
        continue
      }
      if (item.isDirectory()) {
        visit(absolute)
      } else if (item.isFile() && isTrackedRustFile(item.name)) {
        files.push(relative)
      }
    }
  }
  visit(rustDir)
  return files.toSorted((left, right) => left.localeCompare(right))
}

export function checkRustGitignore(
  root = REPO_ROOT,
  checkIgnored: (paths: readonly string[], cwd: string) => string[] = (
    paths,
    cwd,
  ) => {
    if (paths.length === 0) {
      return []
    }
    const result = spawnSync('git', ['check-ignore', '--stdin'], {
      cwd,
      input: `${paths.join('\n')}\n`,
      encoding: 'utf8',
    })
    if (result.status !== 0 && result.status !== 1) {
      throw new Error(result.stderr || 'git check-ignore failed')
    }
    return (result.stdout ?? '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
  },
) {
  const startedAt = performance.now()
  const candidates = collectRustSourceFiles(root)
  const ignored = checkIgnored(candidates, root)
  const findings: ResultFinding[] = ignored.map(file => ({
    severity: 'error',
    code: 'GITIGNORED_RUST_FILE',
    file,
    message: `Rust source or manifest is silently ignored by .gitignore: ${file}`,
  }))
  return createResult({
    command: 'rust:gitignore:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { scannedFiles: candidates.length, ignoredCount: ignored.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Add explicit whitelist (!) patterns for the ignored Rust paths in .gitignore.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      json: withDefault(flag('--json'), false),
    }),
    'rust:gitignore:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Verify no Rust source, test, bench, or manifest file under rust/ is silently ignored by .gitignore.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = checkRustGitignore(root)
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
