import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  checkCrossRowConsistency,
  checkLangParity,
  checkMirrors,
} from '../../scripts/lockstep/checks.mts'
import { runLockstep } from '../../scripts/lockstep/cli.mts'
import { validateManifestObject } from '../../scripts/lockstep/manifest.mts'
import type { LockstepManifest } from '../../scripts/lockstep/types.mts'

describe('lockstep (Canon-aligned)', () => {
  it('validates the live .config/lockstep.json with 0 errors and 0 drift', () => {
    const res = runLockstep()
    expect(res.crossRowErrors).toEqual([])
    expect(res.exitCode).toBe(0)
    expect(res.summaries).toHaveLength(1)
    expect(res.summaries[0]?.area).toBe('nwsapi-v3')
    expect(res.summaries[0]?.error).toBe(0)
    expect(res.summaries[0]?.drift).toBe(0)
    expect(res.reports.length).toBeGreaterThanOrEqual(14)
  })

  it('rejects missing sites, stray ports, opt-out without reason, and "correctly clear" opt-out', () => {
    const manifest: LockstepManifest = {
      sites: {
        typescript: { path: 'src' },
        rust: { path: 'rust' },
      },
      rows: [],
    }

    const missingSite = checkLangParity(
      {
        kind: 'lang-parity',
        id: 'row-a',
        name: 'A',
        description: 'A',
        category: 'query',
        ports: { typescript: { status: 'implemented' } },
      },
      manifest,
      'root',
      process.cwd(),
    )
    expect(missingSite.severity).toBe('error')

    const noReason = checkLangParity(
      {
        kind: 'lang-parity',
        id: 'row-b',
        name: 'B',
        description: 'B',
        category: 'query',
        ports: {
          typescript: { status: 'implemented' },
          rust: { status: 'opt-out', reason: '   ' },
        },
      },
      manifest,
      'root',
      process.cwd(),
    )
    expect(noReason.severity).toBe('error')

    const correctlyClear = checkLangParity(
      {
        kind: 'lang-parity',
        id: 'row-c',
        name: 'C',
        description: 'C',
        category: 'query',
        ports: {
          typescript: { status: 'implemented' },
          rust: { status: 'opt-out', reason: 'correctly clear by design' },
        },
      },
      manifest,
      'root',
      process.cwd(),
    )
    expect(correctlyClear.severity).toBe('error')
  })

  it('exits 2 (drift) when a category="rejected" row is flipped to implemented', () => {
    const manifest: LockstepManifest = {
      sites: {
        typescript: { path: 'src' },
        rust: { path: 'rust' },
      },
      rows: [],
    }
    const report = checkLangParity(
      {
        kind: 'lang-parity',
        id: 'rejected/bad-pattern',
        name: 'Bad',
        description: 'Bad',
        category: 'rejected',
        ports: {
          typescript: { status: 'opt-out', reason: 'stays opt-out' },
          rust: { status: 'implemented' },
        },
      },
      manifest,
      'root',
      process.cwd(),
    )
    expect(report.severity).toBe('drift')
  })

  it('detects duplicate IDs within the same area but allows same ID across different areas', () => {
    const manifest: LockstepManifest = {
      sites: { typescript: { path: 'src' } },
      rows: [],
    }
    const row = {
      kind: 'lang-parity' as const,
      id: 'shared-id',
      name: 'S',
      description: 'S',
      category: 'query',
      ports: { typescript: { status: 'implemented' as const } },
    }
    expect(
      checkCrossRowConsistency(
        [
          { row, area: 'a' },
          { row, area: 'a' },
        ],
        manifest,
      ),
    ).toHaveLength(1)
    expect(
      checkCrossRowConsistency(
        [
          { row, area: 'a' },
          { row, area: 'b' },
        ],
        manifest,
      ),
    ).toEqual([])
  })

  it('validates manifest schema and checkMirrors drift/missing detection', () => {
    const bad = validateManifestObject(
      { rows: [{ kind: 'unknown', id: 'BAD' }] },
      'test.json',
    )
    expect(bad.ok).toBe(false)

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'lockstep-mirror-'))
    try {
      mkdirSync(path.join(tmp, 'a'), { recursive: true })
      writeFileSync(path.join(tmp, 'a/src.txt'), 'hello', 'utf8')
      expect(
        checkMirrors([{ source: 'a/src.txt', target: 'a/missing.txt' }], tmp)[0]
          ?.rule,
      ).toBe('lockstep-mirror-missing')
      writeFileSync(path.join(tmp, 'a/missing.txt'), 'world', 'utf8')
      expect(
        checkMirrors([{ source: 'a/src.txt', target: 'a/missing.txt' }], tmp)[0]
          ?.rule,
      ).toBe('lockstep-mirror-drift')
      writeFileSync(path.join(tmp, 'a/missing.txt'), 'hello', 'utf8')
      expect(
        checkMirrors([{ source: 'a/src.txt', target: 'a/missing.txt' }], tmp),
      ).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
