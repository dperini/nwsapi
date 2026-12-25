import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse, stringify } from 'yaml'
import { expect, test } from 'vitest'
import {
  actionReferences,
  checkCheckoutBeforeLocalActions,
  checkInlineWorkflows,
} from '../../../../scripts/check/workflows.mts'
import { REPO_ROOT } from '../../../../scripts/lib/paths.mts'

const PINNED_CHECKOUT =
  'actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd'

test('all workflow and nested composite action references remain local', () => {
  expect(() => checkInlineWorkflows()).not.toThrow()
  expect(
    actionReferences({
      jobs: {
        test: { steps: [{ uses: 'remote/action@sha' }, { run: 'true' }] },
      },
    }),
  ).toEqual(['remote/action@sha'])
  const directory = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-workflows-'))
  try {
    const workflows = path.join(directory, '.github/workflows')
    mkdirSync(workflows, { recursive: true })
    const file = path.join(workflows, 'test.yml')
    for (const reference of [
      'remote/action@sha',
      './.github/actions/../../../escape',
      './.github/actions/missing',
    ]) {
      writeFileSync(
        file,
        stringify({
          jobs: {
            test: {
              steps: [
                {
                  uses: PINNED_CHECKOUT,
                  with: { 'persist-credentials': false },
                },
                { uses: reference },
              ],
            },
          },
        }),
      )
      expect(() => checkInlineWorkflows(directory)).toThrow()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('local composite actions cannot execute before actions/checkout', () => {
  expect(() =>
    checkCheckoutBeforeLocalActions('.github/workflows/broken.yml', {
      jobs: {
        runtime: {
          steps: [{ uses: './.github/actions/repo/cache-tools' }],
        },
      },
    }),
  ).toThrow('runs before')

  expect(() =>
    checkCheckoutBeforeLocalActions('.github/workflows/missing-persist.yml', {
      jobs: {
        runtime: {
          steps: [{ uses: PINNED_CHECKOUT }],
        },
      },
    }),
  ).toThrow('persist-credentials: false')

  expect(() =>
    checkCheckoutBeforeLocalActions('.github/workflows/valid.yml', {
      jobs: {
        runtime: {
          steps: [
            { uses: PINNED_CHECKOUT, with: { 'persist-credentials': false } },
            { uses: './.github/actions/repo/cache-tools' },
          ],
        },
      },
    }),
  ).not.toThrow()
})

test('local reusable workflow calls must stay in the workflow directory', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-reusable-'))
  try {
    const workflows = path.join(directory, '.github/workflows')
    mkdirSync(workflows, { recursive: true })
    writeFileSync(
      path.join(workflows, 'caller.yml'),
      stringify({
        permissions: {},
        jobs: { measure: { uses: './.github/workflows/reusable.yml' } },
      }),
    )
    const reusable = path.join(workflows, 'reusable.yml')
    writeFileSync(
      reusable,
      stringify({ permissions: {}, on: { workflow_call: {} }, jobs: {} }),
    )

    expect(() => checkInlineWorkflows(directory)).not.toThrow()

    writeFileSync(
      reusable,
      stringify({ permissions: {}, on: { push: {} }, jobs: {} }),
    )
    expect(() => checkInlineWorkflows(directory)).toThrow('not reusable')

    writeFileSync(reusable, stringify({ on: { workflow_call: {} }, jobs: {} }))
    expect(() => checkInlineWorkflows(directory)).toThrow('permissions')

    writeFileSync(
      reusable,
      stringify({
        permissions: 'write-all',
        on: { workflow_call: {} },
        jobs: {},
      }),
    )
    expect(() => checkInlineWorkflows(directory)).toThrow('write-all')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

function assertJobCheckoutBeforeLocalActions(job: {
  steps?: Array<{ uses?: string; with?: Record<string, unknown> }>
}) {
  if (!Array.isArray(job.steps)) {
    return
  }
  const firstCheckout = job.steps.findIndex(
    step => step.uses === PINNED_CHECKOUT,
  )
  expect(firstCheckout).toBeGreaterThan(-1)
  expect(job.steps[firstCheckout]?.with?.['persist-credentials']).toBe(false)
  const firstLocal = job.steps.findIndex(step =>
    step.uses?.startsWith('./.github/actions/'),
  )
  if (firstLocal !== -1) {
    expect(firstCheckout).toBeLessThan(firstLocal)
  }
}

test('workflow checkouts use pinned actions/checkout with persist-credentials false before any local action', () => {
  for (const [name, event] of [
    ['ci.yml', 'push'],
    ['ci-coverage.yml', 'workflow_dispatch'],
    ['perf-tak.yml', 'workflow_call'],
    ['publish-npm.yml', 'push'],
  ] as const) {
    const workflow = parse(
      readFileSync(path.join(REPO_ROOT, '.github/workflows', name), 'utf8'),
    ) as {
      on: {
        push?: { branches?: string[] }
        workflow_dispatch?: unknown
        workflow_call?: unknown
      }
      jobs: Record<
        string,
        {
          steps?: Array<{
            uses?: string
            with?: Record<string, unknown>
          }>
        }
      >
    }
    if (event === 'push' && name === 'ci.yml') {
      const expectedBranch = existsSync(path.join(REPO_ROOT, 'rust/Cargo.toml'))
        ? 'prerelease/3-rs'
        : 'prerelease/3-ts'
      expect(workflow.on.push?.branches).toEqual([expectedBranch])
    } else if (event === 'workflow_dispatch') {
      expect(workflow.on.workflow_dispatch).toBeDefined()
    } else if (event === 'workflow_call') {
      expect(workflow.on.workflow_call).toBeDefined()
    }
    for (const job of Object.values(workflow.jobs)) {
      assertJobCheckoutBeforeLocalActions(job)
    }
  }
  const ci = parse(
    readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'),
  ) as {
    jobs: { runtime: { steps: Array<{ with?: Record<string, unknown> }> } }
  }
  expect(ci.jobs.runtime.steps[0]?.with?.['fetch-depth']).toBe(0)
  const publish = parse(
    readFileSync(
      path.join(REPO_ROOT, '.github/workflows/publish-npm.yml'),
      'utf8',
    ),
  ) as {
    jobs: { stage: { steps: Array<{ with?: Record<string, unknown> }> } }
  }
  expect(publish.jobs.stage.steps[0]?.with?.['fetch-tags']).toBe(true)
})
