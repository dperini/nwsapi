import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { checkInlineWorkflows } from '../../../scripts/workflows/verify.mts'

interface WorkflowStep {
  if?: string
  env?: Record<string, string>
  uses?: string
  with?: {
    name?: string
    'if-no-files-found'?: string
  }
  parallel?: Array<{ run: string }>
  run?: string
}

interface WorkflowJob {
  needs?: string | string[]
  if?: string
  uses?: string
  permissions?: Record<string, string>
  strategy?: {
    'fail-fast'?: boolean
    matrix?: { shard?: string }
  }
  environment?: string
  steps: WorkflowStep[]
}

interface WorkflowConfig {
  permissions?: Record<string, string>
  concurrency?: { 'cancel-in-progress'?: boolean }
  on: {
    pull_request?: unknown
    pull_request_target?: unknown
    workflow_call?: unknown
    push?: unknown
  }
  jobs: {
    checks: WorkflowJob
    onboarding: WorkflowJob
    rattle: WorkflowJob
    node: WorkflowJob
    unit?: WorkflowJob
    runtime?: WorkflowJob
    browser?: WorkflowJob
    perf?: WorkflowJob
    stage: WorkflowJob
  }
}

function workflow(): WorkflowConfig {
  return parse(
    readFileSync(
      new URL('../../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    ),
  ) as WorkflowConfig
}

test('the required Rattle gate runs checks, onboarding, and rattle lanes without TypeScript unit shards', () => {
  const { jobs } = workflow()
  expect(jobs.node.needs).toEqual(['checks', 'onboarding', 'rattle'])
  expect(jobs.node.if).toBe(
    "always() && (github.event_name == 'push' || github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch')",
  )
  const gate = jobs.node.steps.at(-1)!
  expect(gate.if).toBe('always()')
  expect(gate.env).toEqual({
    CHECKS_RESULT: '${{ needs.checks.result }}',
    ENGINE_RESULT: '${{ needs.rattle.result }}',
    ENGINE_NEEDED: 'true',
  })
  expect(jobs.checks.if).toContain("github.event_name == 'workflow_dispatch'")
  expect(jobs.rattle.needs).toEqual(['checks', 'onboarding'])
  expect(jobs.node.if).toContain("github.event_name == 'workflow_dispatch'")
  expect(jobs.unit).toBeUndefined()
  expect(jobs.runtime).toBeUndefined()
  expect(jobs.browser).toBeUndefined()
  expect(jobs.perf).toBeUndefined()
})

test('workflow permissions remain least-privilege and inline workflow checks pass', () => {
  const config = workflow()
  expect(config.permissions).toEqual({ contents: 'read' })
  expect(config.jobs.node.permissions).toEqual({
    contents: 'read',
    actions: 'read',
  })
  expect(config.on.pull_request).toBeDefined()
  expect(config.on.pull_request_target).toBeUndefined()
  expect(() => checkInlineWorkflows()).not.toThrow()
})

test('perf-tak workflow remains callable without direct push triggers', () => {
  const perf = parse(
    readFileSync(
      new URL('../../../.github/workflows/perf-tak.yml', import.meta.url),
      'utf8',
    ),
  ) as WorkflowConfig

  expect(perf.on.workflow_call).toBeDefined()
  expect(perf.on.push).toBeUndefined()
})

test('publishing keeps qualification before staging with independent audits in parallel', () => {
  const config = parse(
    readFileSync(
      new URL('../../../.github/workflows/publish-npm.yml', import.meta.url),
      'utf8',
    ),
  ) as WorkflowConfig
  const steps = config.jobs.stage.steps
  const audits = steps.findIndex(step => step.parallel)
  expect(steps[audits]!.parallel!.map(step => step.run)).toEqual([
    'pnpm run check',
    'pnpm run security',
  ])
  const qualification = steps.findIndex(step =>
    step.run?.includes('pnpm run release:qualify'),
  )
  const stage = steps.findIndex(step => step.run === 'pnpm run release:stage')
  expect(audits).toBeGreaterThan(-1)
  expect(qualification).toBeGreaterThan(audits)
  expect(stage).toBeGreaterThan(qualification)
  expect(config.jobs.stage.environment).toBe('publish-npm')
  expect(config.concurrency?.['cancel-in-progress']).toBe(false)
})
