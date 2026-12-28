import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { choice, integer } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  type ResultArtifact,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { commandOnPath } from '../../setup/rust/toolchain.mts'
import {
  cargoInvocation,
  readRustBudgets,
  rustChannelFor,
} from '../pipeline.mts'

export const BLOAT_TARGETS = ['wasm', 'stream-wasm', 'node'] as const
export type BloatTarget = (typeof BLOAT_TARGETS)[number]

export interface WasmSectionSize {
  id: number
  name: string
  bytes: number
}

const WASM_SECTION_NAMES: Readonly<Record<number, string>> = {
  0: 'custom',
  1: 'type',
  2: 'import',
  3: 'function',
  4: 'table',
  5: 'memory',
  6: 'global',
  7: 'export',
  8: 'start',
  9: 'element',
  10: 'code',
  11: 'data',
  12: 'data-count',
}

export function readVarUint32(
  buf: Buffer,
  offset: number,
): { value: number; next: number } {
  let value = 0
  let shift = 0
  let index = offset
  while (index < buf.length && shift < 35) {
    const byte = buf[index]!
    value |= (byte & 0x7f) << shift
    index += 1
    if ((byte & 0x80) === 0) {
      break
    }
    shift += 7
  }
  return { value: value >>> 0, next: index }
}

export function parseWasmSections(data: Buffer): WasmSectionSize[] {
  if (data.length < 8 || data.subarray(0, 4).toString('binary') !== '\0asm') {
    return []
  }
  const sections: WasmSectionSize[] = []
  let offset = 8
  while (offset < data.length) {
    const id = data[offset]!
    offset += 1
    const len = readVarUint32(data, offset)
    offset = len.next
    sections.push({
      id,
      name: WASM_SECTION_NAMES[id] ?? `section-${id}`,
      bytes: len.value,
    })
    offset += len.value
  }
  return sections.toSorted((a, b) => b.bytes - a.bytes)
}

export function buildBloatPlan(root: string, target: BloatTarget, top: number) {
  const budgets = readRustBudgets(root)
  const artifactRel =
    target === 'wasm'
      ? budgets.targets.wasm.artifact
      : target === 'stream-wasm'
        ? budgets.targets.streamWasm.artifact
        : budgets.targets.node.artifact
  const hasTwiggy = commandOnPath('twiggy')
  const hasCargoBloat = commandOnPath('cargo-bloat')
  const channel = rustChannelFor(root)
  const cargo = cargoInvocation(channel, commandOnPath('rustup'))
  let command: string[] =
    target === 'node'
      ? ['internal:native-size-inspector', artifactRel]
      : ['internal:wasm-section-inspector', artifactRel]
  if (target !== 'node' && hasTwiggy) {
    command = ['twiggy', 'top', '-n', String(top), artifactRel]
  } else if (target === 'node' && hasCargoBloat) {
    command = [
      cargo.command,
      ...cargo.prefix,
      'bloat',
      '--manifest-path',
      'rust/Cargo.toml',
      '--release',
      '-p',
      budgets.targets.node.package,
      '-n',
      String(top),
    ]
  }
  return {
    target,
    artifact: artifactRel,
    top,
    hasTwiggy,
    hasCargoBloat,
    command,
  }
}

export function runExternalBloatTool(
  command: readonly string[],
  root: string,
  artifactRel: string,
): { toolOutput?: string | undefined; findings: ResultFinding[] } {
  if (command[0]!.startsWith('internal:')) {
    return { findings: [] }
  }
  const res = spawnSync(command[0]!, command.slice(1), {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.status === 0) {
    return { toolOutput: (res.stdout ?? '').trim(), findings: [] }
  }
  const detail = (res.stderr || res.stdout || '').trim()
  return {
    findings: [
      {
        severity: 'error',
        code: 'BLOAT_TOOL_FAILED',
        file: artifactRel,
        message: `${command[0]} exited with code ${res.status ?? 1}${detail ? `: ${detail.split(/\r?\n/)[0]}` : ''}`,
      },
    ],
  }
}

export function runRustBloat(options: {
  target?: BloatTarget | undefined
  top?: number | undefined
  dryRun?: boolean | undefined
  root?: string | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const target = options.target ?? 'wasm'
  const top = options.top ?? 20
  const plan = buildBloatPlan(root, target, top)
  const artifactRel = plan.artifact
  if (options.dryRun) {
    return createResult({
      command: 'rust:bloat',
      status: 'preview',
      startedAt,
      data: plan,
      nextAction: `pnpm run rust:bloat -- --target ${target}`,
    })
  }
  const artifactPath = path.join(root, artifactRel)
  if (!existsSync(artifactPath)) {
    return createResult({
      command: 'rust:bloat',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'MISSING_RUST_ARTIFACT',
          file: artifactRel,
          message: `Built artifact missing: ${artifactRel}. Run pnpm run rust:build first.`,
        },
      ],
      data: plan,
      nextAction: 'pnpm run rust:build',
    })
  }
  const rawBytes = readFileSync(artifactPath)
  const artifacts: ResultArtifact[] = [
    {
      path: artifactRel,
      kind: target === 'node' ? 'native-addon' : 'wasm',
      bytes: rawBytes.length,
    },
  ]
  const sections = target === 'node' ? [] : parseWasmSections(rawBytes)
  const { toolOutput, findings } = runExternalBloatTool(
    plan.command,
    root,
    artifactRel,
  )
  const passed = findings.length === 0
  return createResult({
    command: 'rust:bloat',
    status: passed ? 'passed' : 'failed',
    startedAt,
    findings,
    artifacts,
    data: {
      ...plan,
      bytes: rawBytes.length,
      sections: sections.slice(0, top),
      ...(toolOutput ? { toolOutput } : {}),
    },
    nextAction: passed
      ? null
      : `Inspect ${plan.command[0]} error and rerun pnpm run rust:bloat -- --target ${target}.`,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'rust:bloat',
      brief: message`Inspect Rust/WASM artifact size breakdown using twiggy, cargo-bloat, or built-in WASM section analysis.`,
      description:
        'Analyze Rust/WASM binary size breakdown against rust/budgets.json artifacts.',
      mutates: false,
      extraParsers: {
        target: withDefault(
          option('--target', choice(BLOAT_TARGETS)),
          'wasm' as BloatTarget,
        ),
        top: withDefault(option('--top', integer({ min: 1, max: 100 })), 20),
      },
      extraOptions: ['--target', '--top'],
    },
    args,
    values =>
      runRustBloat({
        target: values.target,
        top: values.top,
        dryRun: values.dryRun,
        root,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
