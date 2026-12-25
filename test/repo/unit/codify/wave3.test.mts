import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  checkInlineWorkflowsResult,
  findTransitiveThirdPartyImport,
  MAX_WORKFLOW_RUN_LINES,
} from '../../../../scripts/check/workflows.mts'
import {
  computeGateFingerprint,
  readCodifyGateCache,
  writeCodifyGateCache,
} from '../../../../scripts/codify/cache.mts'
import { collectScriptOutputFixSteps } from '../../../../scripts/codify/fix.mts'
import { CORE_CODIFY_GATES } from '../../../../scripts/codify/gates.mts'
import {
  fixSourceInvariants,
  scanSourceInvariants,
} from '../../../../scripts/codify/hooks/source-invariants.mts'
import { buildCodifyScorecard } from '../../../../scripts/codify/scorecard/run.mts'
import {
  checkScriptsTestsAndSurface,
  extractResolvedScriptImports,
} from '../../../../scripts/codify/script-tests/check.mts'
import { REPO_ROOT } from '../../../../scripts/lib/paths.mts'
import { checkNamingResult } from '../../../../scripts/naming/check.mts'
import { checkScriptEntrypointsResult } from '../../../../scripts/script-entrypoints/check.mts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

test('lexer-backed source-invariants ignores strings/comments and mechanically fixes debugger;', () => {
  const clean = [
    '// clean comment without prohibited markers',
    'const msg = "debugger; TODO: fake; import from \'node:fs/promises\'"',
    'const tpl = `debugger; FIXME: fake`',
    'export const ok = 1',
  ].join('\n')
  expect(scanSourceInvariants(clean)).toEqual([])

  const dirty = [
    "import { readFile } from 'node:fs/promises'",
    '// TODO: fix this later',
    'export function bad() {',
    '  debugger;',
    '  return readFile',
    '}',
  ].join('\n')
  const hits = scanSourceInvariants(dirty)
  expect(hits.map(h => h.rule)).toEqual([
    'no-todo-comment',
    'no-fs-promises',
    'no-debugger',
  ])

  const fixed = fixSourceInvariants(dirty)
  expect(fixed.fixesApplied).toBe(1)
  expect(fixed.changed).toBe(true)
  expect(fixed.text).not.toContain('debugger;')
})

test('script-tests AST import extraction and live surface verification pass', () => {
  const selfRel = 'test/repo/unit/codify/wave3.test.mts'
  const imports = extractResolvedScriptImports(
    REPO_ROOT,
    selfRel,
    readFileSync(path.join(REPO_ROOT, selfRel), 'utf8'),
  )
  expect(imports.has('scripts/naming/check.mts')).toBe(true)
  expect(imports.has('scripts/check/workflows.mts')).toBe(true)

  const live = checkScriptsTestsAndSurface(REPO_ROOT)
  expect(live.status).toBe('passed')
})

test('fix:codify dynamically collects verify-mode script outputs', () => {
  const steps = collectScriptOutputFixSteps(REPO_ROOT, new Set())
  expect(steps.length).toBeGreaterThanOrEqual(2)
  expect(steps.some(s => s.entry === 'scripts/schema/run.mts')).toBe(true)
})

test('multi-finding naming, workflows, and script-entrypoints checkers work and catch violations', () => {
  const dir = makeTempDir('nwsapi-wave3-checks-')
  mkdirSync(path.join(dir, 'src/demo'), { recursive: true })
  writeFileSync(path.join(dir, 'src/demo/foo.mts'), 'export const a = 1\n')
  writeFileSync(path.join(dir, 'src/demo/foo-bar.mts'), 'export const b = 2\n')
  writeFileSync(path.join(dir, 'src/demo/foo-baz.mts'), 'export const c = 3\n')
  const naming = checkNamingResult(dir)
  expect(naming.status).toBe('failed')
  expect(naming.findings.some(f => f.code === 'NAMING_PREFIX_GROUP')).toBe(true)

  mkdirSync(path.join(dir, '.github/workflows'), { recursive: true })
  mkdirSync(path.join(dir, 'scripts/ci'), { recursive: true })
  writeFileSync(
    path.join(dir, 'scripts/ci/helper.mts'),
    "import { parse } from 'yaml'\nexport const p = parse\n",
  )
  writeFileSync(
    path.join(dir, 'scripts/ci/entry.mts'),
    "import { p } from './helper.mts'\nconsole.log(p)\n",
  )
  const manyLines = Array.from(
    { length: MAX_WORKFLOW_RUN_LINES + 2 },
    (_, i) => `echo line-${i}`,
  ).join('\n          ')
  writeFileSync(
    path.join(dir, '.github/workflows/bad.yml'),
    [
      'name: bad',
      'on: push',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      `          ${manyLines}`,
      '      - run: node scripts/ci/entry.mts',
      '',
    ].join('\n'),
  )
  expect(findTransitiveThirdPartyImport(dir, 'scripts/ci/entry.mts')).toEqual({
    file: 'scripts/ci/helper.mts',
    specifier: 'yaml',
  })
  const wf = checkInlineWorkflowsResult(dir)
  expect(wf.status).toBe('failed')
  const codes = new Set(wf.findings.map(f => f.code))
  expect(codes.has('WORKFLOW_PERMISSIONS')).toBe(true)
  expect(codes.has('WORKFLOW_RUN_LINE_CAP')).toBe(true)
  expect(codes.has('WORKFLOW_DIRECT_SCRIPT_DEP')).toBe(true)

  const liveEntrypoints = checkScriptEntrypointsResult(REPO_ROOT, {
    strict: true,
  })
  expect(liveEntrypoints.status).toBe('passed')
})

test('scorecard derives core laws from CORE_CODIFY_GATES and cache round-trips fingerprints', () => {
  const { laws } = buildCodifyScorecard(REPO_ROOT)
  for (const gate of CORE_CODIFY_GATES) {
    expect(laws.some(l => l.id === gate.name)).toBe(true)
  }

  const dir = makeTempDir('nwsapi-wave3-cache-')
  const blobIndex = new Map([
    ['scripts/naming/check.mts', 'oid-1'],
    ['src/index.mts', 'oid-2'],
  ])
  const fp1 = computeGateFingerprint(CORE_CODIFY_GATES[0]!, blobIndex)
  blobIndex.set('scripts/naming/check.mts', 'oid-9')
  const fp2 = computeGateFingerprint(CORE_CODIFY_GATES[0]!, blobIndex)
  expect(fp1).not.toBe(fp2)

  writeCodifyGateCache(dir, {
    schemaVersion: 1,
    entries: {
      'codify:wiring:check': {
        fingerprint: fp2,
        passedAt: '2026-01-01T00:00:00.000Z',
      },
    },
  })
  expect(
    readCodifyGateCache(dir).entries['codify:wiring:check']?.fingerprint,
  ).toBe(fp2)
}, 30_000)
