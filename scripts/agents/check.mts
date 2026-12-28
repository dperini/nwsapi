import { message } from '@optique/core/message'
import {
  checkMarkdownFileLinks,
  collectMarkdownFiles,
} from '../docs/links/check.mts'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, type ResultFinding } from '../lib/result.mts'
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

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'agents:check',
      brief: message`Verify generated agent aliases, skill references, and AGENTS.md links.`,
      description:
        'Verify generated agent aliases and relative links in agent documentation.',
      mutates: false,
    },
    args,
    () => checkAgents(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
