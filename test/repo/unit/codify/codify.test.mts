import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  planCodifyFixes,
  runCodifyFixes,
} from '../../../../scripts/codify/fix.mts'
import {
  normalizeIntentText,
  rankCommandIntent,
  routeCommandIntent,
} from '../../../../scripts/codify/route.mts'
import {
  planCodifyChecks,
  runCodifyChecks,
} from '../../../../scripts/codify/run.mts'
import {
  checkCodifyWiring,
  extractNodeScriptRefs,
  extractPnpmRunRefs,
} from '../../../../scripts/codify/wiring/check.mts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('codify:wiring:check validates real repo and catches broken script, alias, hook, workflow, and manifest refs', () => {
  expect(checkCodifyWiring().status).toBe('passed')

  expect(
    extractNodeScriptRefs(
      'node scripts/run.mts scripts/a.mts && node dist/bin/cli.js && node node_modules/vitest/vitest.mjs',
    ),
  ).toEqual(['scripts/run.mts'])
  expect(
    extractPnpmRunRefs('pnpm run build && pnpm --silent run check:codify'),
  ).toEqual(['build', 'check:codify'])

  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-codify-wiring-'))
  tempDirs.push(root)
  mkdirSync(path.join(root, '.config'), { recursive: true })
  mkdirSync(path.join(root, '.claude'), { recursive: true })
  mkdirSync(path.join(root, '.github/workflows'), { recursive: true })
  mkdirSync(path.join(root, 'rust'), { recursive: true })
  mkdirSync(path.join(root, 'scripts'), { recursive: true })
  writeFileSync(path.join(root, 'scripts/ok.mts'), 'export const ok = 1\n')
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      scripts: {
        ok: 'node scripts/ok.mts',
        brokenFile: 'node scripts/missing.mts',
        brokenAlias: 'pnpm run nonexistent:script',
      },
    }),
  )
  writeFileSync(
    path.join(root, '.config/commands.json'),
    JSON.stringify({
      schemaVersion: 1,
      commands: [{ name: 'ok', entry: 'scripts/ghost.mts' }],
    }),
  )
  writeFileSync(
    path.join(root, '.claude/settings.json'),
    JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ command: 'node scripts/hooks/missing.mts' }] }],
      },
    }),
  )
  writeFileSync(
    path.join(root, '.github/workflows/ci.yml'),
    'jobs:\n  t:\n    steps:\n      - uses: ./.github/actions/missing-action\n      - run: node scripts/ci/missing.mts\n',
  )
  writeFileSync(
    path.join(root, 'rust/sync-manifest.json'),
    JSON.stringify({
      sharedFiles: ['scripts/missing-shared.mts'],
      overlayFiles: ['scripts/missing-overlay.mts'],
    }),
  )

  const report = checkCodifyWiring(root)
  expect(report.status).toBe('failed')
  const codes = report.findings.map(item => item.code)
  expect(codes).toContain('MISSING_WIRING_FILE')
  expect(codes).toContain('MISSING_WIRING_SCRIPT')
  expect(codes).toContain('MISSING_WIRING_ACTION')
  expect(report.findings.length).toBeGreaterThanOrEqual(7)
})

test('do intent router normalizes code-as-law/code-is-law aliases and ranks codify commands accurately', () => {
  expect(normalizeIntentText('check code-as-law')).toBe('check codify')
  expect(normalizeIntentText('fix code is law')).toBe('fix codify')

  const codifyCheck = routeCommandIntent('check code-as-law')
  expect(codifyCheck.status).toBe('passed')
  const checkMatches = (
    codifyCheck.data as { matches: Array<{ name: string }> }
  ).matches
  expect(checkMatches[0]?.name).toBe('check:codify')

  const codifyFix = routeCommandIntent('fix codify')
  expect(codifyFix.status).toBe('passed')
  const fixMatches = (codifyFix.data as { matches: Array<{ name: string }> })
    .matches
  expect(fixMatches[0]?.name).toBe('fix:codify')

  const wiring = routeCommandIntent('verify hook and script wiring')
  expect(wiring.status).toBe('passed')
  const wiringMatches = (wiring.data as { matches: Array<{ name: string }> })
    .matches
  expect(wiringMatches.some(item => item.name === 'codify:wiring:check')).toBe(
    true,
  )

  const empty = routeCommandIntent('', { limit: 3 })
  expect(empty.status).toBe('passed')
  expect((empty.data as { matches: unknown[] }).matches).toHaveLength(3)

  const unmatched = rankCommandIntent(
    [
      {
        name: 'build',
        category: 'build',
        description: 'Build bundles.',
        command: 'node scripts/build/run.mts',
        keywords: ['build'],
      },
    ],
    'zzzzzz-unmatched-intent',
  )
  expect(unmatched).toEqual([])
})

