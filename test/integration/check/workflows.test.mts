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
  isInlineCheckoutStep,
} from '../../../scripts/workflows/verify.mts'
import { REPO_ROOT } from '../../../scripts/lib/paths.mts'

const INLINE_CHECKOUT_STEP = {
  name: 'Checkout repository',
  shell: 'bash',
  run: 'git init -q . && git fetch -q origin HEAD && git checkout -q --force --detach FETCH_HEAD',
}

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
      'actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd',
      './.github/actions/../../../escape',
      './.github/actions/missing',
    ]) {
      writeFileSync(
        file,
        stringify({
          permissions: { contents: 'read' },
          jobs: {
            test: {
              steps: [INLINE_CHECKOUT_STEP, { uses: reference }],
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

test('local composite actions cannot execute before inline checkout', () => {
  expect(() =>
    checkCheckoutBeforeLocalActions('.github/workflows/broken.yml', {
      jobs: {
        runtime: {
          steps: [{ uses: './.github/actions/cache-tools' }],
        },
      },
    }),
  ).toThrow('runs before')

  expect(() =>
    checkCheckoutBeforeLocalActions('.github/workflows/persist.yml', {
      jobs: {
        runtime: {
          steps: [
            {
              run: 'git init . && git config http.extraheader x && git fetch origin HEAD && git checkout FETCH_HEAD',
            },
          ],
        },
      },
    }),
  ).toThrow('persist git credentials')

  expect(() =>
    checkCheckoutBeforeLocalActions('.github/workflows/valid.yml', {
      jobs: {
        runtime: {
          steps: [
            INLINE_CHECKOUT_STEP,
            { uses: './.github/actions/cache-tools' },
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
  steps?: Array<{ uses?: string; run?: string; env?: Record<string, string> }>
}) {
  if (!Array.isArray(job.steps)) {
    return
  }
  const firstCheckout = job.steps.findIndex(step => isInlineCheckoutStep(step))
  expect(firstCheckout).toBeGreaterThan(-1)
  const firstLocal = job.steps.findIndex(step =>
    step.uses?.startsWith('./.github/actions/'),
  )
  if (firstLocal !== -1) {
    expect(firstCheckout).toBeLessThan(firstLocal)
  }
}

function expectedBranchName(): string {
  if (existsSync(path.join(REPO_ROOT, 'rust/Cargo.toml'))) {
    return 'prerelease/3-rs'
  }
  if (existsSync(path.join(REPO_ROOT, 'rattle/MODULE.bazel'))) {
    return 'prerelease/3-rt'
  }
  if (existsSync(path.join(REPO_ROOT, 'scripts/blood/env.mts'))) {
    return 'prerelease/3-blood'
  }
  return 'prerelease/3-ts'
}

test('workflow checkouts use inline zero-credential git fetch before any local action', () => {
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
            run?: string
            env?: Record<string, string>
          }>
        }
      >
    }
    if (event === 'push' && name === 'ci.yml') {
      expect(workflow.on.push?.branches).toEqual([expectedBranchName()])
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
    jobs: {
      runtime?: { steps: Array<{ env?: Record<string, string> }> }
    }
  }
  if (ci.jobs.runtime) {
    expect(ci.jobs.runtime.steps[0]?.env?.['FETCH_DEPTH']).toBe('0')
  }
  const publish = parse(
    readFileSync(
      path.join(REPO_ROOT, '.github/workflows/publish-npm.yml'),
      'utf8',
    ),
  ) as {
    jobs: { stage: { steps: Array<{ env?: Record<string, string> }> } }
  }
  expect(publish.jobs.stage.steps[0]?.env?.['FETCH_TAGS']).toBe('true')
})
