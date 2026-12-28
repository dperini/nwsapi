import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadEngineConstants } from '../../scripts/engine/constants/sync.mts'
import {
  FLOOR_RULE_IDS,
  extractReasonRefs,
  formatFloorReport,
  parseFileExcuses,
  ratchetEngineDryBudget,
  scanEngineFloor,
  scanFileForFloor,
} from '../../scripts/engine/floor.mts'

describe('engine DRY floor detection and Pulk Canon DRY excuse directives', () => {
  it('passes live repository floor check with zero unexcused, invalid, stale, or budget violations', () => {
    const manifest = loadEngineConstants()
    const report = scanEngineFloor([process.cwd()], manifest)
    expect(report.invalidExcuses).toEqual([])
    expect(report.staleExcuses).toEqual([])
    expect(report.budgetCheck?.violations ?? []).toEqual([])
    expect(report.totals.unexcusedHits).toBe(0)
    expect(report.totals.floorPct).toBe(100)
    expect(report.ok).toBe(true)
    const rendered = formatFloorReport(report)
    expect(rendered).toContain('| **TOTAL** |')
    expect(rendered).toContain('| Engine | Files | Rules | Shared |')
    expect(rendered).toContain('| `ts` |')
    expect(rendered).toContain('100.0%')
  })

  it('supports all 5 canonical Pulk scopes (line, next, start..stop, file, context-inferred bare) across //, /* */, and # comments plus multi-line initializers', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-test-'))
    try {
      const sample = writeFixtureLines(tmp, 'sample.blood', [
        'pub struct Cache {',
        '    // canon: ignore-start(array-size-literal) -- Blood 0.0.19 requires integer literal array sizes',
        '    pub a: [u64; 32],',
        '    pub b: [u64; 32],',
        '    // canon: ignore-stop',
        '    /* canon: ignore-next(sentinel-literal) -- 32-bit all-ones mask for bitset range shift */',
        '    pub m: u32 = 0xffffffffu32,',
        '    pub x: u32 = 0xffffu32, // canon: ignore(sentinel-literal) -- Explicit 16-bit bitmask test value',
        '    pub y: u32 = 0x7fffffffu32, // canon: ignore-line(sentinel-literal) -- Explicit ignore-line sentinel',
        '}',
      ])
      const res = scanFileForFloor(sample, 'blood/sample.blood', 'blood')
      expect(res.invalidExcuses).toEqual([])
      expect(res.hits).toHaveLength(5)
      expect(res.hits.every(h => h.excuse !== null)).toBe(true)
      expect(res.excuses.every(ex => ex.usedCount > 0)).toBe(true)

      const fileScoped = writeFixtureLines(tmp, 'file_scoped.mts', [
        '# canon: ignore-file(sentinel-literal) -- Whole-file bitset test shim frozen at floor',
        'export const MASK_A = 0xffffffff',
        'export const MASK_B = 0x7fffffff',
      ])
      const fileRes = scanFileForFloor(fileScoped, 'src/file_scoped.mts', 'ts')
      expect(fileRes.invalidExcuses).toEqual([])
      expect(fileRes.hits).toHaveLength(2)
      expect(fileRes.excuses[0]?.scope).toBe('file')
      expect(fileRes.excuses[0]?.usedCount).toBe(2)

      const multiInit = writeFixtureLines(tmp, 'multi_init.mts', [
        '// canon: ignore-next(sentinel-literal) -- Multi-line array initializer covered across ()[]{}',
        'export const MASKS = [',
        '  1,',
        '  0xffffffff,',
        ']',
        '// canon: ignore-next(sentinel-literal) -- Control-flow header does not leak into block body',
        'if (0xffffffff > 0) {',
        '  const leaked = 0x7fffffff',
        '}',
      ])
      const multiRes = scanFileForFloor(multiInit, 'src/multi_init.mts', 'ts')
      expect(multiRes.invalidExcuses).toEqual([])
      expect(multiRes.hits).toHaveLength(3)
      expect(multiRes.hits[0]?.excuse).not.toBeNull()
      expect(multiRes.hits[1]?.excuse).not.toBeNull()
      expect(multiRes.hits[2]?.excuse).toBeNull()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('enforces all excuse invariants: unknown-rule, unreasoned-excuse, placeholder-reason, broken-citation, empty-excuse, orphan-stop, unclosed-start, redundant-excuse, and legacy rejection', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-inv-'))
    try {
      mkdirSync(path.join(tmp, 'rust'), { recursive: true })
      writeFileSync(
        path.join(tmp, 'rust', 'real.rs'),
        'pub fn ok() {}\n',
        'utf8',
      )

      const lines = [
        'const a = 1 // canon: ignore(not-a-rule) -- some valid looking reason here',
        'const b = 1 // canon: ignore(hash-magic) -- short',
        'const c = 1 // canon: ignore(hash-magic) -- because placeholder words must fail',
        'const d = 1 // canon: ignore-end(hash-magic) -- invalid scope',
        '// canon: ignore-stop(hash-magic)',
        '// canon: ignore-line(hash-magic) -- standalone comment has no code on same line',
        '// canon: ignore-start(hash-magic) -- empty block with no code inside',
        '// just a comment',
        '// canon: ignore-stop',
        '// canon: ignore-next(hash-magic) -- cites real rust/real.rs and missing blood/ghost.blood',
        'const e = 0x811c9dc5',
        '// canon: ignore-next(hash-magic) -- first stack on same line',
        '// canon: ignore-next(hash-magic) -- duplicate stack on same line',
        'const f = 0x811c9dc5',
        'const legacy = 1 // engine-floor-excuse(hash-magic): legacy syntax rejected',
        '// canon: ignore-start(swar-mask) -- Valid explanation for an unclosed block',
      ]
      const parsed = parseFileExcuses(
        'src/bad.mts',
        lines,
        FLOOR_RULE_IDS,
        undefined,
        undefined,
        { citationRoots: [tmp] },
      )
      expect(
        extractReasonRefs(
          'verified in rust/real.rs, blood/tree.blood, and rattle/q.rt',
        ),
      ).toEqual(['rust/real.rs', 'blood/tree.blood', 'rattle/q.rt'])

      const kinds = parsed.invalid.map(i => i.kind)
      expect(kinds).toContain('unknown-rule')
      expect(kinds).toContain('unreasoned-excuse')
      expect(kinds).toContain('placeholder-reason')
      expect(kinds).toContain('orphan-stop')
      expect(kinds).toContain('empty-excuse')
      expect(kinds).toContain('broken-citation')
      expect(kinds).toContain('redundant-excuse')
      expect(kinds).toContain('unclosed-start')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('flags unused-excuse directives, unexcused hits, and downward-only data/dry/budget.json ratchets', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-stale-'))
    try {
      copyFileSyncOrWriteManifest(tmp)
      writeFixtureLines(tmp, 'src/example.mts', [
        '// canon: ignore-next(hash-magic) -- Stale excuse placed on a harmless line',
        'export const benign = 42',
        'export const leaked = 0x811c9dc5',
      ])
      writeFixtureJson(tmp, 'data/dry/budget.json', {
        schemaVersion: 1,
        maxExcusedSymbols: 0,
        maxExcusedHits: 0,
        maxExcusedDirectives: 0,
        maxExcusedLines: 0,
        maxUnexcusedHits: 0,
      })

      const manifest = loadEngineConstants()
      const report = scanEngineFloor([tmp], manifest)
      expect(report.ok).toBe(false)
      expect(report.staleExcuses).toHaveLength(1)
      expect(report.staleExcuses[0]?.ruleId).toBe('hash-magic')
      expect(report.totals.unexcusedHits).toBe(1)
      expect(report.budgetCheck?.violations.length).toBeGreaterThanOrEqual(1)

      writeFixtureLines(tmp, 'src/example.mts', [
        '// canon: ignore-next(hash-magic) -- Intentional FNV constant in isolated fixture',
        'export const excused = 0x811c9dc5',
      ])
      writeFixtureJson(tmp, 'data/dry/budget.json', {
        schemaVersion: 1,
        maxExcusedSymbols: 5,
        maxExcusedHits: 5,
        maxExcusedDirectives: 5,
        maxExcusedLines: 5,
        maxUnexcusedHits: 0,
      })
      const cleanReport = scanEngineFloor([tmp], manifest)
      expect(cleanReport.ok).toBe(true)
      expect(cleanReport.budgetCheck?.canRatchet).toBe(true)
      expect(cleanReport.floorBreakerHint).toContain('Floor breaker!')

      const rRes = ratchetEngineDryBudget(
        tmp,
        {
          sitesScanned: cleanReport.sitesScanned,
          activeExcuses: cleanReport.totals.activeExcuses,
          excusedHits: cleanReport.totals.excusedHits,
          excusedLines: cleanReport.totals.excusedLines,
          unexcusedHits: cleanReport.totals.unexcusedHits,
        },
        false,
        cleanReport.budgetCheck,
      )
      expect(rRes.ok).toBe(true)
      const ratcheted = JSON.parse(
        readFileSync(path.join(tmp, 'data', 'dry', 'budget.json'), 'utf8'),
      ) as { maxExcusedDirectives: number; maxExcusedHits: number }
      expect(ratcheted.maxExcusedDirectives).toBe(1)
      expect(ratcheted.maxExcusedHits).toBe(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('skips generated files and Rust #[cfg(test)] blocks when scanning production floor', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-skip-'))
    try {
      writeFixtureLines(tmp, 'rust/src/engine_constants.rs', [
        'pub const FNV: u32 = 0x811c_9dc5;',
      ])
      writeFixtureLines(tmp, 'rust/src/prod.rs', [
        'pub fn clean() -> u32 { 1 }',
        '#[cfg(test)]',
        'mod tests {',
        '    #[test]',
        '    fn t() { let _x = 0x811c_9dc5u32; }',
        '}',
      ])
      const report = scanEngineFloor([tmp], loadEngineConstants())
      expect(report.ok).toBe(true)
      expect(report.totals.rawHits).toBe(0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('handles dereferences starting with *, odd Rust lifetimes, nested block comments, multi-line raw strings, stacked ignore-next excuses, nested distinct-rule blocks, and directive mentions in strings', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-edge-'))
    try {
      const derefRs = path.join(tmp, 'deref.rs')
      writeFileSync(
        derefRs,
        [
          'pub fn deref_leak(p: &mut u32) {',
          '    *p = 0x811c_9dc5;',
          '}',
          "pub fn odd_lifetime<'src>(s: &'src str) -> usize { s.len() } // comment: 0x811c_9dc5",
          '/* outer /* inner */ 0x811c_9dc5 still comment */',
          '#[cfg(test)]',
          'mod tests {',
          '    fn t() {',
          '        let css = r#"',
          '            // canon: ignore-stop',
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
        [16, 'hash-magic'],
      ])

      const stackedRs = path.join(tmp, 'stacked.rs')
      writeFileSync(
        stackedRs,
        [
          '// canon: ignore-next(sentinel-literal) -- Explicit sentinel value for local stack test',
          '// canon: ignore-next(array-size-literal) -- Local stack array capacity unrelated to manifest',
          '// Ordinary explanatory comment and blank line must not prematurely consume ignore-next:',
          '',
          'pub fn f() -> [u32; 4] { [0xffff_ffffu32; 4] }',
          '// canon: ignore-start(array-size-literal) -- Local stack array capacity unrelated to manifest',
          '// canon: ignore-start(sentinel-literal) -- Explicit sentinel value for nested block test',
          'pub fn g() -> [u32; 4] { [0xffff_ffffu32; 4] }',
          '// canon: ignore-stop(sentinel-literal)',
          '// canon: ignore-stop(array-size-literal)',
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
          'export const HELP = "Use // canon: ignore-next(<rule>) -- <reason>"',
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

      const pass9Sample = path.join(tmp, 'shared_soa_leak.rs')
      writeFileSync(
        pass9Sample,
        [
          'pub const ELEMENT_NODE: u8 = 1;',
          'pub const COLUMN_COUNT: usize = 6;',
          'pub fn bad_c1(v: u32) -> bool { (0x80..=0x9f).contains(&v) }',
          'fn fnv1a_32(bytes: &[u8]) -> u32 { bytes.len() as u32 }',
          '',
        ].join('\n'),
        'utf8',
      )
      const pass9Res = scanFileForFloor(
        pass9Sample,
        'rust/wasm/src/shared_soa_leak.rs',
        'rust',
      )
      expect(pass9Res.hits.map(h => h.ruleId)).toEqual([
        'dom-node-type',
        'shared-soa-layout',
        'unicode-boundary',
        'form-and-ai-tables',
      ])

      const bloodTestSample = path.join(tmp, 'blood_test_skip.blood')
      writeFileSync(
        bloodTestSample,
        [
          'pub fn prod_ok() -> u32 { 1u32 }',
          'test "quoted blood test block skipped from production scan" {',
          '    let _test_only = 0x811c9dc5u32',
          '}',
          'test fn named_blood_test_fn_skipped() {',
          '    let _test_only2 = 0x01000193u32',
          '}',
          'pub fn prod_leak() -> u32 { 0x811c9dc5u32 }',
          '',
        ].join('\n'),
        'utf8',
      )
      const bloodTestRes = scanFileForFloor(
        bloodTestSample,
        'blood/dom/blood_test_skip.blood',
        'blood',
      )
      expect(bloodTestRes.hits.map(h => [h.line, h.ruleId])).toEqual([
        [8, 'hash-magic'],
      ])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('handles multi-line block-comment pragmas, JS regexes with /* or quotes, single-quoted parens, non-leaking for/if-let/default-arg headers, strict excusedLines matching, malformed tags, and multi-root TS worktree resolution', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-floor-robust-'))
    try {
      const tsRobust = writeFixtureLines(tmp, 'robust.mts', [
        'export const GLOB_CHAR_CLASS_RE = /[/*]/',
        'export const QUOTE_RE = /"/; export const INLINE_OK = 0x811c9dc5 // canon: ignore-line(hash-magic) -- Regex quote must not swallow trailing pragma',
        '/*',
        ' * canon: ignore-next(sentinel-literal) -- Multi-line block comment pragma supported',
        ' */',
        "export const PAIR = [0xffffffff, '(']",
        'export const UNEXCUSED_AFTER_PAREN = 0x7fffffff',
        '// canon: ignore-next(sentinel-literal) -- For-loop header must not leak into loop body',
        'for (let i = 0; i < 0xffffffff; i += 1) {',
        '  const leakedInFor = 0x7fffffff',
        '}',
        '// canon: ignore-next(sentinel-literal) -- Function default param must not leak into body',
        'export function score(limit = 0xffffffff) {',
        '  return limit > 0 ? 0x7fffffff : 0',
        '}',
        'export const ON_START = 0xffffffff // canon: ignore-start(sentinel-literal) -- Block only covers lines strictly inside start..stop',
        'export const IN_BLOCK = 0xffffffff',
        'export const ON_STOP = 0xffffffff // canon: ignore-stop',
      ])
      const tsRes = scanFileForFloor(tsRobust, 'src/robust.mts', 'ts')
      expect(tsRes.invalidExcuses).toEqual([])
      expect(
        tsRes.hits.filter(h => h.excuse === null).map(h => h.line),
      ).toEqual([7, 10, 14, 16, 18])

      const rsRobust = writeFixtureLines(tmp, 'closures.rs', [
        'pub fn check_closures_and_if_let() -> u32 {',
        '    // canon: ignore-next(sentinel-literal) -- Multi-line closure assignment continues across braces',
        '    let mask_fn = |v: u32| {',
        '        v ^ 0xffff_ffffu32',
        '    };',
        '    // canon: ignore-next(sentinel-literal) -- Rust if-let header must not leak into branch body',
        '    if let Some(x) = Some(0xffff_ffffu32) {',
        '        let leaked = 0x7fff_ffffu32;',
        '        return mask_fn(x) ^ leaked;',
        '    }',
        '    0',
        '}',
      ])
      const rsRes = scanFileForFloor(rsRobust, 'rust/closures.rs', 'rust')
      expect(rsRes.invalidExcuses).toEqual([])
      expect(rsRes.hits.map(h => [h.line, Boolean(h.excuse)])).toEqual([
        [4, true],
        [7, true],
        [8, false],
      ])

      const malformedParsed = parseFileExcuses(
        'src/malformed.mts',
        [
          '// canon: ignore-next(sentinel-literal -- missing closing paren',
          'const a = 0xffffffff',
          '// canon: ignore_next(sentinel-literal) -- underscore scope typo',
          'const b = 0xffffffff',
          '// canon: ignore-start(sentinel-literal) -- short',
          'const c = 0xffffffff',
          '// canon: ignore-stop',
          '// canon: ignore-next(sentinel-literal) -- first excuse via next',
          'const d = 0xffffffff // canon: ignore-line(sentinel-literal) -- redundant overlap on same line',
        ],
        FLOOR_RULE_IDS,
      )
      expect(malformedParsed.invalid.map(i => [i.line, i.kind])).toEqual([
        [1, 'unknown-rule'],
        [3, 'unknown-rule'],
        [5, 'unreasoned-excuse'],
        [9, 'redundant-excuse'],
      ])

      const hybridRustWt = path.join(tmp, 'wt-rs')
      const dedicatedTsWt = path.join(tmp, 'wt-ts')
      writeFixtureLines(hybridRustWt, 'rust/lib.rs', [
        'pub fn ok() -> u32 { 1 }',
      ])
      writeFixtureLines(hybridRustWt, 'src/native-only.mts', [
        'export const UNEXCUSED_IN_HYBRID = 0xffffffff',
      ])
      writeFixtureLines(dedicatedTsWt, 'src/clean.mts', [
        'export const CLEAN_TS = 1',
      ])
      const multiReport = scanEngineFloor(
        [hybridRustWt, dedicatedTsWt],
        loadEngineConstants(),
        { budgetPath: null },
      )
      expect(multiReport.ok).toBe(true)
      expect(multiReport.sitesScanned).toEqual(['rust', 'ts'])
      expect(multiReport.totals.unexcusedHits).toBe(0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

function writeFixtureLines(
  root: string,
  rel: string,
  lines: readonly string[],
): string {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8')
  return full
}

function writeFixtureJson(root: string, rel: string, value: unknown): void {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, JSON.stringify(value), 'utf8')
}

function copyFileSyncOrWriteManifest(tmp: string): void {
  mkdirSync(path.join(tmp, '.config', 'repo'), { recursive: true })
  writeFileSync(
    path.join(tmp, '.config', 'repo', 'engine-constants.json'),
    readFileSync(
      path.join(process.cwd(), '.config', 'repo', 'engine-constants.json'),
      'utf8',
    ),
    'utf8',
  )
}
