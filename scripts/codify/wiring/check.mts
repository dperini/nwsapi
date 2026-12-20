import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { ALL_TASKS } from '../../develop/actions.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import { parse as parseTomlLines } from '../../lib/toml-lite.mts'
import {
  collectDryRunWiringRefs,
  collectGithooksWiringRefs,
  collectRedirectRuleWiringRefs,
  collectRustWorkspaceFindings,
  collectScriptOutputsWiringRefs,
  extractNodeScriptRefs,
  extractPnpmRunRefs,
  shouldSkipFileTarget,
  type WiringRef,
} from './collectors.mts'

export {
  collectDryRunWiringRefs,
  collectGithooksWiringRefs,
  collectRedirectRuleWiringRefs,
  collectRustWorkspaceFindings,
  collectScriptOutputsWiringRefs,
  extractNodeScriptRefs,
  extractPnpmRunRefs,
  shouldSkipFileTarget,
  type WiringRef,
}

const LOCAL_ACTION_RE = /uses:\s*(\.\/\.github\/actions\/[A-Za-z0-9_./-]+)/g

export function collectPackageWiringRefs(
  pkgScripts: Record<string, string>,
): WiringRef[] {
  const refs: WiringRef[] = []
  for (const [name, command] of Object.entries(pkgScripts)) {
    const source = `package.json#scripts.${name}`
    for (const file of extractNodeScriptRefs(command)) {
      refs.push({ source, target: file, kind: 'file' })
    }
    for (const scriptName of extractPnpmRunRefs(command)) {
      refs.push({ source, target: scriptName, kind: 'script' })
    }
  }
  return refs
}

export function collectCommandsJsonWiringRefs(root: string): WiringRef[] {
  const filePath = path.join(root, '.config/commands.json')
  if (!existsSync(filePath)) {
    return []
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
    commands?: Array<{ name?: string; entry?: string }>
  }
  const refs: WiringRef[] = []
  for (const entry of parsed.commands ?? []) {
    if (entry.entry && !shouldSkipFileTarget(entry.entry)) {
      refs.push({
        source: `.config/commands.json#${entry.name ?? 'unknown'}`,
        target: entry.entry,
        kind: 'file',
      })
    }
  }
  return refs
}

export function collectHookWiringRefs(root: string): WiringRef[] {
  const refs: WiringRef[] = []
  for (const rel of [
    '.claude/settings.json',
    '.codex/hooks.json',
    '.agents/hooks.json',
  ]) {
    const full = path.join(root, rel)
    if (!existsSync(full)) {
      continue
    }
    const raw = readFileSync(full, 'utf8')
    for (const file of extractNodeScriptRefs(raw)) {
      refs.push({ source: rel, target: file, kind: 'file' })
    }
    for (const scriptName of extractPnpmRunRefs(raw)) {
      refs.push({ source: rel, target: scriptName, kind: 'script' })
    }
  }
  return refs
}

export function collectOpenCodeWiringRefs(root: string): WiringRef[] {
  const refs: WiringRef[] = []
  const files = globSync('.opencode/**/*.{md,json}', { cwd: root })
  for (const file of files) {
    const normalized = normalizePath(file)
    const raw = readFileSync(path.join(root, normalized), 'utf8')
    for (const scriptFile of extractNodeScriptRefs(raw)) {
      refs.push({ source: normalized, target: scriptFile, kind: 'file' })
    }
    for (const scriptName of extractPnpmRunRefs(raw)) {
      refs.push({ source: normalized, target: scriptName, kind: 'script' })
    }
  }
  return refs
}

export function collectActionsWiringRefs(root: string): WiringRef[] {
  const refs: WiringRef[] = []
  const actionsPath = path.join(root, 'scripts/develop/actions.mts')
  if (!existsSync(actionsPath)) {
    return refs
  }
  if (path.resolve(root) === path.resolve(REPO_ROOT)) {
    for (const task of ALL_TASKS) {
      if (task.command) {
        for (const file of extractNodeScriptRefs(task.command.join(' '))) {
          refs.push({
            source: `scripts/develop/actions.mts#${task.script}`,
            target: file,
            kind: 'file',
          })
        }
        continue
      }
      if (task.script && task.script !== 'setup') {
        refs.push({
          source: 'scripts/develop/actions.mts',
          target: task.script,
          kind: 'script',
        })
      }
    }
    return refs
  }
  const raw = readFileSync(actionsPath, 'utf8')
  for (const file of extractNodeScriptRefs(raw)) {
    refs.push({
      source: 'scripts/develop/actions.mts',
      target: file,
      kind: 'file',
    })
  }
  return refs
}

export function collectMiseWiringRefs(root: string): WiringRef[] {
  const misePath = path.join(root, 'mise.toml')
  if (!existsSync(misePath)) {
    return []
  }
  const refs: WiringRef[] = []
  for (const task of parseTomlLines(readFileSync(misePath, 'utf8'))) {
    for (const scriptFile of extractNodeScriptRefs(task.run)) {
      refs.push({
        source: `mise.toml#tasks.${task.name}`,
        target: scriptFile,
        kind: 'file',
      })
    }
    for (const scriptName of extractPnpmRunRefs(task.run)) {
      refs.push({
        source: `mise.toml#tasks.${task.name}`,
        target: scriptName,
        kind: 'script',
      })
    }
  }
  return refs
}

