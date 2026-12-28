import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO_ROOT } from '../../../scripts/lib/paths.mts'
import { expect, test } from 'vitest'
import {
  checkStagedFiles,
  createStagedSnapshot,
} from '../../../scripts/git/staged-check.mts'

function runGit(root: string, args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

function writeFile(root: string, file: string, content: string) {
  const target = path.join(root, file)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function copyLintContext(root: string) {
  const files = [
    'scripts/lint.mts',
    'scripts/lint/binary.mts',
    'scripts/lint/config.mts',
    'scripts/lint/files.mts',
    'scripts/lib/is-agent.mts',
    'scripts/lib/paths.mts',
    'scripts/lib/run-node.mts',
    'scripts/lib/external-git-environment.mts',
    'scripts/lib/run-tool.mts',
    'scripts/lib/platform.mts',
    'scripts/lib/tool-process.mts',
    'scripts/lib/tool-worker.mts',
    'scripts/lib/tooling-scope.mts',
    'scripts/develop/process.mts',
    'scripts/git/staged-check.mts',
    'scripts/format.mts',
    'scripts/bench/compare/fixture.mts',
    'scripts/bench/compare/options.mts',
    'scripts/bench/compare/report.mts',
    'scripts/bench/comparison.mts',
    '.config/oxfmt.json',
    '.config/oxlint.json',
    '.config/oxlint.ci.json',
    '.config/tsconfig.check.json',
    '.config/oxlint/complexity.json',
    ...globSync('.config/oxlint-plugin/**/*.mts', { cwd: REPO_ROOT }),
    'package.json',
  ]
  for (const file of files) {
    const target = path.join(root, file)
    mkdirSync(path.dirname(target), { recursive: true })
    copyFileSync(path.join(REPO_ROOT, file), target)
  }
  const oxlintPath = path.join(root, '.config/oxlint.json')
  const oxlint = JSON.parse(readFileSync(oxlintPath, 'utf8')) as {
    rules?: Record<string, unknown>
  }
  oxlint.rules = {
    ...(oxlint.rules ?? {}),
    'nwsapi/no-missing-relative-path': 'off',
  }
  writeFileSync(oxlintPath, JSON.stringify(oxlint, null, 2) + '\n')
}

function createGitFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-staged-check-test-'))
  try {
    runGit(root, ['init', '-q'])
    runGit(root, ['config', 'user.name', 'Staged check test'])
    runGit(root, ['config', 'user.email', 'staged-check@example.invalid'])
    runGit(root, ['config', 'commit.gpgsign', 'false'])
    copyLintContext(root)
    symlinkSync(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(root, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    execFileSync(
      process.execPath,
      [
        'node_modules/oxfmt/bin/oxfmt',
        '--config',
        '.config/oxfmt.json',
        '.config/oxlint.json',
      ],
      { cwd: root, stdio: 'ignore' },
    )
    writeFile(root, 'src/staged.mts', 'export const value = 1\n')
    runGit(root, ['add', '-A'])
    runGit(root, ['commit', '-m', 'fixture'])
    return root
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

test('snapshot exports index bytes without changing staged or worktree files', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-staged-check-test-'))
  const snapshotRoots: string[] = []
  try {
    runGit(root, ['init', '-q'])
    runGit(root, ['config', 'user.name', 'Staged check test'])
    runGit(root, ['config', 'user.email', 'staged-check@example.invalid'])
    runGit(root, ['config', 'commit.gpgsign', 'false'])
    mkdirSync(path.join(root, 'node_modules'))
    writeFile(root, 'src/staged.mts', 'export const value = 1\n')
    writeFile(root, 'scripts/fixture.mts', 'export const shared = 1\n')
    runGit(root, ['add', '--', 'src/staged.mts', 'scripts/fixture.mts'])
    runGit(root, ['commit', '-m', 'fixture'])
    writeFile(root, 'src/staged.mts', 'export const value = 2\n')
    runGit(root, ['add', '--', 'src/staged.mts'])
    writeFile(root, 'src/staged.mts', 'export const value = 3\n')
    const stagedPathsBefore = runGit(root, ['diff', '--cached', '--name-only'])
    const worktreePathsBefore = runGit(root, ['diff', '--name-only'])

    const snapshot = createStagedSnapshot(root)
    snapshotRoots.push(snapshot)
    expect(
      readFileSync(path.join(snapshot, 'scripts/fixture.mts'), 'utf8'),
    ).toBe('export const shared = 1\n')

    expect(readFileSync(path.join(snapshot, 'src/staged.mts'), 'utf8')).toBe(
      'export const value = 2\n',
    )
    expect(readFileSync(path.join(root, 'src/staged.mts'), 'utf8')).toBe(
      'export const value = 3\n',
    )
    expect(runGit(root, ['show', ':src/staged.mts'])).toBe(
      'export const value = 2\n',
    )
    expect(runGit(root, ['diff', '--cached', '--name-only'])).toBe(
      stagedPathsBefore,
    )
    expect(runGit(root, ['diff', '--name-only'])).toBe(worktreePathsBefore)
  } finally {
    for (const snapshot of snapshotRoots) {
      rmSync(snapshot, { recursive: true, force: true })
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('package changes run full staged lint with imported shared context', async () => {
  const root = createGitFixture()
  try {
    writeFile(root, 'src/staged.mts', 'export const value = 2\n')
    runGit(root, ['add', '--', 'src/staged.mts'])
    writeFile(root, 'src/staged.mts', 'export const value = 3\n')
    const manifest = JSON.parse(
      readFileSync(path.join(root, 'package.json'), 'utf8'),
    )
    manifest.description = 'Staged fixture package'
    writeFile(root, 'package.json', JSON.stringify(manifest, null, 2) + '\n')
    const formatterConfig = JSON.parse(
      readFileSync(path.join(root, '.config/oxfmt.json'), 'utf8'),
    )
    formatterConfig.overrides.push({
      files: ['__fixture__/**/*.mts'],
      options: { printWidth: 81 },
    })
    writeFile(
      root,
      '.config/oxfmt.json',
      JSON.stringify(formatterConfig, null, 2) + '\n',
    )
    execFileSync(
      process.execPath,
      [
        'node_modules/oxfmt/bin/oxfmt',
        '--config',
        '.config/oxfmt.json',
        '.config/oxfmt.json',
      ],
      { cwd: root, stdio: 'ignore' },
    )
    runGit(root, ['add', '--', 'package.json', '.config/oxfmt.json'])
    writeFile(root, '.config/oxfmt.json', '{ invalid worktree config\n')

    expect(await checkStagedFiles(root)).toBe(0)
    expect(
      JSON.parse(runGit(root, ['show', ':.config/oxfmt.json'])).overrides.at(
        -1,
      ),
    ).toEqual({
      files: ['__fixture__/**/*.mts'],
      options: { printWidth: 81 },
    })
    expect(readFileSync(path.join(root, '.config/oxfmt.json'), 'utf8')).toBe(
      '{ invalid worktree config\n',
    )
    expect(runGit(root, ['show', ':src/staged.mts'])).toBe(
      'export const value = 2\n',
    )
    expect(readFileSync(path.join(root, 'src/staged.mts'), 'utf8')).toBe(
      'export const value = 3\n',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('staged lint failure preserves invalid index and valid worktree bytes', async () => {
  const root = createGitFixture()
  try {
    writeFile(root, 'src/staged.mts', 'export const value = ;\n')
    runGit(root, ['add', '--', 'src/staged.mts'])
    writeFile(root, 'src/staged.mts', 'export const value = 4\n')
    const failingIndex = runGit(root, ['show', ':src/staged.mts'])
    const failingWorktree = readFileSync(
      path.join(root, 'src/staged.mts'),
      'utf8',
    )
    const failingStagedPaths = runGit(root, ['diff', '--cached', '--name-only'])
    const failingWorktreePaths = runGit(root, ['diff', '--name-only'])

    const rejected = spawnSync(
      process.execPath,
      ['scripts/git/staged-check.mts'],
      { cwd: root, encoding: 'utf8' },
    )
    expect(rejected.error).toBeUndefined()
    expect(rejected.status).toBe(1)
    expect(rejected.stdout + rejected.stderr).toContain('Unexpected token')
    expect(runGit(root, ['show', ':src/staged.mts'])).toBe(failingIndex)
    expect(readFileSync(path.join(root, 'src/staged.mts'), 'utf8')).toBe(
      failingWorktree,
    )
    expect(runGit(root, ['diff', '--cached', '--name-only'])).toBe(
      failingStagedPaths,
    )
    expect(runGit(root, ['diff', '--name-only'])).toBe(failingWorktreePaths)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
