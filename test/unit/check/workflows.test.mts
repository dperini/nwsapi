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
    plan: WorkflowJob
    checks: WorkflowJob
    node: WorkflowJob
    unit: WorkflowJob
    runtime: WorkflowJob
    browser: WorkflowJob
    perf: WorkflowJob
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

test('the required Node gate includes plan, checks, runtime, browser, and every unit shard', () => {
  const { jobs } = workflow()
  expect(jobs.node.needs).toEqual([
    'plan',
    'checks',
    'runtime',
    'browser',
    'unit',
  ])
  expect(jobs.node.if).toBe(
    "always() && (github.event_name == 'push' || github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch')",
  )
  const gate = jobs.node.steps.at(-1)!
  expect(gate.if).toBe('always()')
  expect(gate.env).toEqual({
    CHECKS_RESULT: '${{ needs.checks.result }}',
    RUNTIME_RESULT: '${{ needs.runtime.result }}',
    RUNTIME_NEEDED:
      "${{ needs.plan.outputs.node == 'true' || needs.plan.outputs.fuzz == 'true' || needs.plan.outputs.package == 'true' }}",
    BROWSER_RESULT: '${{ needs.browser.result }}',
    BROWSER_NEEDED:
      "${{ needs.plan.outputs.browser == 'true' || needs.plan.outputs.upstream == 'true' }}",
    UNIT_RESULT: '${{ needs.unit.result }}',
    FULL_NODE: '${{ needs.plan.outputs.fullNode }}',
  })
  expect(jobs.checks.needs).toBe('plan')
  expect(jobs.runtime.needs).toBe('plan')
  expect(jobs.browser.needs).toBe('plan')
  expect(jobs.unit.needs).toBe('plan')
  expect(jobs.unit.if).toBe(
    "${{ !cancelled() && needs.plan.outputs.fullNode == 'true' }}",
  )
  expect(jobs.unit.strategy?.['fail-fast']).toBe(true)
  expect(jobs.unit.strategy?.matrix?.shard).toBe(
    '${{ fromJSON(needs.plan.outputs.unitShards) }}',
  )
  expect(jobs.plan.if).toContain("github.event_name == 'workflow_dispatch'")
  expect(jobs.node.if).toContain("github.event_name == 'workflow_dispatch'")
})

test('same-run shard artifacts keep fork permissions read-only', () => {
  const config = workflow()
  expect(config.permissions).toEqual({ contents: 'read' })
  expect(config.jobs.node.permissions).toEqual({
    contents: 'read',
    actions: 'read',
  })
  expect(config.on.pull_request).toBeDefined()
  expect(config.on.pull_request_target).toBeUndefined()
  const upload = config.jobs.unit.steps.find(
    step => step.uses === './.github/actions/upload-artifact',
  )!
  expect(upload.if).toBe('always()')
  expect(upload.with?.name).toBe(
    'unit-shard-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}',
  )
  expect(upload.with?.['if-no-files-found']).toBe('error')
  expect(() => checkInlineWorkflows()).not.toThrow()
})

test('performance measurement remains push-only after the required gates pass', () => {
  const ci = workflow()
  const perf = parse(
    readFileSync(
      new URL('../../../.github/workflows/perf-tak.yml', import.meta.url),
      'utf8',
    ),
  ) as WorkflowConfig

  expect(ci.jobs.perf.needs).toBe('node')
  expect(ci.jobs.perf.if).toBe(
    "github.event_name == 'push' && needs.node.result == 'success'",
  )
  expect(ci.jobs.perf.uses).toBe('./.github/workflows/perf-tak.yml')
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
