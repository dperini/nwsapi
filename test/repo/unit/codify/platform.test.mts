import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { checkCodifyHooks } from '../../../../scripts/codify/hooks/check.mts'
import {
  evaluatePreToolUse,
  evaluateUserPromptSubmit,
  formatHookResponse,
  parseHookPayload,
} from '../../../../scripts/codify/hooks/run.mts'
import { mineLawCandidates } from '../../../../scripts/codify/mine/run.mts'
import { checkScriptOutputs } from '../../../../scripts/codify/outputs/check.mts'
import {
  checkProseRecipes,
  scanProseRecipeText,
} from '../../../../scripts/codify/prose/check.mts'
import {
  planCodifyChecks,
  runCodifyChecks,
} from '../../../../scripts/codify/run.mts'
import { executeScaffold } from '../../../../scripts/codify/scaffold/run.mts'
import {
  buildCodifyScorecard,
  findingsToSarif,
} from '../../../../scripts/codify/scorecard/run.mts'
import { runCodifyShip } from '../../../../scripts/codify/ship/run.mts'
import {
  checkTimelessDocs,
  scanTimelessDocsText,
} from '../../../../scripts/codify/timeless/check.mts'
import { checkLawUpstreams } from '../../../../scripts/codify/upstreams/check.mts'
import { inspectGitHygiene } from '../../../../scripts/git/hygiene/run.mts'
import { runPlaybook } from '../../../../scripts/play/run.mts'
import { REPO_ROOT } from '../../../../scripts/lib/paths.mts'
import {
  acquireWorktreeDepsLease,
  formatLeaseEnvValue,
  inspectNodeModules,
  isManagedWorktreeDepsLease,
  WORKTREE_DEPS_LEASE_ENV,
} from '../../../../scripts/lib/worktree-deps.mts'

test('PreToolUse hook blocks ad-hoc mutations, redirects raw tools, and allows canonical pnpm scripts', () => {
  expect(
    evaluatePreToolUse(
      {
        protocol: 'raw',
        kind: 'shell',
        command: "node -e \"fs.writeFileSync('foo.txt', 'bar')\"",
      },
      REPO_ROOT,
    ).decision,
  ).toBe('block')
  expect(
    evaluatePreToolUse(
      { protocol: 'raw', kind: 'shell', command: "sed -i 's/x/y/' src/a.mts" },
      REPO_ROOT,
    ).decision,
  ).toBe('block')
  expect(
    evaluatePreToolUse(
      { protocol: 'raw', kind: 'shell', command: 'npx vitest run' },
      REPO_ROOT,
    ).decision,
  ).toBe('block')
  expect(
    evaluatePreToolUse(
      { protocol: 'raw', kind: 'shell', command: 'gh pr create --fill' },
      REPO_ROOT,
    ).decision,
  ).toBe('block')
  expect(
    evaluatePreToolUse(
      {
        protocol: 'raw',
        kind: 'write',
        targetPath: '.config/scripts-catalog.generated.json',
      },
      REPO_ROOT,
    ).decision,
  ).toBe('block')
  expect(
    evaluatePreToolUse(
      { protocol: 'raw', kind: 'shell', command: 'pnpm run check:codify' },
      REPO_ROOT,
    ).decision,
  ).toBe('allow')
})

test('PreToolUse parses Claude, Codex, and Agents wire payloads', () => {
  expect(
    parseHookPayload(
      JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'vitest run' },
      }),
    ),
  ).toEqual({ protocol: 'claude', kind: 'shell', command: 'vitest run' })
  expect(
    parseHookPayload(
      JSON.stringify({
        toolCall: {
          name: 'write_file',
          args: { Path: 'src/foo.generated.mts' },
        },
      }),
    ),
  ).toEqual({
    protocol: 'agents',
    kind: 'write',
    targetPath: 'src/foo.generated.mts',
  })
})

test('UserPromptSubmit injects top-5 canonical commands for matching prompts', () => {
  const response = evaluateUserPromptSubmit(
    JSON.stringify({ prompt: 'run browser tests' }),
    REPO_ROOT,
  )
  expect(response.decision).toBe('allow')
  expect(response.matches[0]?.name).toBe('test:browser')
  expect(response.additionalContext).toContain('pnpm run test:browser')
})

test('codify platform gates pass against the live repository', () => {
  expect(checkCodifyHooks(REPO_ROOT).status).toBe('passed')
  expect(checkScriptOutputs(REPO_ROOT).status).toBe('passed')
  expect(checkProseRecipes(REPO_ROOT).status).toBe('passed')
  expect(checkTimelessDocs(REPO_ROOT).status).toBe('passed')
  expect(checkLawUpstreams(REPO_ROOT).status).toBe('passed')
  expect(mineLawCandidates(REPO_ROOT).status).toBe('passed')
  const { result, allFindings } = buildCodifyScorecard(REPO_ROOT)
  expect(result.status).toBe('passed')
  const sarif = findingsToSarif(allFindings)
  expect(sarif.version).toBe('2.1.0')
  expect(sarif.runs[0]?.results).toEqual([])
}, 20_000)