test('check:codify plans core and optional Rust gates, supports dry-run/skip-artifacts, and aggregates failures', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-codify-run-'))
  tempDirs.push(root)
  for (const rel of [
    'scripts/codify/wiring/check.mts',
    'scripts/commands/check.mts',
    'scripts/es5-helpers/check.mts',
    'scripts/rust/budget/check.mts',
    'scripts/rust/gitignore/check.mts',
    'scripts/sync/3-ts/check.mts',
  ]) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), 'export const ok = 1\n')
  }
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      scripts: {
        'codify:wiring:check':
          'node scripts/run.mts scripts/codify/wiring/check.mts',
        'commands:check': 'node scripts/run.mts scripts/commands/check.mts',
        'es5-helpers:check':
          'node scripts/run.mts scripts/es5-helpers/check.mts',
        'rust:budget:check':
          'node scripts/run.mts scripts/rust/budget/check.mts',
        'rust:gitignore:check':
          'node scripts/run.mts scripts/rust/gitignore/check.mts',
        'sync:3-ts:check': 'node scripts/run.mts scripts/sync/3-ts/check.mts',
      },
    }),
  )

  const fullPlan = planCodifyChecks(root)
  expect(fullPlan.map(step => step.name)).toEqual([
    'codify:wiring:check',
    'commands:check',
    'es5-helpers:check',
    'rust:gitignore:check',
    'rust:budget:check',
    'sync:3-ts:check',
  ])

  const noArtifacts = planCodifyChecks(root, { skipArtifacts: true })
  expect(noArtifacts.some(step => step.name === 'es5-helpers:check')).toBe(
    false,
  )
  expect(
    noArtifacts.find(step => step.name === 'rust:budget:check')?.args,
  ).toEqual(['--skip-artifacts'])

  const preview = runCodifyChecks({ root, dryRun: true })
  expect(preview.status).toBe('preview')

  const failed = runCodifyChecks({
    root,
    runStep: step =>
      step.name === 'commands:check'
        ? { status: 1, stderr: 'drift detected\n' }
        : { status: 0, stderr: '' },
  })
  expect(failed.status).toBe('failed')
  expect(failed.findings).toHaveLength(1)
  expect(failed.findings[0]?.code).toBe('CODIFY_GATE_FAILED')
})

test('fix:codify plans safe mechanical fixes, supports dry-run, and stops on step failure', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-codify-fix-'))
  tempDirs.push(root)
  for (const rel of [
    'scripts/commands/check.mts',
    'scripts/setup/agents.mts',
    'scripts/sync/3-ts/run.mts',
    'scripts/codify/run.mts',
  ]) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), 'export const ok = 1\n')
  }
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      scripts: {
        'sync:3-ts': 'node scripts/run.mts scripts/sync/3-ts/run.mts',
      },
    }),
  )

  const defaultPlan = planCodifyFixes(root)
  expect(defaultPlan.map(step => step.name)).toEqual([
    'commands:update',
    'setup:agents',
    'check:codify',
  ])

  const syncPlan = planCodifyFixes(root, { sync: true, verify: false })
  expect(syncPlan.map(step => step.name)).toEqual([
    'commands:update',
    'setup:agents',
    'sync:3-ts',
  ])

  const preview = runCodifyFixes({ root, dryRun: true })
  expect(preview.status).toBe('preview')

  const passed = runCodifyFixes({
    root,
    runStep: () => ({ status: 0, stderr: '' }),
  })
  expect(passed.status).toBe('passed')

  const failed = runCodifyFixes({
    root,
    runStep: step =>
      step.name === 'setup:agents'
        ? { status: 1, stderr: 'conflict' }
        : { status: 0, stderr: '' },
  })
  expect(failed.status).toBe('failed')
  expect(failed.findings[0]?.code).toBe('CODIFY_FIX_FAILED')
})
