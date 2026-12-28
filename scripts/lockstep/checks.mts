import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type {
  FeatureParityReport,
  FeatureParityRow,
  FileForkReport,
  FileForkRow,
  LangParityReport,
  LangParityRow,
  LockstepManifest,
  MirrorPair,
  Row,
  SpecConformanceReport,
  SpecConformanceRow,
  VersionPinReport,
  VersionPinRow,
} from './types.mts'

export function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return []
  }
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(full))
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

export function checkRowConsistency(
  row: Row,
  area: string,
  seenIdsPerArea: Map<string, Set<string>>,
  upstreamAliases: Set<string>,
  siteKeys: Set<string>,
): string[] {
  const errors: string[] = []
  const loc = `[${area}/${row.id}]`
  let areaIds = seenIdsPerArea.get(area)
  if (!areaIds) {
    areaIds = new Set()
    seenIdsPerArea.set(area, areaIds)
  }
  if (areaIds.has(row.id)) {
    errors.push(`${loc} duplicate id within area`)
  }
  areaIds.add(row.id)

  if (row.kind !== 'lang-parity' && !upstreamAliases.has(row.upstream)) {
    errors.push(`${loc} upstream '${row.upstream}' not in upstreams map`)
  }
  if (
    row.kind === 'version-pin' &&
    row.materialization === 'sparse' &&
    (!row.sparse_cone || row.sparse_cone.length === 0)
  ) {
    errors.push(
      `${loc} materialization 'sparse' requires a non-empty sparse_cone`,
    )
  }
  if (row.kind === 'lang-parity') {
    for (const port of Object.keys(row.ports)) {
      if (!siteKeys.has(port)) {
        errors.push(`${loc} port '${port}' not in sites map`)
      }
    }
  }
  return errors
}

export function checkCrossRowConsistency(
  rowsWithArea: ReadonlyArray<{ row: Row; area: string }>,
  merged: LockstepManifest,
): string[] {
  const errors: string[] = []
  const seenIdsPerArea = new Map<string, Set<string>>()
  const upstreamAliases = new Set(Object.keys(merged.upstreams ?? {}))
  const siteKeys = new Set(Object.keys(merged.sites ?? {}))

  for (const { row, area } of rowsWithArea) {
    errors.push(
      ...checkRowConsistency(
        row,
        area,
        seenIdsPerArea,
        upstreamAliases,
        siteKeys,
      ),
    )
  }
  return errors
}

export function checkLangParityPorts(
  row: LangParityRow,
  declaredSites: string[],
  base: LangParityReport,
): void {
  for (const site of declaredSites) {
    if (!(site in row.ports)) {
      base.severity = 'error'
      base.messages.push(`port '${site}' missing (declared in sites)`)
    }
  }

  for (const [port, state] of Object.entries(row.ports)) {
    if (!declaredSites.includes(port)) {
      base.severity = 'error'
      base.messages.push(`port '${port}' not in sites map`)
    }
    if (state.status === 'opt-out') {
      const reason = state.reason?.trim() ?? ''
      if (!reason) {
        base.severity = 'error'
        base.messages.push(`port '${port}' is opt-out without a reason`)
      } else if (
        row.category !== 'rejected' &&
        /^correctly clear\b/i.test(reason)
      ) {
        base.severity = 'error'
        base.messages.push(
          `Non-rejected row '${row.id}' in port '${port}' uses opt-out with '${reason}' — satisfied invariants must use 'implemented'`,
        )
      }
    } else if (row.category === 'rejected') {
      base.severity = 'drift'
      base.messages.push(
        `REJECTED anti-pattern reintroduced: port '${port}' is '${state.status}' (must be 'opt-out' for category=rejected)`,
      )
    }
  }
}

export function checkLangParityAssertions(
  row: LangParityRow,
  rootDir: string,
  activeSite: string | undefined,
  base: LangParityReport,
): void {
  if (base.severity !== 'ok' || !row.assertions) {
    return
  }
  const siteActive =
    activeSite === undefined || row.ports[activeSite]?.status === 'implemented'
  if (!siteActive) {
    return
  }

  for (const assertion of row.assertions) {
    if (!assertion.path) {
      continue
    }
    const full = path.join(rootDir, assertion.path)
    if (!existsSync(full)) {
      base.severity = 'error'
      const label =
        assertion.kind === 'file-exists'
          ? `assertion file-exists failed: ${assertion.path}`
          : `assertion pattern-match file missing: ${assertion.path}`
      base.messages.push(label)
      continue
    }
    if (assertion.kind === 'pattern-match' && assertion.pattern) {
      const text = readFileSync(full, 'utf8')
      if (!new RegExp(assertion.pattern, 'u').test(text)) {
        base.severity = 'drift'
        base.messages.push(
          `assertion pattern-match failed in ${assertion.path}: /${assertion.pattern}/`,
        )
      }
    }
  }
}

export function checkLangParity(
  row: LangParityRow,
  manifest: LockstepManifest,
  area: string,
  rootDir: string,
  activeSite?: string,
): LangParityReport {
  const messages: string[] = []
  const base: LangParityReport = {
    kind: 'lang-parity',
    area,
    id: row.id,
    severity: 'ok',
    messages,
    category: row.category,
    ports: row.ports,
  }

  const declaredSites = Object.keys(manifest.sites ?? {})
  if (declaredSites.length === 0) {
    base.severity = 'error'
    messages.push("manifest has lang-parity rows but no top-level 'sites' map")
    return base
  }

  checkLangParityPorts(row, declaredSites, base)
  checkLangParityAssertions(row, rootDir, activeSite, base)

  return base
}

