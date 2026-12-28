import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { findEs5Helpers } from '../build/es5-helpers.mts'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export const ES5_HELPER_TARGETS = [
  'dist/nwsapi.js',
  'dist/modules/nwsapi-legacy.js',
  'dist/runtime.mjs',
] as const

const STRICT_CSP_FORBIDDEN_RE = /\b(?:new\s+Function|Function\s*\(|eval\s*\()/

export function inspectEs5Helpers(
  root = REPO_ROOT,
  targets: readonly string[] = ES5_HELPER_TARGETS,
) {
  const startedAt = performance.now()
  const findings: ResultFinding[] = []
  const artifacts: Array<{ path: string; kind: string; bytes: number }> = []
  for (const relative of targets) {
    const absolute = path.join(root, relative)
    if (!existsSync(absolute)) {
      findings.push({
        severity: 'error',
        code: 'MISSING_ARTIFACT',
        file: relative,
        message: `Built artifact is missing: ${relative}. Run pnpm run build first.`,
      })
      continue
    }
    const source = readFileSync(absolute, 'utf8')
    artifacts.push({
      path: relative,
      kind: 'bundle',
      bytes: Buffer.byteLength(source, 'utf8'),
    })
    for (const helper of findEs5Helpers(
      source,
      relative.endsWith('.mjs') ? 'module' : 'script',
    )) {
      findings.push({
        severity: 'error',
        code: 'SWC_ES5_HELPER',
        file: relative,
        message: `Forbidden SWC runtime helper emitted: ${helper}`,
      })
    }
    if (
      relative === 'dist/runtime.mjs' &&
      STRICT_CSP_FORBIDDEN_RE.test(source)
    ) {
      findings.push({
        severity: 'error',
        code: 'STRICT_CSP_VIOLATION',
        file: relative,
        message: 'dist/runtime.mjs must not invoke Function() or eval().',
      })
    }
  }
  return createResult({
    command: 'es5-helpers:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    artifacts,
    nextAction:
      findings.length === 0
        ? null
        : 'Rewrite ES6+ constructs causing SWC helper emission and rerun pnpm run build.',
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
    'es5-helpers:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Verify built browser bundles emit zero SWC ES5 runtime helpers.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = inspectEs5Helpers(root)
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
