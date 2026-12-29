import { isMainModule } from '../lib/paths.mts'

export async function cancelCurrentRun(
  env = process.env,
  request: typeof fetch = fetch,
): Promise<boolean> {
  const token = env['GITHUB_TOKEN']?.trim()
  const repository = env['GITHUB_REPOSITORY']?.trim()
  const runId = env['GITHUB_RUN_ID']?.trim()
  if (!token || !repository || !runId || !/^\d+$/.test(runId)) {
    return false
  }
  try {
    const res = await request(
      `https://api.github.com/repos/${repository}/actions/runs/${runId}/cancel`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    )
    await res.body?.cancel()
    return res.ok
  } catch {
    return false
  }
}

if (isMainModule(import.meta.url)) {
  await cancelCurrentRun()
}
