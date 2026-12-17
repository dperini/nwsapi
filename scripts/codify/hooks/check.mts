import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  evaluatePreToolUse,
  evaluateUserPromptSubmit,
  parseHookPayload,
} from './run.mts'

export const REQUIRED_HOOK_CONFIGS = [
  '.agents/hooks.json',
  '.claude/settings.json',
  '.codex/hooks.json',
] as const

export function checkCodifyHooks(root = REPO_ROOT) {
  const startedAt = performance.now()
  const findings: ResultFinding[] = []
  const probes = [
    {
      name: 'block-inline-eval-mutation',
      passed:
        evaluatePreToolUse(
          {
            protocol: 'raw',
            kind: 'shell',
            command: "node -e \"fs.writeFileSync('a', 'b')\"",
          },
          root,
        ).decision === 'block',
    },
    {
      name: 'block-sed-inplace',
      passed:
        evaluatePreToolUse(
          {
            protocol: 'raw',
            kind: 'shell',
            command: "sed -E -i '' 's/a/b/' file.ts",
          },
          root,
        ).decision === 'block',
    },
    {
      name: 'block-apply-patch-generated',
      passed:
        evaluatePreToolUse(
          parseHookPayload(
            JSON.stringify({
              tool_name: 'apply_patch',
              tool_input: {
                input:
                  '*** Begin Patch\n*** Update File: .config/scripts-catalog.generated.json\n*** End Patch',
              },
            }),
          ),
          root,
        ).decision === 'block',
    },
    {
      name: 'block-npx',
      passed:
        evaluatePreToolUse(
          { protocol: 'raw', kind: 'shell', command: 'npx vitest run' },
          root,
        ).decision === 'block',
    },
    {
      name: 'block-generated-write',
      passed:
        evaluatePreToolUse(
          {
            protocol: 'raw',
            kind: 'write',
            targetPath: '.config/scripts-catalog.generated.json',
          },
          root,
        ).decision === 'block',
    },
    {
      name: 'redirect-vitest',
      passed:
        evaluatePreToolUse(
          { protocol: 'raw', kind: 'shell', command: 'vitest run' },
          root,
        ).decision === 'block',
    },
    {
      name: 'allow-canonical-pnpm',
      passed:
        evaluatePreToolUse(
          { protocol: 'raw', kind: 'shell', command: 'pnpm run check:codify' },
          root,
        ).decision === 'allow',
    },
    {
      name: 'user-prompt-submit-routing',
      passed:
        evaluateUserPromptSubmit('run browser tests', root).matches.length > 0,
    },
  ]
  for (const probe of probes) {
    if (!probe.passed) {
      findings.push({
        severity: 'error',
        code: 'HOOK_SELF_CHECK_FAILED',
        file: 'scripts/codify/hooks/run.mts',
        message: `Codify hook self-check probe "${probe.name}" failed.`,
      })
    }
  }
  for (const rel of REQUIRED_HOOK_CONFIGS) {
    const abs = path.join(root, rel)
    if (!existsSync(abs)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_HOOK_CONFIG',
        file: rel,
        message: `Required agent hook config "${rel}" is missing.`,
      })
      continue
    }
    const raw = readFileSync(abs, 'utf8')
    if (!raw.includes('scripts/codify/hooks/run.mts')) {
      findings.push({
        severity: 'error',
        code: 'UNWIRED_CODIFY_HOOK',
        file: rel,
        message: `Hook config "${rel}" does not wire scripts/codify/hooks/run.mts.`,
      })
    }
  }
  return createResult({
    command: 'codify:hooks:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      probesChecked: probes.length,
      configsChecked: REQUIRED_HOOK_CONFIGS.length,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix failing codify hook probes or missing .agents/.claude/.codex hook wiring.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:hooks:check',
      brief: message`Run PreToolUse and UserPromptSubmit codify hook self-checks and verify .agents/.claude/.codex hook wiring.`,
      description:
        'Verify agent chokepoint hook enforcement health and config wiring.',
      mutates: false,
    },
    args,
    () => checkCodifyHooks(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
