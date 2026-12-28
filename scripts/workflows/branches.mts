import { existsSync } from 'node:fs'
import path from 'node:path'

export function checkCoverageBranchAgnostic(
  source: string,
  jobs: Record<string, { if?: unknown }> | undefined,
): void {
  if (source !== '.github/workflows/ci-coverage.yml') {
    return
  }
  for (const [jobId, job] of Object.entries(jobs ?? {})) {
    const cond = typeof job?.if === 'string' ? job.if : ''
    if (
      cond.includes('refs/heads/prerelease/3-ts') ||
      cond.includes('refs/heads/prerelease/3-rs')
    ) {
      throw new Error(
        `${source} (job "${jobId}"): shared coverage workflow must be branch-agnostic (do not hardcode a single prerelease branch in \`if:\`).`,
      )
    }
  }
}

export function checkBranchPinConsistency(
  source: string,
  data: unknown,
  root: string,
) {
  if (!source.startsWith('.github/workflows/')) {
    return
  }
  const expectedBranch = existsSync(path.join(root, 'rust/Cargo.toml'))
    ? 'prerelease/3-rs'
    : existsSync(path.join(root, 'blood'))
      ? 'prerelease/3-blood'
      : existsSync(path.join(root, 'rattle'))
        ? 'prerelease/3-rt'
        : 'prerelease/3-ts'
  const allPrereleaseBranches = [
    'prerelease/3-ts',
    'prerelease/3-rs',
    'prerelease/3-blood',
    'prerelease/3-rt',
  ]
  const workflow = data as {
    on?: {
      push?: { branches?: string[] }
      pull_request?: { branches?: string[] }
    }
    jobs?: Record<string, { if?: unknown }>
  }
  const pushBranches = workflow.on?.push?.branches ?? []
  const prBranches = workflow.on?.pull_request?.branches ?? []
  for (const branch of allPrereleaseBranches) {
    if (
      branch !== expectedBranch &&
      (pushBranches.includes(branch) || prBranches.includes(branch))
    ) {
      throw new Error(
        `${source}: branch trigger pins "${branch}" on a ${expectedBranch} checkout.`,
      )
    }
  }
  checkCoverageBranchAgnostic(source, workflow.jobs)
}
