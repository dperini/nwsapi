import type * as Shared from '../../../../../scripts/bench/footprint/shared.mts'
import { beforeEach, expect, test, vi } from 'vitest'
import type * as RunNode from '../../../../../scripts/lib/run-node.mts'
vi.mock('../../../../../scripts/lib/run-node.mts', async importOriginal => ({
  ...(await importOriginal<typeof RunNode>()),
  isMainModule: () => true,
}))
const state = vi.hoisted(() => ({
  exists: false,
  errors: false,
  write: vi.fn(),
  mkdir: vi.fn(),
  close: vi.fn(),
  pageClose: vi.fn(),
  timing: vi.fn(),
  resolve: vi.fn(),
  read: vi.fn(),
}))
vi.mock('node:fs', () => ({
  existsSync: () => state.exists,
  mkdirSync: state.mkdir,
  readFileSync: state.read,
  writeFileSync: state.write,
}))
vi.mock('node:module', () => ({
  createRequire: () =>
    Object.assign(() => ({ version: 'fixture' }), { resolve: state.resolve }),
}))
vi.mock('@playwright/test', () => ({
  chromium: {
    launch: async () => ({ version: () => 'fixture', close: state.close }),
  },
}))
vi.mock('../../../../../scripts/browser.mts', () => ({
  browserLaunchOptions: () => ({}),
}))
vi.mock('../../../../../scripts/bench/documents.mts', () => ({
  DOCUMENTS: {
    components: { html: () => '<main/>' },
    documentation: { html: () => '<article/>' },
    atomic: { html: () => '<aside/>' },
    mixed: { html: () => '<main id="query-root"><button/></main>' },
  },
}))
vi.mock('../../../../../scripts/bench/native/host.mts', () => ({
  nativeSources: async () => ({ competitorBundleSha256: 'bundle' }),
  nativePage: async () => ({ close: state.pageClose }),
}))
vi.mock('../../../../../scripts/bench/native/timing.mts', () => ({
  nativeTiming: state.timing,
}))
vi.mock('../../../../../scripts/bench/planner/has/power.mts', () => ({
  checkedPower: () => ({ source: 'fixture' }),
}))
vi.mock('../../../../../scripts/bench/footprint/shared.mts', async () => ({
  ...(await vi.importActual<typeof Shared>(
    '../../../../../scripts/bench/footprint/shared.mts',
  )),
  provenance: () => ({
    candidateVersion: '3',
    jsdom: 'fixture',
    lockfileSha256: 'lock',
  }),
}))
beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  state.exists = false
  state.errors = false
  state.resolve.mockReturnValue('/competitor.mjs')
  state.read.mockReturnValue(Buffer.from('fixture'))
  state.timing.mockImplementation(async () => ({
    rows: [{ errors: state.errors ? ['incorrect'] : [], selector: '.fixture' }],
    consumed: 5,
  }))
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
async function invoke(args: string[]) {
  const argv = process.argv
  process.argv = [argv[0]!, '/survey/run.mts', ...args]
  try {
    await import('../../../../../scripts/bench/survey/run.mts')
  } finally {
    process.argv = argv
  }
}
test.each([false, true])(
  'survey preserves fixture and dependency provenance expanded=%s',
  async expanded => {
    await invoke(
      expanded
        ? [
            '--expanded',
            '--dependencies',
            '/deps',
            '--rounds',
            '3',
            '--output',
            '/survey.json',
          ]
        : [],
    )
    const report = JSON.parse(state.write.mock.calls[0]![1] as string)
    expect(report.rows).toHaveLength(expanded ? 4 : 3)
    expect(report.metadata.expanded).toBe(expanded)
    expect(report.metadata.rounds).toBe(expanded ? 3 : 9)
    expect(report.metadata.fixtures).toHaveLength(expanded ? 4 : 3)
    expect(report.metadata.dependencyLockSha256).toBe(
      expanded ? report.metadata.competitorEntrySha256 : 'lock',
    )
    expect(state.pageClose).toHaveBeenCalledTimes(expanded ? 4 : 3)
    expect(state.close).toHaveBeenCalledOnce()
    const selectors = state.timing.mock.calls.flatMap(call => {
      const settings = call[1] as {
        selectors: Array<{ category: string; root?: string }>
      }
      return settings.selectors
    })
    expect(selectors.length).toBeGreaterThan(0)
    expect(selectors.some(entry => entry.category === 'form coverage')).toBe(
      expanded,
    )
    expect(selectors.some(entry => entry.root === '#query-root')).toBe(expanded)
  },
)
test('failed selector comparisons are recorded before reporting failure', async () => {
  state.errors = true
  await expect(invoke([])).rejects.toThrow()
  expect(state.write).toHaveBeenCalledOnce()
  expect(state.close).toHaveBeenCalledOnce()
})
test('timing failure closes active page and browser', async () => {
  state.timing.mockRejectedValue(new Error('timing failed'))
  await expect(invoke([])).rejects.toThrow()
  expect(state.pageClose).toHaveBeenCalledOnce()
  expect(state.close).toHaveBeenCalledOnce()
})
test('existing output is protected before browser launch', async () => {
  state.exists = true
  await expect(invoke([])).rejects.toThrow()
  expect(state.close).not.toHaveBeenCalled()
  expect(state.write).not.toHaveBeenCalled()
})
test('help avoids measurements', async () => {
  await invoke(['--help'])
  expect(state.timing).not.toHaveBeenCalled()
})
