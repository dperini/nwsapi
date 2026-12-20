import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createWorktree } from '../../../../scripts/worktree/create/run.mts'
import { runWorktreeSweep } from '../../../../scripts/worktree/sweep/run.mts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

test('worktree:sweep delegates to safe sweeper and never deletes clean unmerged temp worktrees', async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-sweep-test-'))
  tempDirs.push(base)
  const repo = path.join(base, 'repo')
  const tmpRoot = path.join(base, 'tmp')
  const wtDir = path.join(tmpRoot, 'unmerged-feature')
  mkdirSync(repo, { recursive: true })
  mkdirSync(tmpRoot, { recursive: true })

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: repo,
  })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo })
  writeFileSync(path.join(repo, 'README.md'), '# test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })

  execFileSync('git', ['worktree', 'add', '-b', 'feature/unmerged', wtDir], {
    cwd: repo,
  })
  writeFileSync(path.join(wtDir, 'work.txt'), 'unmerged commit\n')
  execFileSync('git', ['add', 'work.txt'], { cwd: wtDir })
  execFileSync('git', ['commit', '-m', 'unmerged work'], { cwd: wtDir })

  const preview = await runWorktreeSweep({
    root: repo,
    dryRun: true,
    temporaryRoot: tmpRoot,
  })
  expect(preview.status).toBe('preview')

  const applied = await runWorktreeSweep({
    root: repo,
    apply: true,
    temporaryRoot: tmpRoot,
  })
  expect(applied.status).toBe('passed')
  expect(existsSync(wtDir)).toBe(true)
  expect((applied.data as { removedCount: number }).removedCount).toBe(0)
})

test('worktree:create writes nwsapi-worktree-* metadata that worktree:sweep discovers and sweeps after merge', async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-create-sweep-test-'))
  tempDirs.push(base)
  const repo = path.join(base, 'repo')
  const tmpRoot = path.join(base, 'tmp')
  mkdirSync(repo, { recursive: true })
  mkdirSync(tmpRoot, { recursive: true })

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: repo,
  })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo })
  writeFileSync(path.join(repo, 'README.md'), '# test\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repo })
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repo })

  const created = createWorktree({
    branch: 'feat/sweepable',
    target: 'main',
    tmpDir: tmpRoot,
    root: repo,
  })
  expect(created.status).toBe('passed')
  const data = created.data as { directory: string; metadataPath?: string }
  expect(data.metadataPath).toBeTruthy()
  expect(existsSync(data.metadataPath!)).toBe(true)

  writeFileSync(path.join(data.directory, 'merged.txt'), 'done\n')
  execFileSync('git', ['add', 'merged.txt'], { cwd: data.directory })
  execFileSync('git', ['commit', '-m', 'feat: add merged file'], {
    cwd: data.directory,
  })
  execFileSync('git', ['merge', '--ff-only', 'feat/sweepable'], { cwd: repo })

  const swept = await runWorktreeSweep({
    root: repo,
    apply: true,
    temporaryRoot: tmpRoot,
  })
  expect(swept.status).toBe('passed')
  expect((swept.data as { removedCount: number }).removedCount).toBe(1)
  expect(existsSync(data.directory)).toBe(false)
})
