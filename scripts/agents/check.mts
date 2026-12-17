import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import {
  checkMarkdownFileLinks,
  collectMarkdownFiles,
} from '../docs/links/check.mts'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import { setupAgentAliases } from '../setup/agents.mts'

export const AGENT_DOC_PATTERNS = [
  'AGENTS.md',
  'CLAUDE.md',
  'agents/**/*.md',
  '.claude/skills/**/*.md',
  '.agents/skills/**/*.md',
] as const

export function checkAgents(root = REPO_ROOT) {
  const startedAt = performance.now()
  const findings: ResultFinding[] = []
  const aliasStatus = setupAgentAliases(root, true)
  for (const issue of aliasStatus.issues) {
    findings.push({
      severity: 'error',
      code: 'AGENT_ALIAS_DRIFT',
      message: issue,
    })
  }
  const files = collectMarkdownFiles(root, AGENT_DOC_PATTERNS)
  for (const file of files) {
    findings.push(...checkMarkdownFileLinks(root, file))
  }
  return createResult({
    command: 'agents:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { aliasCount: aliasStatus.count, checkedFiles: files.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Run pnpm run setup:agents and fix any broken links in AGENTS.md or skills.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      json: withDefault(flag('--json'), false),
    }),
    'agents:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Verify generated agent aliases, skill references, and AGENTS.md links.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = checkAgents(root)
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
