import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { build } from 'rolldown'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'build:codify',
  category: 'build',
  description:
    'Bundle the codify PreToolUse/UserPromptSubmit hook with Rolldown for fast tool-call latency (or verify freshness with --check).',
  dryRun: true,
} as const

export const HOOK_ENTRY_REL = 'scripts/codify/hooks/run.mts'
export const HOOK_BUNDLE_REL = 'scripts/codify/hooks/dist.generated.mjs'

export async function bundleCodifyHookToFile(
  root: string,
  outFile: string,
): Promise<void> {
  await build({
    input: path.join(root, HOOK_ENTRY_REL),
    platform: 'node',
    external: [/^node:/],
    output: {
      file: outFile,
      format: 'esm',
      minify: false,
    },
    write: true,
  })
}

export async function runBuildCodifyHook(options: {
  root?: string | undefined
  check?: boolean | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const outPath = path.join(root, HOOK_BUNDLE_REL)
  if (options.dryRun) {
    return createResult({
      command: 'build:codify',
      status: 'preview',
      startedAt,
      data: {
        entry: HOOK_ENTRY_REL,
        output: HOOK_BUNDLE_REL,
        check: Boolean(options.check),
      },
      nextAction: 'pnpm run build:codify',
    })
  }
  const findings: ResultFinding[] = []
  if (options.check) {
    if (!existsSync(outPath)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_HOOK_BUNDLE',
        file: HOOK_BUNDLE_REL,
        message: `Missing bundled codify hook ${HOOK_BUNDLE_REL}. Run pnpm run build:codify.`,
      })
      return createResult({
        command: 'build:codify',
        status: 'failed',
        startedAt,
        findings,
        nextAction: 'pnpm run build:codify',
      })
    }
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-codify-hook-'))
    const tempOut = path.join(tempDir, 'dist.generated.mjs')
    try {
      await bundleCodifyHookToFile(root, tempOut)
      const current = readFileSync(outPath)
      const fresh = readFileSync(tempOut)
      if (!current.equals(fresh)) {
        findings.push({
          severity: 'error',
          code: 'STALE_HOOK_BUNDLE',
          file: HOOK_BUNDLE_REL,
          message: `Bundled codify hook ${HOOK_BUNDLE_REL} is out of date. Run pnpm run build:codify.`,
        })
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
    return createResult({
      command: 'build:codify',
      status: findings.length === 0 ? 'passed' : 'failed',
      startedAt,
      findings,
      data: { output: HOOK_BUNDLE_REL, fresh: findings.length === 0 },
      nextAction: findings.length === 0 ? null : 'pnpm run build:codify',
    })
  }

  await bundleCodifyHookToFile(root, outPath)
  const bytes = readFileSync(outPath).length
  return createResult({
    command: 'build:codify',
    status: 'passed',
    startedAt,
    artifacts: [{ path: HOOK_BUNDLE_REL, kind: 'bundle', bytes }],
    data: { entry: HOOK_ENTRY_REL, output: HOOK_BUNDLE_REL, bytes },
    nextAction: null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'build:codify',
      brief: message`Bundle the codify PreToolUse hook with Rolldown into scripts/codify/hooks/dist.generated.mjs (or --check freshness).`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        check: withDefault(flag('--check'), false),
      },
      extraOptions: ['--check'],
    },
    args,
    async values =>
      await runBuildCodifyHook({
        root,
        check: values.check,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
