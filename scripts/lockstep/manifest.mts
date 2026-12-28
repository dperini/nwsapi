import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { LockstepManifest, Row, Site, Upstream } from './types.mts'

const ROW_ID_RE = /^[a-z0-9][a-z0-9-]*(?:\/[A-Za-z0-9_-]+)?$/u
const SHA40_RE = /^[0-9a-f]{40}$/u
const URL_RE = /^https?:\/\/[^/\s]+/u

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function resolveManifestRoot(repoRoot: string): string {
  const candidates = [
    path.join(repoRoot, 'lockstep.json'),
    path.join(repoRoot, '.config/lockstep.json'),
  ]
  return candidates.find(p => existsSync(p)) ?? candidates[1]!
}

export function validateUpstreamsSection(
  upstreams: unknown,
  filePath: string,
  errors: string[],
): void {
  if (upstreams === undefined) {
    return
  }
  if (!isRecord(upstreams)) {
    errors.push(`${filePath}: "upstreams" must be an object`)
    return
  }
  for (const [k, v] of Object.entries(upstreams)) {
    if (
      !isRecord(v) ||
      !isNonEmptyString(v['submodule']) ||
      !isNonEmptyString(v['repo']) ||
      !URL_RE.test(v['repo'])
    ) {
      errors.push(
        `${filePath}: upstream "${k}" must declare non-empty "submodule" and http(s) "repo"`,
      )
    }
  }
}

export function validateSitesSection(
  sites: unknown,
  filePath: string,
  errors: string[],
): void {
  if (sites === undefined) {
    return
  }
  if (!isRecord(sites)) {
    errors.push(`${filePath}: "sites" must be an object`)
    return
  }
  for (const [k, v] of Object.entries(sites)) {
    if (!isRecord(v) || !isNonEmptyString(v['path'])) {
      errors.push(`${filePath}: site "${k}" must declare non-empty "path"`)
    }
  }
}

export function validateLangParityRow(
  row: Record<string, unknown>,
  i: number,
  filePath: string,
  errors: string[],
): void {
  for (const req of ['name', 'description', 'category']) {
    if (typeof row[req] !== 'string') {
      errors.push(`${filePath}: rows[${i}].${req} must be a string`)
    }
  }
  if (!isRecord(row['ports'])) {
    errors.push(`${filePath}: rows[${i}].ports must be an object`)
    return
  }
  for (const [pKey, pVal] of Object.entries(row['ports'])) {
    if (
      !isRecord(pVal) ||
      (pVal['status'] !== 'implemented' && pVal['status'] !== 'opt-out')
    ) {
      errors.push(
        `${filePath}: rows[${i}].ports.${pKey}.status must be "implemented" or "opt-out"`,
      )
    }
  }
}

export function validateFileForkRow(
  row: Record<string, unknown>,
  i: number,
  filePath: string,
  errors: string[],
): void {
  for (const req of ['upstream', 'local', 'upstream_path']) {
    if (!isNonEmptyString(row[req])) {
      errors.push(`${filePath}: rows[${i}].${req} must be non-empty`)
    }
  }
  if (
    typeof row['forked_at_sha'] !== 'string' ||
    !SHA40_RE.test(row['forked_at_sha'])
  ) {
    errors.push(
      `${filePath}: rows[${i}].forked_at_sha must be a 40-char hex SHA`,
    )
  }
  if (!Array.isArray(row['deviations']) || row['deviations'].length === 0) {
    errors.push(`${filePath}: rows[${i}].deviations must be a non-empty array`)
  }
}

export function validateVersionPinRow(
  row: Record<string, unknown>,
  i: number,
  filePath: string,
  errors: string[],
): void {
  if (!isNonEmptyString(row['upstream'])) {
    errors.push(`${filePath}: rows[${i}].upstream must be non-empty`)
  }
  if (
    row['upgrade_policy'] !== 'track-latest' &&
    row['upgrade_policy'] !== 'major-gate' &&
    row['upgrade_policy'] !== 'locked'
  ) {
    errors.push(
      `${filePath}: rows[${i}].upgrade_policy must be track-latest | major-gate | locked`,
    )
  }
}

export function validateFeatureParityRow(
  row: Record<string, unknown>,
  i: number,
  filePath: string,
  errors: string[],
): void {
  if (
    !isNonEmptyString(row['upstream']) ||
    !isNonEmptyString(row['local_area'])
  ) {
    errors.push(
      `${filePath}: rows[${i}] feature-parity requires upstream and local_area`,
    )
  }
  if (typeof row['criticality'] !== 'number') {
    errors.push(
      `${filePath}: rows[${i}] feature-parity requires integer criticality`,
    )
  }
}

