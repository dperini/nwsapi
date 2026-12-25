export interface ReportIdentity {
  candidateVersion: string
  candidateSha256?: string
  candidateCommit?: string
  competitorVersion: string
  lockfileSha256?: string
  runtime?: string
  cpu?: string
  platform?: string
  competitorBundleSha256?: string
}

export function assertRequiredIdentityKeys(
  reference: ReportIdentity,
  report: ReportIdentity,
  isRustReport: boolean,
) {
  const requiredKeys = isRustReport
    ? (['candidateVersion', 'competitorVersion'] as const)
    : ([
        'candidateVersion',
        'candidateSha256',
        'competitorVersion',
        'lockfileSha256',
      ] as const)
  for (const key of requiredKeys) {
    if (!reference[key] || report[key] !== reference[key]) {
      throw new Error(
        `Benchmark ${key} differs or is missing. Regenerate measurements against the same builds before publishing the summary.`,
      )
    }
  }
  if (isRustReport && (!reference.candidateCommit || !report.candidateCommit)) {
    throw new Error(
      'Benchmark candidateCommit is missing. Regenerate measurements before publishing the summary.',
    )
  }
}

export function assertMatchingEnvironment(
  reference: ReportIdentity,
  report: ReportIdentity,
) {
  for (const key of ['runtime', 'cpu', 'platform'] as const) {
    if (reference[key] && report[key] && reference[key] !== report[key]) {
      throw new Error(
        `Benchmark ${key} differs. Refresh measurements on the same browser and machine.`,
      )
    }
  }
  if (
    reference.competitorBundleSha256 &&
    report.competitorBundleSha256 &&
    reference.competitorBundleSha256 !== report.competitorBundleSha256
  ) {
    throw new Error(
      'Benchmark competitor bundles differ. Regenerate measurements before publishing the summary.',
    )
  }
}

export function assertReportIdentity(
  reference: ReportIdentity,
  reports: ReportIdentity[],
) {
  const isRustReport = Boolean(reference.runtime?.startsWith('Rust'))
  for (const report of reports) {
    assertRequiredIdentityKeys(reference, report, isRustReport)
    assertMatchingEnvironment(reference, report)
  }
}