test('prose-recipes and timeless-docs catch real violations in synthetic text', () => {
  const proseHits = scanProseRecipeText(
    'agents/demo.md',
    '```bash\nfor f in *.ts; do echo "$f"; done\n```\n',
  )
  expect(proseHits.some(hit => hit.rule === 'inline-shell-loop')).toBe(true)

  const timelessHits = scanTimelessDocsText(
    'agents/demo.md',
    'Date: 2026-04-12\nWave CF-2 shipped this feature.\n',
  )
  expect(timelessHits.length).toBeGreaterThanOrEqual(2)
})

test('codify:scaffold and play support deterministic dry-run and list previews', () => {
  const scaffoldPreview = executeScaffold({
    root: REPO_ROOT,
    name: 'demo:audit',
    dryRun: true,
  })
  expect(scaffoldPreview.status).toBe('preview')
  expect((scaffoldPreview.data as { scriptFile: string }).scriptFile).toBe(
    'scripts/demo/audit/run.mts',
  )

  const listed = runPlaybook({ root: REPO_ROOT, list: true })
  expect(listed.status).toBe('passed')
  expect(
    (listed.data as { playbooks: Array<{ id: string }> }).playbooks.length,
  ).toBeGreaterThanOrEqual(4)
})

test('PID-refcounted worktree deps lease links and removes symlink cleanly when last holder releases', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-lease-test-'))
  try {
    const donorRoot = path.join(tempRoot, 'donor')
    const worktreeRoot = path.join(tempRoot, 'worktree')
    mkdirSync(path.join(donorRoot, 'node_modules'), { recursive: true })
    mkdirSync(worktreeRoot, { recursive: true })
    writeFileSync(
      path.join(donorRoot, 'pnpm-lock.yaml'),
      'lockfileVersion: 9\n',
    )
    writeFileSync(
      path.join(worktreeRoot, 'pnpm-lock.yaml'),
      'lockfileVersion: 9\n',
    )

    const leaseA = acquireWorktreeDepsLease(
      worktreeRoot,
      path.join(donorRoot, 'node_modules'),
    )
    expect(leaseA.active).toBe(true)
    expect(leaseA.linked).toBe(true)
    expect(inspectNodeModules(worktreeRoot).status).toBe('symlink')
    expect(isManagedWorktreeDepsLease(worktreeRoot)).toBe(true)

    const leaseB = acquireWorktreeDepsLease(
      worktreeRoot,
      path.join(donorRoot, 'node_modules'),
    )
    expect(leaseB.active).toBe(true)
    expect(leaseB.linked).toBe(false)

    leaseA.release()
    expect(inspectNodeModules(worktreeRoot).status).toBe('symlink')
    expect(isManagedWorktreeDepsLease(worktreeRoot)).toBe(true)

    leaseB.release()
    expect(inspectNodeModules(worktreeRoot).status).toBe('missing')
    expect(isManagedWorktreeDepsLease(worktreeRoot)).toBe(false)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('check:codify fails closed when required core gates are missing', () => {
  const tempRoot = mkdtempSync(
    path.join(os.tmpdir(), 'nwsapi-codify-failclosed-'),
  )
  try {
    writeFileSync(
      path.join(tempRoot, 'package.json'),
      JSON.stringify({ scripts: {} }),
      'utf8',
    )
    const result = runCodifyChecks({
      root: tempRoot,
      strictMissing: true,
      skipArtifacts: true,
    })
    expect(result.status).toBe('failed')
    expect(
      result.findings.some(f => f.code === 'MISSING_CORE_CODIFY_GATE'),
    ).toBe(true)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('PreToolUse blocks sed -E -i, sed --in-place, and Codex apply_patch writes to generated files with Claude exitCode 0 JSON deny', () => {
  expect(
    evaluatePreToolUse(
      {
        protocol: 'claude',
        kind: 'shell',
        command: "sed -E -i '' 's/a/b/' src/a.mts",
      },
      REPO_ROOT,
    ).decision,
  ).toBe('block')
  expect(
    evaluatePreToolUse(
      {
        protocol: 'claude',
        kind: 'shell',
        command: "sed --in-place 's/a/b/' src/a.mts",
      },
      REPO_ROOT,
    ).decision,
  ).toBe('block')

  const patchReq = parseHookPayload(
    JSON.stringify({
      tool_name: 'apply_patch',
      tool_input: {
        input:
          '*** Begin Patch\n*** Update File: src/normal.mts\n*** Update File: .config/scripts-catalog.generated.json\n*** End Patch',
      },
    }),
  )
  expect(patchReq.protocol).toBe('codex')
  expect(patchReq.kind).toBe('write')
  expect(evaluatePreToolUse(patchReq, REPO_ROOT).decision).toBe('block')

  const claudeDeny = formatHookResponse(
    'claude',
    evaluatePreToolUse(
      { protocol: 'claude', kind: 'shell', command: 'npx vitest run' },
      REPO_ROOT,
    ),
  )
  expect(claudeDeny.exitCode).toBe(0)
  expect(JSON.parse(claudeDeny.stdout!).hookSpecificOutput).toMatchObject({
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
  })
})

test('git:hygiene and codify:ship recognize active root-scoped managed leases while rejecting unmanaged symlinks', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-lease-hygiene-'))
  try {
    const donorRoot = path.join(tempRoot, 'donor')
    const worktreeRoot = path.join(tempRoot, 'worktree')
    mkdirSync(path.join(donorRoot, 'node_modules'), { recursive: true })
    mkdirSync(worktreeRoot, { recursive: true })
    execFileSync('git', ['init', '-b', 'prerelease/3-ts'], {
      cwd: worktreeRoot,
      stdio: 'ignore',
    })

    // Unmanaged symlink -> flagged by both git:hygiene and codify:ship
    symlinkSync(
      path.join(donorRoot, 'node_modules'),
      path.join(worktreeRoot, 'node_modules'),
      'dir',
    )
    const runGit = (args: string[]) =>
      args[0] === 'branch'
        ? 'prerelease/3-ts\n'
        : args[0] === 'rev-parse'
          ? 'abcdef1\n'
          : ''
    expect(
      inspectGitHygiene(worktreeRoot, { runGit }).findings.some(
        f => f.code === 'LINGERING_NODE_MODULES_SYMLINK',
      ),
    ).toBe(true)
    expect(
      runCodifyShip({ root: worktreeRoot, dryRun: true }).findings.some(
        f => f.code === 'LINGERING_NODE_MODULES_SYMLINK',
      ),
    ).toBe(true)
    rmSync(path.join(worktreeRoot, 'node_modules'), { force: true })

    // Managed root-scoped lease -> accepted by both git:hygiene and codify:ship
    const lease = acquireWorktreeDepsLease(
      worktreeRoot,
      path.join(donorRoot, 'node_modules'),
    )
    const prev = process.env[WORKTREE_DEPS_LEASE_ENV]
    process.env[WORKTREE_DEPS_LEASE_ENV] = formatLeaseEnvValue(worktreeRoot)
    try {
      expect(
        inspectGitHygiene(worktreeRoot, { runGit }).findings.some(
          f => f.code === 'LINGERING_NODE_MODULES_SYMLINK',
        ),
      ).toBe(false)
      const shipPreview = runCodifyShip({ root: worktreeRoot, dryRun: true })
      expect(shipPreview.status).toBe('preview')
      expect(
        shipPreview.findings.some(
          f => f.code === 'LINGERING_NODE_MODULES_SYMLINK',
        ),
      ).toBe(false)
    } finally {
      lease.release()
      if (prev === undefined) {
        delete process.env[WORKTREE_DEPS_LEASE_ENV]
      } else {
        process.env[WORKTREE_DEPS_LEASE_ENV] = prev
      }
    }
    expect(inspectNodeModules(worktreeRoot).status).toBe('missing')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('codify:outputs:check detects untracked *.generated.* files and check:codify --skip-rust-artifacts keeps JS artifact checks', () => {
  const tempRoot = mkdtempSync(
    path.join(os.tmpdir(), 'nwsapi-outputs-untracked-'),
  )
  try {
    execFileSync('git', ['init'], { cwd: tempRoot, stdio: 'ignore' })
    mkdirSync(path.join(tempRoot, '.config'), { recursive: true })
    mkdirSync(path.join(tempRoot, 'src'), { recursive: true })
    writeFileSync(
      path.join(tempRoot, '.config/script-outputs.json'),
      JSON.stringify({ schemaVersion: 1, outputs: [], outputDirs: [] }),
    )
    writeFileSync(
      path.join(tempRoot, 'src/unregistered.generated.mts'),
      'export {}\n',
    )
    const out = checkScriptOutputs(tempRoot)
    expect(out.status).toBe('failed')
    expect(
      out.findings.some(f => f.code === 'UNREGISTERED_GENERATED_OUTPUT'),
    ).toBe(true)

    mkdirSync(path.join(tempRoot, 'scripts/es5-helpers'), { recursive: true })
    mkdirSync(path.join(tempRoot, 'scripts/rust/budget'), { recursive: true })
    writeFileSync(
      path.join(tempRoot, 'scripts/es5-helpers/check.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(tempRoot, 'scripts/rust/budget/check.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(tempRoot, 'package.json'),
      JSON.stringify({
        scripts: {
          'es5-helpers:check':
            'node scripts/run.mts scripts/es5-helpers/check.mts',
          'rust:budget:check':
            'node scripts/run.mts scripts/rust/budget/check.mts',
        },
      }),
    )
    const steps = planCodifyChecks(tempRoot, { skipRustArtifacts: true })
    expect(steps.some(s => s.name === 'es5-helpers:check')).toBe(true)
    expect(steps.find(s => s.name === 'rust:budget:check')?.args).toEqual([
      '--skip-artifacts',
    ])
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
