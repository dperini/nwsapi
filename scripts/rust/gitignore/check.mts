import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export function isTrackedRustFile(filename: string): boolean {
  return (
    filename.endsWith('.rs') ||
    filename.endsWith('.toml') ||
    filename.endsWith('.json') ||
    filename.endsWith('.html') ||
    filename.endsWith('.css') ||
    filename.endsWith('.md') ||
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
      throw new Error((result.stderr || 'git check-ignore failed').trim())
    }
    return (result.stdout ?? '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
  },
) {
  const startedAt = performance.now()
  const candidates = collectRustSourceFiles(root)
  let ignored: string[]
  try {
    ignored = checkIgnored(candidates, root)
  } catch (error) {
    return createResult({
      command: 'rust:gitignore:check',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'GIT_CHECK_IGNORE_FAILED',
          file: '.gitignore',
          message: `Could not evaluate .gitignore rules: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      data: { scannedFiles: candidates.length, ignoredCount: 0 },
      nextAction: 'Run rust:gitignore:check inside a valid Git checkout.',
    })
  }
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

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:gitignore:check',
      brief: message`Verify no Rust source, test, bench, or manifest file under rust/ is silently ignored by .gitignore.`,
      description:
        'Check that no tracked Rust source or manifest file is silently ignored by .gitignore.',
      mutates: false,
    },
    args,
    () => checkRustGitignore(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
