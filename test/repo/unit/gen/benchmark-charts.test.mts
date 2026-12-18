import path from 'node:path'
import { beforeEach, expect, test, vi } from 'vitest'
import type * as RunNode from '../../../../scripts/lib/run-node.mts'
vi.mock('../../../../scripts/lib/run-node.mts', async importOriginal => ({
  ...(await importOriginal<typeof RunNode>()),
  isMainModule: () => true,
}))

const mocks = vi.hoisted(() => ({ write: vi.fn(), refresh: vi.fn() }))
vi.mock('../../../../scripts/bench/chart-report.mts', () => ({
  writeBenchmarkCharts: mocks.write,
}))
vi.mock('../../../../scripts/gen/chart-references.mts', () => ({
  refreshChartReferences: mocks.refresh,
}))
beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
})

test('regenerates all three benchmark groups from recorded measurements', async () => {
  await import('../../../../scripts/gen/benchmark-charts.mts')
  expect(mocks.write).toHaveBeenCalledTimes(3)
  const groups = mocks.write.mock.calls.map(([directory, metadata, rows]) => {
    expect(metadata.runtime).toMatch(/^(?:Chromium|Rust )/)
    expect(rows.length).toBeGreaterThan(0)
    return path.basename(directory)
  })
  expect(groups).toEqual(['bench', 'documentation', 'atomic'])
  expect(mocks.refresh).toHaveBeenCalledOnce()
})