export function checkFeatureParity(
  row: FeatureParityRow,
  manifest: LockstepManifest,
  area: string,
  rootDir: string,
): FeatureParityReport {
  const messages: string[] = []
  const localDir = path.join(rootDir, row.local_area)
  const testDir = path.join(rootDir, row.test_area ?? row.local_area)
  const allLocal = walkFiles(localDir).filter(
    f => !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(f),
  )
  const allTests = walkFiles(testDir).filter(f =>
    /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(f),
  )

  const scorePatterns = (
    files: readonly string[],
    patterns: readonly string[] | undefined,
  ): number => {
    if (!patterns || patterns.length === 0) {
      return 1
    }
    let hits = 0
    const contents = files.map(f => readFileSync(f, 'utf8'))
    for (const pat of patterns) {
      const re = new RegExp(pat, 'u')
      if (contents.some(c => re.test(c))) {
        hits += 1
      } else {
        messages.push(`missing pattern /${pat}/`)
      }
    }
    return hits / patterns.length
  }

  const codeScore = scorePatterns(allLocal, row.code_patterns)
  const testScore = scorePatterns(allTests, row.test_patterns)
  let fixtureScore = 1
  if (row.fixture_check) {
    const fixPath = path.join(rootDir, row.fixture_check.fixture_path)
    if (!existsSync(fixPath)) {
      fixtureScore = 0
      messages.push(`missing fixture: ${row.fixture_check.fixture_path}`)
    }
  }

  const totalScore = (codeScore + testScore + fixtureScore) / 3
  const floor = row.criticality / 10
  const severity =
    !(row.upstream in (manifest.upstreams ?? {})) || !existsSync(localDir)
      ? 'error'
      : totalScore < floor
        ? 'drift'
        : 'ok'

  return {
    kind: 'feature-parity',
    area,
    id: row.id,
    severity,
    messages,
    upstream: row.upstream,
    local_area: row.local_area,
    criticality: row.criticality,
    code_score: Number(codeScore.toFixed(2)),
    test_score: Number(testScore.toFixed(2)),
    fixture_score: Number(fixtureScore.toFixed(2)),
    total_score: Number(totalScore.toFixed(2)),
  }
}

export function checkFileFork(
  row: FileForkRow,
  manifest: LockstepManifest,
  area: string,
  rootDir: string,
): FileForkReport {
  const messages: string[] = []
  const upstream = manifest.upstreams?.[row.upstream]
  const localExists = existsSync(path.join(rootDir, row.local))
  if (!upstream) {
    messages.push(`unknown upstream '${row.upstream}'`)
  }
  if (!localExists) {
    messages.push(`local file missing: ${row.local}`)
  }
  return {
    kind: 'file-fork',
    area,
    id: row.id,
    severity: messages.length > 0 ? 'error' : 'ok',
    messages,
    local: row.local,
    upstream: row.upstream,
    upstream_path: row.upstream_path,
    forked_at_sha: row.forked_at_sha,
    drift: [],
  }
}

export function checkVersionPin(
  row: VersionPinRow,
  manifest: LockstepManifest,
  area: string,
): VersionPinReport {
  const messages: string[] = []
  const upstream = manifest.upstreams?.[row.upstream]
  if (!upstream) {
    messages.push(`unknown upstream '${row.upstream}'`)
  }
  return {
    kind: 'version-pin',
    area,
    id: row.id,
    severity: messages.length > 0 ? 'error' : 'ok',
    messages,
    upstream: row.upstream,
    pinned_sha: row.pinned_sha,
    pinned_tag: row.pinned_tag,
    upgrade_policy: row.upgrade_policy,
  }
}

export function checkSpecConformance(
  row: SpecConformanceRow,
  manifest: LockstepManifest,
  area: string,
  rootDir: string,
): SpecConformanceReport {
  const messages: string[] = []
  if (!manifest.upstreams?.[row.upstream]) {
    messages.push(`unknown upstream '${row.upstream}'`)
  }
  if (!existsSync(path.join(rootDir, row.local_impl))) {
    messages.push(`local_impl missing: ${row.local_impl}`)
  }
  return {
    kind: 'spec-conformance',
    area,
    id: row.id,
    severity: messages.length > 0 ? 'error' : 'ok',
    messages,
    upstream: row.upstream,
    local_impl: row.local_impl,
    spec_version: row.spec_version,
    spec_path: row.spec_path,
  }
}

export function checkMirrors(
  pairs: readonly MirrorPair[],
  rootDir: string,
): Array<{
  rule: 'lockstep-mirror-missing' | 'lockstep-mirror-drift'
  message: string
}> {
  const issues: Array<{
    rule: 'lockstep-mirror-missing' | 'lockstep-mirror-drift'
    message: string
  }> = []
  for (const pair of pairs) {
    const src = path.join(rootDir, pair.source)
    const dst = path.join(rootDir, pair.target)
    const srcExists = existsSync(src)
    const dstExists = existsSync(dst)
    if (!srcExists && !dstExists) {
      continue
    }
    if (!srcExists || !dstExists) {
      issues.push({
        rule: 'lockstep-mirror-missing',
        message: `Mirror pair incomplete: "${pair.source}" (${srcExists ? 'present' : 'missing'}) vs "${pair.target}" (${dstExists ? 'present' : 'missing'})`,
      })
      continue
    }
    if (readFileSync(src, 'utf8') !== readFileSync(dst, 'utf8')) {
      issues.push({
        rule: 'lockstep-mirror-drift',
        message: `Mirror drift between "${pair.source}" and "${pair.target}"`,
      })
    }
  }
  return issues
}
