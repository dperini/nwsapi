export type Severity = 'ok' | 'drift' | 'error'

export interface Upstream {
  submodule: string
  repo: string
}

export interface Site {
  path: string
  language?: string | undefined
}

export interface PortStatus {
  status: 'implemented' | 'opt-out'
  reason?: string | undefined
  path?: string | undefined
  note?: string | undefined
}

export interface LangAssertion {
  kind: string
  path?: string | undefined
  pattern?: string | undefined
  [key: string]: unknown
}

export interface FileForkRow {
  kind: 'file-fork'
  id: string
  upstream: string
  local: string
  upstream_path: string
  forked_at_sha: string
  deviations: string[]
  mirror?: boolean | undefined
  criticality?: number | undefined
  conformance_test?: string | undefined
  notes?: string | undefined
}

export interface VersionPinRow {
  kind: 'version-pin'
  id: string
  upstream: string
  upgrade_policy: 'track-latest' | 'major-gate' | 'locked'
  materialization?: 'full' | 'sparse' | undefined
  sparse_cone?: string[] | undefined
  pinned_sha?: string | undefined
  pinned_tag?: string | undefined
  criticality?: number | undefined
  conformance_test?: string | undefined
  notes?: string | undefined
}

export interface FeatureParityRow {
  kind: 'feature-parity'
  id: string
  upstream: string
  criticality: number
  local_area: string
  test_area?: string | undefined
  code_patterns?: string[] | undefined
  test_patterns?: string[] | undefined
  fixture_check?:
    | {
        fixture_path: string
        snapshot_path?: string | undefined
        diff_tolerance?: 'exact' | 'line-by-line' | 'semantic' | undefined
      }
    | undefined
  conformance_test?: string | undefined
  notes?: string | undefined
}

export interface SpecConformanceRow {
  kind: 'spec-conformance'
  id: string
  upstream: string
  local_impl: string
  spec_version: string
  spec_path?: string | undefined
  criticality?: number | undefined
  conformance_test?: string | undefined
  notes?: string | undefined
}

export interface LangParityRow {
  kind: 'lang-parity'
  id: string
  name: string
  description: string
  category: string
  ports: Record<string, PortStatus>
  assertions?: LangAssertion[] | undefined
  matrix_files?: string[] | undefined
  criticality?: number | undefined
  conformance_test?: string | undefined
  notes?: string | undefined
}

export type Row =
  | FileForkRow
  | VersionPinRow
  | FeatureParityRow
  | SpecConformanceRow
  | LangParityRow

export interface LockstepManifest {
  $schema?: string | undefined
  description?: string | undefined
  area?: string | undefined
  includes?: string[] | undefined
  upstreams?: Record<string, Upstream> | undefined
  sites?: Record<string, Site> | undefined
  rows: Row[]
}

export interface ReportBase {
  area: string
  id: string
  severity: Severity
  messages: string[]
}

export interface DriftCommit {
  sha: string
  summary: string
}

export interface FileForkReport extends ReportBase {
  kind: 'file-fork'
  local: string
  upstream: string
  upstream_path: string
  forked_at_sha: string
  drift: DriftCommit[]
}

export interface VersionPinReport extends ReportBase {
  kind: 'version-pin'
  upstream: string
  pinned_sha: string | undefined
  pinned_tag: string | undefined
  upgrade_policy: string
}

export interface FeatureParityReport extends ReportBase {
  kind: 'feature-parity'
  upstream: string
  local_area: string
  criticality: number
  code_score: number
  test_score: number
  fixture_score: number
  total_score: number
}

export interface SpecConformanceReport extends ReportBase {
  kind: 'spec-conformance'
  upstream: string
  local_impl: string
  spec_version: string
  spec_path: string | undefined
}

export interface LangParityReport extends ReportBase {
  kind: 'lang-parity'
  category: string
  ports: Record<string, PortStatus>
}

export type Report =
  | FileForkReport
  | VersionPinReport
  | FeatureParityReport
  | SpecConformanceReport
  | LangParityReport

export interface AreaSummary {
  area: string
  total: number
  ok: number
  drift: number
  error: number
}

export interface MirrorPair {
  source: string
  target: string
}
