import { expect, test } from 'vitest'
import { cancelWorkflowRun, main } from '../../../scripts/ci/cancel/run.mts'

test('skips cancellation when GitHub environment variables are missing', async () => {
  const result = await cancelWorkflowRun({
    repo: '',
    runId: '',
    token: '',
  })
  expect(result.status).toBe('passed')
  expect(result.data).toMatchObject({
    skipped: true,
    reason: 'missing_github_env',
  })
})

test('supports dry-run without calling fetch', async () => {
  let called = false
  const result = await cancelWorkflowRun({
    repo: 'dperini/nwsapi',
    runId: '12345',
    token: 'tok',
    dryRun: true,
    fetchImpl: (async () => {
      called = true
      return new Response(null, { status: 202 })
    }) as typeof fetch,
  })
  expect(called).toBe(false)
  expect(result.status).toBe('passed')
  expect(result.data).toMatchObject({
    dryRun: true,
    url: 'https://api.github.com/repos/dperini/nwsapi/actions/runs/12345/cancel',
  })
})

test('posts to the GitHub Actions cancel endpoint and handles 202 and 403/409 gracefully', async () => {
  const okResult = await cancelWorkflowRun({
    repo: 'dperini/nwsapi',
    runId: '12345',
    token: 'tok',
    fetchImpl: (async () =>
      new Response(null, { status: 202 })) as typeof fetch,
  })
  expect(okResult.status).toBe('passed')
  expect(okResult.data).toMatchObject({ cancelled: true, httpStatus: 202 })

  const forbiddenResult = await cancelWorkflowRun({
    repo: 'dperini/nwsapi',
    runId: '12345',
    token: 'tok',
    fetchImpl: (async () =>
      new Response(null, { status: 403 })) as typeof fetch,
  })
  expect(forbiddenResult.status).toBe('passed')
  expect(forbiddenResult.data).toMatchObject({
    cancelled: false,
    httpStatus: 403,
  })
})

test('CLI supports --help and --describe', async () => {
  const lines: string[] = []
  expect(await main(['--help'], line => lines.push(line))).toBe(0)
  expect(lines[0]).toContain('Usage: node scripts/ci/cancel/run.mts')

  lines.length = 0
  expect(await main(['--describe', '--json'], line => lines.push(line))).toBe(0)
  expect(JSON.parse(lines[0]!)).toMatchObject({ name: 'ci:cancel' })
})
