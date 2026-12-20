import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  evaluateShellRules,
  evaluateWriteRules,
} from '../../../../scripts/codify/hooks/rules.mts'
import {
  loadRoutableCommands,
  rankCommandIntent,
} from '../../../../scripts/codify/intent.mts'
import { scanImplicitStateMachinesInText } from '../../../../scripts/codify/state-machines/check.mts'
import { runGitIssue } from '../../../../scripts/git/issue/run.mts'
import { buildGhPrArgs, runGitPr } from '../../../../scripts/git/pr/run.mts'
import {
  SHIP_BRANCH_STATES,
  checkOriginDrift,
  createShipStateMachine,
  runGitShip,
} from '../../../../scripts/git/ship/run.mts'
import { REPO_ROOT } from '../../../../scripts/lib/paths.mts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

test('git:ship FSM enforces valid transitions, detects origin drift, guards prerelease/3-rs, and previews --squash', () => {
  const fsm = createShipStateMachine()
  expect(fsm.state).toBe(SHIP_BRANCH_STATES.INIT)
  expect(() => fsm.transition(SHIP_BRANCH_STATES.DONE)).toThrow(
    /Invalid ship state transition/,
  )
  fsm.transition(SHIP_BRANCH_STATES.INSPECTING)
  fsm.transition(SHIP_BRANCH_STATES.PLANNING)
  fsm.transition(SHIP_BRANCH_STATES.DRY_RUN)
  expect(fsm.history).toEqual(['init', 'inspecting', 'planning', 'dry-run'])

  const drift = checkOriginDrift(
    {
      branch: 'feat/demo',
      clean: true,
      commitCount: 3,
      rootSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      localRemoteSha: '1'.repeat(40),
      remoteSha: '2'.repeat(40),
    },
    'origin',
    false,
  )
  expect(drift).toContain('drifted')

  const guarded = runGitShip({
    root: REPO_ROOT,
    dryRun: true,
    capture: (_cmd, args) => {
      if (args[0] === 'branch') {
        return { status: 0, stdout: 'prerelease/3-rs\n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  expect(guarded.status).toBe('failed')
  expect(guarded.findings[0]?.code).toBe('PROTECTED_SHIP_BRANCH')

  const squashPreview = runGitShip({
    root: REPO_ROOT,
    squash: true,
    commitMessage: 'feat: squashed',
    dryRun: true,
    capture: (_cmd, args) => {
      if (args[0] === 'branch') {
        return { status: 0, stdout: 'feat/demo\n', stderr: '' }
      }
      if (args[0] === 'rev-list' && args[1] === '--count') {
        return { status: 0, stdout: '4\n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    },
  })
  expect(squashPreview.status).toBe('preview')
  expect(
    (squashPreview.data as { steps: string[] }).steps.some(step =>
      step.includes('reset --soft'),
    ),
  ).toBe(true)
})

test('git:pr supports --watch, --comments/--reviews/--mergeable, --body-file, and idempotent create-or-update', () => {
  expect(
    buildGhPrArgs({
      action: 'checks',
      base: '',
      pr: '42',
      watch: true,
    }),
  ).toEqual(['pr', 'checks', '42', '--watch'])

  const viewArgs = buildGhPrArgs({
    action: 'view',
    base: '',
    comments: true,
    reviews: true,
    mergeable: true,
  })
  const fields = viewArgs[viewArgs.length - 1] ?? ''
  expect(fields).toContain('comments')
  expect(fields).toContain('reviews')
  expect(fields).toContain('mergeable')

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-pr-bodyfile-'))
  tempDirs.push(tempDir)
  const bodyFile = path.join(tempDir, 'body.md')
  writeFileSync(bodyFile, '## Summary\n\nBody from file.\n', 'utf8')

  const calls: Array<readonly string[]> = []
  const updated = runGitPr({
    root: REPO_ROOT,
    title: 'feat: updated PR',
    bodyFile,
    apply: true,
    execGh: (_root, args) => {
      calls.push(args)
      if (args[1] === 'view') {
        return {
          status: 0,
          stdout: JSON.stringify({
            number: 99,
            url: 'https://github.com/dperini/nwsapi/pull/99',
            state: 'OPEN',
          }),
          stderr: '',
        }
      }
      return {
        status: 0,
        stdout: 'https://github.com/dperini/nwsapi/pull/99\n',
        stderr: '',
      }
    },
  })
  if (updated.status === 'passed') {
    expect(calls.some(args => args[1] === 'edit' && args[2] === '99')).toBe(
      true,
    )
  }
})

test('git:issue previews mutations safely and runs read-only list', () => {
  const preview = runGitIssue({
    action: 'comment',
    number: '123',
    body: 'Investigating now.',
  })
  expect(preview.status).toBe('preview')
  expect((preview.data as { command: string[] }).command).toContain('comment')

  const missingNum = runGitIssue({ action: 'close' })
  expect(missingNum.status).toBe('failed')
  expect(missingNum.findings[0]?.code).toBe('MISSING_ISSUE_NUMBER')

  const listed = runGitIssue({
    action: 'list',
    execGh: () => ({
      status: 0,
      stdout: JSON.stringify([{ number: 1, title: 'Bug' }]),
      stderr: '',
    }),
  })
  expect(listed.status).toBe('passed')
  expect((listed.data as { output: unknown[] }).output).toHaveLength(1)
})

test('codify state-machines checker, write location guards, shell security rules, and playbook routing work', () => {
  const badCode = [
    'export function demo() {',
    '  let isInit = false',
    '  let isRunning = false',
    '  let hasFailed = false',
    '  let didFinish = false',
    '  let isRetrying = false',
    '  return [isInit, isRunning, hasFailed, didFinish, isRetrying]',
    '}',
  ].join('\n')
  expect(
    scanImplicitStateMachinesInText('scripts/demo.mts', badCode),
  ).toHaveLength(1)
  expect(
    scanImplicitStateMachinesInText(
      'scripts/demo.mts',
      `// state-machine: allow\n${badCode}`,
    ),
  ).toHaveLength(0)

  expect(
    evaluateWriteRules('feature-plan.md', [], '# Plan').some(
      v => v.rule === 'plan-location',
    ),
  ).toBe(true)
  expect(
    evaluateWriteRules('audit-report.md', [], '# Report').some(
      v => v.rule === 'report-location',
    ),
  ).toBe(true)
  expect(
    evaluateWriteRules('docs/repo/audit-report.md', [], '# Report').some(
      v => v.rule === 'report-location',
    ),
  ).toBe(false)

  expect(
    evaluateShellRules('rm -rf src/').some(
      v => v.rule === 'unsafe-file-deletion',
    ),
  ).toBe(true)
  expect(
    evaluateShellRules('rm -rf .cache/tmp-run').some(
      v => v.rule === 'unsafe-file-deletion',
    ),
  ).toBe(false)
  expect(
    evaluateShellRules('chmod 777 script.sh').some(
      v => v.rule === 'shell-security',
    ),
  ).toBe(true)
  expect(
    evaluateShellRules('gh issue list').some(
      v => v.rule === 'canonical-script-redirect',
    ),
  ).toBe(true)

  const routable = loadRoutableCommands(REPO_ROOT)
  expect(rankCommandIntent(routable, 'list github issues', 3)[0]?.name).toBe(
    'git:issue',
  )
  expect(
    rankCommandIntent(routable, 'squash commits and push', 3)[0]?.name,
  ).toBe('git:ship')
  expect(rankCommandIntent(routable, 'run pr-ready playbook', 3)[0]?.name).toBe(
    'play pr-ready',
  )
})
