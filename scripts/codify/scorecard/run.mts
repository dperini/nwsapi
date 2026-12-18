import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { checkAgents } from '../../agents/check.mts'
import { checkInlineWorkflows } from '../../check/workflows.mts'
import { checkCommands } from '../../commands/check.mts'
import { auditFleetEnforcers } from '../../docs/fleet-enforcers/check.mts'
import { checkDocsLinks } from '../../docs/links/check.mts'
import { inspectEs5Helpers } from '../../es5-helpers/check.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  isCommandResult,
  type CommandResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { checkNaming } from '../../naming/check.mts'
import { checkScriptEntrypoints } from '../../script-entrypoints/check.mts'
import { checkSizeBudgets } from '../../size/check.mts'
import { OPTIONAL_RUST_CODIFY_GATES } from '../gates.mts'
import { checkCodifyHooks } from '../hooks/check.mts'
import { checkScriptOutputs } from '../outputs/check.mts'
import { checkProseRecipes } from '../prose/check.mts'
import { checkScriptsTestsAndSurface } from '../script-tests/check.mts'
import { checkTimelessDocs } from '../timeless/check.mts'
import { checkLawUpstreams } from '../upstreams/check.mts'
import { checkCodifyWiring } from '../wiring/check.mts'

export type ScorecardCategory =
  | 'wiring'
  | 'registry'
  | 'outputs'
  | 'prose'
  | 'hooks'
  | 'upstreams'
  | 'quality'
  | 'rust'

export interface ScorecardLawRow {
  id: string
  category: ScorecardCategory
  passing: boolean
  violations: number
  findings: ResultFinding[]
}

export interface SarifLog {
  $schema: string
  version: '2.1.0'
  runs: Array<{
    tool: {
      driver: {
        name: string
        informationUri: string
        rules: Array<{ id: string; shortDescription: { text: string } }>
      }
    }
    results: Array<{
      ruleId: string
      level: 'error' | 'warning' | 'note'
      message: { text: string }
      locations: Array<{
        physicalLocation: { artifactLocation: { uri: string } }
      }>
    }>
  }>
}

export function findingsToSarif(
  findings: readonly ResultFinding[],
  toolName = 'nwsapi-codify',
): SarifLog {
  const ruleMap = new Map<string, string>()
  const results = findings.map(finding => {
    const ruleId = finding.code ?? 'CODIFY_VIOLATION'
    if (!ruleMap.has(ruleId)) {
      ruleMap.set(ruleId, finding.message)
    }
    const level: 'error' | 'warning' | 'note' =
      finding.severity === 'error'
        ? 'error'
        : finding.severity === 'warning'
          ? 'warning'
          : 'note'
    return {
      ruleId,
      level,
      message: { text: finding.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: finding.file ?? '.' },
          },
        },
      ],
    }
  })
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: toolName,
            informationUri: 'https://github.com/dperini/nwsapi',
            rules: [...ruleMap.entries()]
              .toSorted(([a], [b]) => a.localeCompare(b))
              .map(([id, text]) => ({ id, shortDescription: { text } })),
          },
        },
        results,
      },
    ],
  }
}

export function wrapThrowingCheck(
  command: string,
  file: string,
  fn: () => void,
): CommandResult {
  const startedAt = performance.now()
  try {
    fn()
    return createResult({ command, status: 'passed', startedAt })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return createResult({
      command,
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: `${command.replace(/[^a-z0-9]+/gi, '_').toUpperCase()}_FAILED`,
          file,
          message: detail,
        },
      ],
    })
  }
}

export function runOptionalGateSubprocess(
  root: string,
  name: string,
  entry: string,
  args: readonly string[],
): CommandResult {
  const startedAt = performance.now()
  const res = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/run.mts'), entry, ...args, '--json'],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const stdout = (res.stdout ?? '').trim()
  if (stdout.startsWith('{')) {
    try {
      const parsed = JSON.parse(stdout) as unknown
      if (isCommandResult(parsed)) {
        return parsed
      }
    } catch {
      // Fall through to status-based result.
    }
  }
  const ok = res.status === 0
  return createResult({
    command: name,
    status: ok ? 'passed' : 'failed',
    startedAt,
    findings: ok
      ? []
      : [
          {
            severity: 'error',
            code: 'GATE_FAILED',
            file: entry,
            message:
              (res.stderr || stdout || `${name} exited with ${res.status ?? 1}`)
                .trim()
                .split('\n')[0] ?? `${name} failed`,
          },
        ],
  })
}

