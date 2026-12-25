import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  checkForbiddenInlineCommands,
  checkTemplateInjection,
  checkUnlabelledActionSha,
  checkWorkflowPermissions,
} from '../../../../scripts/check/workflows.mts'
import { downloadUnitReports } from '../../../../scripts/ci/download-unit-reports.mts'
import {
  buildGitExecPathEnv,
  runInstallWorkspace,
} from '../../../../scripts/ci/install-workspace.mts'
import { resolvePruneEnvSettings } from '../../../../scripts/ci/prune/run.mts'
import { isReleaseEnabled } from '../../../../scripts/ci/release-enabled.mts'
import { runSetupChromeDeps } from '../../../../scripts/ci/setup-chrome-deps.mts'
import {
  ciWatchArgs,
  queryCiStatus,
} from '../../../../scripts/ci/status/run.mts'
import {
  classifyCiFailure,
  runCiTriage,
} from '../../../../scripts/ci/triage/run.mts'
import {
  runVerifyMold,
  writeGithubEnvVar,
} from '../../../../scripts/ci/verify-mold.mts'
import { verifyCiSummary } from '../../../../scripts/ci/verify-summary.mts'
import { REPO_ROOT } from '../../../../scripts/lib/paths.mts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

test('ci:status nextAction points to ci:triage and supports --watch', () => {
  const failed = queryCiStatus({
    root: REPO_ROOT,
    branch: 'prerelease/3-ts',
    runGh: () => ({
      status: 0,
      stdout: JSON.stringify([
        {
          databaseId: 12_345,
          workflowName: 'ci: gates',
          status: 'completed',
          conclusion: 'failure',
          headBranch: 'prerelease/3-ts',
          headSha: 'abc123',
          url: 'https://example.com/12345',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ]),
      stderr: '',
    }),
  })
  expect(failed.status).toBe('failed')
  expect(failed.nextAction).toBe('pnpm run ci:triage -- --run-id 12345')
  expect(ciWatchArgs('999')).toEqual(['run', 'watch', '999', '--exit-status'])
  const watchPreview = queryCiStatus({
    root: REPO_ROOT,
    watch: true,
    runId: '999',
    dryRun: true,
  })
  expect(watchPreview.status).toBe('preview')
})

test('ci:triage classifies logs and supports dry-run', () => {
  expect(classifyCiFailure('error[github-env]: dangerous')).toBeTruthy()
  const preview = runCiTriage({ root: REPO_ROOT, dryRun: true })
  expect(preview.status).toBe('preview')
})

test('ci helpers: verify-mold, setup-chrome-deps, verify-summary, install-workspace, prune env, release-enabled, download-unit-reports', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-ci-helpers-'))
  tempDirs.push(dir)
  const envFile = path.join(dir, 'github_env')
  writeGithubEnvVar(envFile, 'MOLD_LIBDIR', '/usr/lib/mold')
  expect(readFileSync(envFile, 'utf8')).toBe('MOLD_LIBDIR=/usr/lib/mold\n')
  expect(() => writeGithubEnvVar(envFile, 'BAD', 'a\nb')).toThrow()
  expect(runVerifyMold({ dryRun: true, envPath: '' }).status).toBe('preview')

  expect(runSetupChromeDeps({ dryRun: true, aptSources: [] }).status).toBe(
    'preview',
  )

  expect(
    verifyCiSummary({
      runtimeResult: 'success',
      unitResult: 'success',
      fullNode: 'true',
    }).status,
  ).toBe('passed')
  expect(
    verifyCiSummary({
      runtimeResult: 'success',
      unitResult: 'skipped',
      fullNode: 'false',
    }).status,
  ).toBe('passed')
  expect(
    verifyCiSummary({
      runtimeResult: 'failure',
      unitResult: 'skipped',
      fullNode: 'false',
    }).status,
  ).toBe('failed')

  const envWithGit = buildGitExecPathEnv({ PATH: '/usr/bin' }, '/opt/git-core')
  expect(envWithGit['PATH']?.startsWith('/opt/git-core')).toBe(true)
  expect(
    runInstallWorkspace({ dryRun: true, gitExecPath: '/opt/git-core' }).status,
  ).toBe('preview')

  expect(
    resolvePruneEnvSettings({ KEEP_COUNT: '5', APPLY_PRUNE: 'true' }),
  ).toEqual({ keep: 5, apply: true })

  writeFileSync(
    path.join(dir, 'release-request.json'),
    JSON.stringify({ enabled: false }),
  )
  expect(typeof isReleaseEnabled(REPO_ROOT)).toBe('boolean')
  expect(typeof downloadUnitReports).toBe('function')
})

test('workflows checker catches actions inline commands, unlabelled SHAs, permissions, and template injection', () => {
  expect(() =>
    checkForbiddenInlineCommands('.github/actions/demo/action.yml', {
      runs: { steps: [{ run: 'echo X=1 >> "$GITHUB_ENV"' }] },
    }),
  ).toThrow(/github-env-shell-write/)
  expect(() =>
    checkUnlabelledActionSha(
      '.github/workflows/demo.yml',
      '- uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd\n',
    ),
  ).toThrow(/unlabelled-action-sha/)
  expect(() =>
    checkWorkflowPermissions('.github/workflows/demo.yml', { jobs: {} }),
  ).toThrow(/permissions/)
  expect(() =>
    checkTemplateInjection('.github/workflows/demo.yml', {
      jobs: { a: { steps: [{ run: 'echo ${{ github.event.issue.title }}' }] } },
    }),
  ).toThrow(/untrusted expression/)
})