export function validateSpecConformanceRow(
  row: Record<string, unknown>,
  i: number,
  filePath: string,
  errors: string[],
): void {
  for (const req of ['upstream', 'local_impl', 'spec_version']) {
    if (!isNonEmptyString(row[req])) {
      errors.push(`${filePath}: rows[${i}].${req} must be non-empty`)
    }
  }
}

export function validateManifestRow(
  row: unknown,
  i: number,
  filePath: string,
  errors: string[],
): void {
  if (!isRecord(row)) {
    errors.push(`${filePath}: rows[${i}] must be an object`)
    return
  }
  const kind = row['kind']
  const id = row['id']
  if (!isNonEmptyString(id) || !ROW_ID_RE.test(id)) {
    errors.push(
      `${filePath}: rows[${i}].id "${String(id)}" must match ${ROW_ID_RE}`,
    )
  }
  if (row['criticality'] !== undefined) {
    const c = row['criticality']
    if (typeof c !== 'number' || !Number.isInteger(c) || c < 1 || c > 10) {
      errors.push(
        `${filePath}: rows[${i}].criticality must be an integer 1..10`,
      )
    }
  }
  if (kind === 'lang-parity') {
    validateLangParityRow(row, i, filePath, errors)
  } else if (kind === 'file-fork') {
    validateFileForkRow(row, i, filePath, errors)
  } else if (kind === 'version-pin') {
    validateVersionPinRow(row, i, filePath, errors)
  } else if (kind === 'feature-parity') {
    validateFeatureParityRow(row, i, filePath, errors)
  } else if (kind === 'spec-conformance') {
    validateSpecConformanceRow(row, i, filePath, errors)
  } else {
    errors.push(`${filePath}: rows[${i}].kind "${String(kind)}" is unknown`)
  }
}

export function validateManifestObject(
  raw: unknown,
  filePath: string,
): { ok: true; value: LockstepManifest } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [`${filePath}: manifest must be a JSON object`],
    }
  }
  if (!Array.isArray(raw['rows'])) {
    errors.push(`${filePath}: missing required array "rows"`)
  }
  validateUpstreamsSection(raw['upstreams'], filePath, errors)
  validateSitesSection(raw['sites'], filePath, errors)
  if (Array.isArray(raw['rows'])) {
    for (let i = 0; i < raw['rows'].length; i += 1) {
      validateManifestRow(raw['rows'][i], i, filePath, errors)
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return { ok: true, value: raw as unknown as LockstepManifest }
}

export function readManifest(manifestPath: string): LockstepManifest {
  if (!existsSync(manifestPath)) {
    throw new Error(`lockstep: manifest not found at ${manifestPath}`)
  }
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
  const validated = validateManifestObject(raw, manifestPath)
  if (!validated.ok) {
    throw new Error(
      `lockstep: schema validation failed for ${manifestPath}:\n${validated.errors.join('\n')}`,
    )
  }
  return validated.value
}

export function loadManifestTree(rootManifestPath: string): {
  areas: Array<{ area: string; manifest: LockstepManifest }>
  merged: LockstepManifest
} {
  const rootManifest = readManifest(rootManifestPath)
  const rootArea = rootManifest.area ?? 'root'
  const areas: Array<{ area: string; manifest: LockstepManifest }> = [
    { area: rootArea, manifest: rootManifest },
  ]

  const includes = rootManifest.includes ?? []
  const baseDir = path.dirname(rootManifestPath)
  for (const rel of includes) {
    const subPath = path.resolve(baseDir, rel)
    const sub = readManifest(subPath)
    const area =
      sub.area ?? path.basename(rel, '.json').replace(/^lockstep-/u, '')
    areas.push({ area, manifest: sub })
  }

  const mergedUpstreams = Object.setPrototypeOf({}, null) as Record<
    string,
    Upstream
  >
  const mergedSites = Object.setPrototypeOf({}, null) as Record<string, Site>
  const mergedRows: Row[] = []

  for (const { manifest } of [...areas.slice(1), ...areas.slice(0, 1)]) {
    for (const [k, v] of Object.entries(manifest.upstreams ?? {})) {
      mergedUpstreams[k] = v
    }
    for (const [k, v] of Object.entries(manifest.sites ?? {})) {
      mergedSites[k] = v
    }
  }
  for (const { manifest } of areas) {
    mergedRows.push(...manifest.rows)
  }

  return {
    areas,
    merged: {
      upstreams: mergedUpstreams,
      sites: mergedSites,
      rows: mergedRows,
    },
  }
}
