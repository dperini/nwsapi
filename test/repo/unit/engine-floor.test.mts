import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadEngineConstants } from '../../../scripts/engine/constants/sync.mts'
import {
  FLOOR_RULE_IDS,
  formatFloorReport,
  parseFileExcuses,
  scanEngineFloor,
  scanFileForFloor,
} from '../../../scripts/engine/floor.mts'

describe('engine DRY floor detection and excuse directives', () => {
  it('passes live repository floor check with zero unexcused, invalid, or stale excuses', () => {
    const manifest = loadEngineConstants()
    const report = scanEngineFloor([process.cwd()], manifest)
    expect(report.invalidExcuses).toEqual([])
    expect(report.staleExcuses).toEqual([])
    expect(report.totals.unexcusedHits).toBe(0)
    expect(report.totals.floorPct).toBe(100)
    expect(report.ok).toBe(true)
    const rendered = formatFloorReport(report)
    expect(rendered).toContain('| **TOTAL** |')
    expect(rendered).toContain('100.0%')
  })

  it('supports same-line, next-line, and block excuse directives', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-test-'))
    try {
      const sample = path.join(tmp, 'sample.blood')
      writeFileSync(
        sample,
        [
          'pub struct Cache {',
          '    // engine-floor-excuse-start(array-size-literal): Blood 0.0.19 requires integer literal array sizes',
          '    pub a: [u64; 32],',
          '    pub b: [u64; 32],',
          '    // engine-floor-excuse-end(array-size-literal)',
          '    // engine-floor-excuse-next(sentinel-literal): 32-bit all-ones mask for bitset range shift',
          '    pub m: u32 = 0xffffffffu32,',
          '    pub x: u32 = 0xffffu32, // engine-floor-excuse(sentinel-literal): Explicit 16-bit bitmask test value',
          '}',
          '',
        ].join('\n'),
        'utf8',
      )

      const res = scanFileForFloor(sample, 'blood/sample.blood', 'blood')
      expect(res.invalidExcuses).toEqual([])
      expect(res.hits).toHaveLength(4)
      expect(res.hits.every(h => h.excuse !== null)).toBe(true)
      expect(res.excuses.every(ex => ex.usedCount > 0)).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('rejects unknown rules, missing/short/placeholder reasons, malformed directives, and unclosed blocks', () => {
    const lines = [
      'const a = 1 // engine-floor-excuse(not-a-rule): some valid looking reason here',
      'const b = 1 // engine-floor-excuse(hash-magic): short',
      'const c = 1 // engine-floor-excuse(hash-magic): todo fix this later maybe',
      'const d = 1 // engine-floor-excuse missing parens',
      '// engine-floor-excuse-end(hash-magic)',
      '// engine-floor-excuse-start(swar-mask): Valid explanation for an unclosed block',
    ]
    const parsed = parseFileExcuses('src/bad.mts', lines, FLOOR_RULE_IDS)
    expect(parsed.excuses).toHaveLength(0)
    expect(parsed.invalid).toHaveLength(6)
    expect(parsed.invalid[0]?.message).toContain('Unknown or missing floor rule')
    expect(parsed.invalid[1]?.message).toContain('at least 12 characters')
    expect(parsed.invalid[2]?.message).toContain('not a placeholder')
    expect(parsed.invalid[3]?.message).toContain('Malformed')
    expect(parsed.invalid[4]?.message).toContain('Unmatched')
    expect(parsed.invalid[5]?.message).toContain('Unclosed')
  })

  it('flags stale (unused) excuses and unexcused hits cleanly', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-stale-'))
    try {
      mkdirSync(path.join(tmp, 'src'), { recursive: true })
      writeFileSync(
        path.join(tmp, 'src', 'example.mts'),
        [
          '// engine-floor-excuse-next(hash-magic): Stale excuse placed on a harmless line',
          'export const benign = 42',
          'export const leaked = 0x811c9dc5',
          '',
        ].join('\n'),
        'utf8',
      )

      const manifest = loadEngineConstants()
      const report = scanEngineFloor([tmp], manifest)
      expect(report.ok).toBe(false)
      expect(report.staleExcuses).toHaveLength(1)
      expect(report.staleExcuses[0]?.ruleId).toBe('hash-magic')
      expect(report.totals.unexcusedHits).toBe(1)
      expect(report.hits[0]?.ruleId).toBe('hash-magic')
      expect(report.hits[0]?.excuse).toBeNull()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('skips generated files and Rust #[cfg(test)] blocks when scanning production floor', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-skip-'))
    try {
      mkdirSync(path.join(tmp, 'rust', 'src'), { recursive: true })
      writeFileSync(
        path.join(tmp, 'rust', 'src', 'engine_constants.rs'),
        'pub const FNV: u32 = 0x811c_9dc5;\n',
        'utf8',
      )
      writeFileSync(
        path.join(tmp, 'rust', 'src', 'prod.rs'),
        [
          'pub fn clean() -> u32 { 1 }',
          '#[cfg(test)]',
          'mod tests {',
          '    #[test]',
          '    fn t() {',
          '        let _x = 0x811c_9dc5u32;',
          '    }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      )

      const manifest = loadEngineConstants()
      const report = scanEngineFloor([tmp], manifest)
      expect(report.ok).toBe(true)
      expect(report.totals.rawHits).toBe(0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('handles dereferences starting with *, odd Rust lifetimes, block comments, multi-line raw strings, stacked -next excuses, and directive mentions in strings', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-edge-'))
    try {
      const derefRs = path.join(tmp, 'deref.rs')
      writeFileSync(
        derefRs,
        [
          'pub fn deref_leak(p: &mut u32) {',
          '    *p = 0x811c_9dc5;',
          '}',
          "pub fn odd_lifetime(s: &'static str) -> usize { s.len() } // comment: 0x811c_9dc5",
          '/* outer /* inner */ 0x811c_9dc5 still comment */',
          '#[cfg(test)]',
          'mod tests {',
          '    fn t() {',
          '        let css = r#"',
          '            div { color: red;',
          '        "#;',
          '        let _ok = 0x811c_9dc5u32;',
          '    }',
          '}',
          'pub fn post_test_leak() -> u32 { 0x0100_0193 }',
          '',
        ].join('\n'),
        'utf8',
      )
      const rsRes = scanFileForFloor(derefRs, 'rust/deref.rs', 'rust')
      expect(rsRes.invalidExcuses).toEqual([])
      expect(rsRes.hits.map(h => [h.line, h.ruleId])).toEqual([
        [2, 'hash-magic'],
        [15, 'hash-magic'],
      ])

      const stackedRs = path.join(tmp, 'stacked.rs')
      writeFileSync(
        stackedRs,
        [
          '// engine-floor-excuse-next(sentinel-literal): Explicit sentinel value for local stack test',
          '// engine-floor-excuse-next(array-size-literal): Local stack array capacity unrelated to manifest',
          'pub fn f() -> [u32; 4] { [0xffff_ffffu32; 4] }',
          '// engine-floor-excuse-start(array-size-literal): Local stack array capacity unrelated to manifest',
          '// engine-floor-excuse-start(sentinel-literal): Explicit sentinel value for nested block test',
          'pub fn g() -> [u32; 4] { [0xffff_ffffu32; 4] }',
          '// engine-floor-excuse-end(sentinel-literal)',
          '// engine-floor-excuse-end(array-size-literal)',
          '',
        ].join('\n'),
        'utf8',
      )
      const stackedRes = scanFileForFloor(stackedRs, 'rust/stacked.rs', 'rust')
      expect(stackedRes.invalidExcuses).toEqual([])
      expect(stackedRes.hits).toHaveLength(4)
      expect(stackedRes.hits.every(h => h.excuse !== null)).toBe(true)
      expect(stackedRes.excuses.every(ex => ex.usedCount === 1)).toBe(true)

      const tsEdge = path.join(tmp, 'edge.mts')
      writeFileSync(
        tsEdge,
        [
          'export const HELP = "Use // engine-floor-excuse(<rule>): <reason>"',
          '/* inline */ export const X = 0x811c9dc5',
          'export const a = 1 /* multiline',
          '0x811c9dc5',
          '*/',
          'export function mul(v: number) {',
          '  return v',
          '    * 0x01000193',
          '}',
          '',
        ].join('\n'),
        'utf8',
      )
      const tsRes = scanFileForFloor(tsEdge, 'src/edge.mts', 'ts')
      expect(tsRes.invalidExcuses).toEqual([])
      expect(tsRes.hits.map(h => [h.line, h.ruleId])).toEqual([
        [2, 'hash-magic'],
        [8, 'hash-magic'],
      ])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