export function buildCodifyScorecard(root = REPO_ROOT): {
  result: CommandResult
  laws: ScorecardLawRow[]
  allFindings: ResultFinding[]
} {
  const startedAt = performance.now()
  const checks: Array<{
    id: string
    category: ScorecardCategory
    result: CommandResult
  }> = [
    {
      id: 'codify:wiring:check',
      category: 'wiring',
      result: checkCodifyWiring(root),
    },
    { id: 'commands:check', category: 'registry', result: checkCommands(root) },
    {
      id: 'codify:outputs:check',
      category: 'outputs',
      result: checkScriptOutputs(root),
    },
    {
      id: 'codify:prose:check',
      category: 'prose',
      result: checkProseRecipes(root),
    },
    {
      id: 'codify:timeless-docs:check',
      category: 'prose',
      result: checkTimelessDocs(root),
    },
    {
      id: 'codify:hooks:check',
      category: 'hooks',
      result: checkCodifyHooks(root),
    },
    {
      id: 'codify:upstreams:check',
      category: 'upstreams',
      result: checkLawUpstreams(root),
    },
    {
      id: 'agents:check',
      category: 'prose',
      result: checkAgents(root),
    },
    {
      id: 'docs:links:check',
      category: 'prose',
      result: checkDocsLinks(root),
    },
    {
      id: 'docs:fleet-enforcers:check',
      category: 'prose',
      result: auditFleetEnforcers(root),
    },
    {
      id: 'script-entrypoints:check',
      category: 'quality',
      result: wrapThrowingCheck(
        'script-entrypoints:check',
        'scripts/script-entrypoints/check.mts',
        () => {
          checkScriptEntrypoints(root, { strict: true })
        },
      ),
    },
    {
      id: 'scripts:tests:check',
      category: 'quality',
      result: checkScriptsTestsAndSurface(root),
    },
    {
      id: 'naming:check',
      category: 'quality',
      result: wrapThrowingCheck(
        'naming:check',
        'scripts/naming/check.mts',
        () => {
          checkNaming()
        },
      ),
    },
    {
      id: 'workflows:check',
      category: 'quality',
      result: wrapThrowingCheck(
        'workflows:check',
        'scripts/check/workflows.mts',
        () => {
          checkInlineWorkflows(root)
        },
      ),
    },
    {
      id: 'es5-helpers:check',
      category: 'quality',
      result: inspectEs5Helpers(root),
    },
    {
      id: 'size:check',
      category: 'quality',
      result: checkSizeBudgets(root),
    },
  ]

  if (existsSync(path.join(root, 'rust/Cargo.toml'))) {
    for (const gate of OPTIONAL_RUST_CODIFY_GATES) {
      if (existsSync(path.join(root, gate.entry))) {
        checks.push({
          id: gate.name,
          category: 'rust',
          result: runOptionalGateSubprocess(
            root,
            gate.name,
            gate.entry,
            gate.args,
          ),
        })
      }
    }
  }

  const laws: ScorecardLawRow[] = []
  const allFindings: ResultFinding[] = []
  for (const item of checks) {
    const errors = item.result.findings.filter(f => f.severity === 'error')
    laws.push({
      id: item.id,
      category: item.category,
      passing: item.result.status !== 'failed',
      violations: errors.length,
      findings: errors,
    })
    allFindings.push(...errors)
  }
  const totalLaws = laws.length
  const passingLaws = laws.filter(law => law.passing).length
  const compliancePct =
    totalLaws === 0 ? 100 : Number(((passingLaws / totalLaws) * 100).toFixed(1))
  const result = createResult({
    command: 'check:codify --scorecard',
    status: passingLaws === totalLaws ? 'passed' : 'failed',
    startedAt,
    findings: allFindings,
    data: {
      totals: {
        totalLaws,
        passingLaws,
        failingLaws: totalLaws - passingLaws,
        totalViolations: allFindings.length,
        compliancePct,
      },
      laws: laws.map(({ id, category, passing, violations }) => ({
        id,
        category,
        passing,
        violations,
      })),
    },
    nextAction:
      passingLaws === totalLaws
        ? null
        : 'Fix failing codify laws reported in the scorecard above.',
  })
  return { result, laws, allFindings }
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  const normalized = args[0] === '--' ? args.slice(1) : args
  if (normalized.includes('--sarif')) {
    const { result, allFindings } = buildCodifyScorecard(root)
    log(JSON.stringify(findingsToSarif(allFindings), null, 2))
    return result.status === 'failed' ? 1 : 0
  }
  return await runStandardEntrypoint(
    {
      name: 'codify:scorecard',
      brief: message`Compute a quantified Code-as-Law compliance scorecard (JSON or SARIF 2.1.0).`,
      description:
        'Emit Code-as-Law compliance scorecard metrics and SARIF 2.1.0 output.',
      mutates: false,
      extraParsers: {
        sarif: withDefault(flag('--sarif'), false),
      },
      extraOptions: ['--sarif'],
    },
    args,
    () => buildCodifyScorecard(root).result,
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