export function collectWorkflowWiringRefs(root: string): WiringRef[] {
  const refs: WiringRef[] = []
  const files = globSync('.github/{workflows,actions}/**/*.{yml,yaml}', {
    cwd: root,
  })
  for (const file of files) {
    const normalized = normalizePath(file)
    const raw = readFileSync(path.join(root, normalized), 'utf8')
    for (const scriptFile of extractNodeScriptRefs(raw)) {
      refs.push({ source: normalized, target: scriptFile, kind: 'file' })
    }
    for (const scriptName of extractPnpmRunRefs(raw)) {
      refs.push({ source: normalized, target: scriptName, kind: 'script' })
    }
    for (const match of raw.matchAll(LOCAL_ACTION_RE)) {
      const actionPath = match[1]
      if (actionPath) {
        refs.push({
          source: normalized,
          target: actionPath.replace(/^\.\//, ''),
          kind: 'action',
        })
      }
    }
  }
  return refs
}

export function collectPlaybooksWiringRefs(root: string): WiringRef[] {
  const filePath = path.join(root, '.config/playbooks.json')
  if (!existsSync(filePath)) {
    return []
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
    playbooks?: Array<{ id?: string; steps?: Array<{ script?: string }> }>
  }
  const refs: WiringRef[] = []
  for (const playbook of parsed.playbooks ?? []) {
    for (const step of playbook.steps ?? []) {
      if (step.script) {
        refs.push({
          source: `.config/playbooks.json#${playbook.id ?? 'unknown'}`,
          target: step.script,
          kind: 'script',
        })
      }
    }
  }
  return refs
}

export function collectSyncManifestWiringRefs(root: string): WiringRef[] {
  const manifestPath = path.join(root, 'rust/sync-manifest.json')
  if (!existsSync(manifestPath)) {
    return []
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    sharedFiles?: string[]
    overlayFiles?: string[]
  }
  const refs: WiringRef[] = []
  for (const file of parsed.sharedFiles ?? []) {
    refs.push({
      source: 'rust/sync-manifest.json#sharedFiles',
      target: file,
      kind: 'file',
    })
  }
  for (const file of parsed.overlayFiles ?? []) {
    refs.push({
      source: 'rust/sync-manifest.json#overlayFiles',
      target: file,
      kind: 'file',
    })
  }
  return refs
}

export function verifyWiringRef(
  root: string,
  pkgScripts: Record<string, string>,
  ref: WiringRef,
): ResultFinding | undefined {
  if (ref.kind === 'script') {
    if (!(ref.target in pkgScripts)) {
      return {
        severity: 'error',
        code: 'MISSING_WIRING_SCRIPT',
        file: ref.source,
        message: `Referenced pnpm script "${ref.target}" in ${ref.source} is not declared in package.json#scripts.`,
      }
    }
    return undefined
  }
  if (ref.kind === 'action') {
    const dir = path.join(root, ref.target)
    if (
      !existsSync(path.join(dir, 'action.yml')) &&
      !existsSync(path.join(dir, 'action.yaml'))
    ) {
      return {
        severity: 'error',
        code: 'MISSING_WIRING_ACTION',
        file: ref.source,
        message: `Referenced local GitHub action "${ref.target}" in ${ref.source} does not exist on disk.`,
      }
    }
    return undefined
  }
  if (!existsSync(path.join(root, ref.target))) {
    return {
      severity: 'error',
      code: 'MISSING_WIRING_FILE',
      file: ref.source,
      message: `Referenced script path "${ref.target}" in ${ref.source} does not exist on disk.`,
    }
  }
  return undefined
}

export function checkCodifyWiring(root = REPO_ROOT) {
  const startedAt = performance.now()
  const pkgPath = path.join(root, 'package.json')
  const pkg = existsSync(pkgPath)
    ? (JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>
      })
    : {}
  const pkgScripts = pkg.scripts ?? {}
  const rustWiring = collectRustWorkspaceFindings(root)
  const hasRealRepo = path.resolve(root) === path.resolve(REPO_ROOT)
  const refs: WiringRef[] = [
    ...collectPackageWiringRefs(pkgScripts),
    ...collectCommandsJsonWiringRefs(root),
    ...collectScriptOutputsWiringRefs(root),
    ...collectGithooksWiringRefs(root),
    ...(hasRealRepo ? collectRedirectRuleWiringRefs(root) : []),
    ...collectDryRunWiringRefs(root),
    ...collectHookWiringRefs(root),
    ...collectOpenCodeWiringRefs(root),
    ...collectActionsWiringRefs(root),
    ...collectMiseWiringRefs(root),
    ...collectWorkflowWiringRefs(root),
    ...collectPlaybooksWiringRefs(root),
    ...collectSyncManifestWiringRefs(root),
    ...rustWiring.refs,
  ]
  const findings: ResultFinding[] = [...rustWiring.findings]
  for (const ref of refs) {
    const finding = verifyWiringRef(root, pkgScripts, ref)
    if (finding) {
      findings.push(finding)
    }
  }
  return createResult({
    command: 'codify:wiring:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { checkedReferences: refs.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix broken script, hook, workflow, playbook, or manifest paths reported above.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:wiring:check',
      brief: message`Verify every script, hook, opencode, workflow, playbook, output, redirect, and manifest path referenced in repo wiring exists on disk.`,
      description:
        'Verify repository script, hook, workflow, playbook, output, redirect, and workspace wiring.',
      mutates: false,
    },
    args,
    () => checkCodifyWiring(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
