#!/usr/bin/env node

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { runStandardEntrypoint } from '../lib/cli/entrypoint.mts'
import { findFilenamePrefixGroups } from '../lib/prefix-groups.mts'
import { findSourceLayoutIssues } from '../lib/source-layout.mts'
import { normalizePath, REPO_ROOT } from '../lib/paths.mts'
import { collectRepositoryGuardrailFindings } from './guardrails.mts'
import {
  createResult,
  type CommandResult,
  type ResultFinding,
} from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

export function treePaths(directory: string, root = REPO_ROOT): string[] {
  if (!existsSync(directory)) {
    return []
  }
  const paths: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      paths.push(
        normalizePath(path.relative(root, absolutePath)),
        ...treePaths(absolutePath, root),
      )
    } else if (entry.isFile()) {
      paths.push(normalizePath(path.relative(root, absolutePath)))
    }
  }
  return paths
}

export function collectNamingFindings(
  files: readonly string[],
): ResultFinding[] {
  const findings: ResultFinding[] = []
  for (const group of findFilenamePrefixGroups([...files])) {
    const collisions = group.collisions.length
      ? ` Existing targets: ${group.collisions.join(', ')}.`
      : ''
    findings.push({
      severity: 'error',
      code: 'NAMING_PREFIX_GROUP',
      file: group.files[0],
      message: `${group.files.join(', ')} should move under the reviewed singular directory ${group.suggestedDirectory}/.${collisions}`,
    })
  }
  for (const issue of findSourceLayoutIssues([...files])) {
    const detail =
      issue.kind === 'uncategorized-module'
        ? `${issue.file}: ${issue.directory}/ contains category directories only. Move this module into the directory that owns its responsibility and update its imports.`
        : issue.kind === 'authored-declaration'
          ? `${issue.file}: authored types belong in .mts modules. Move them into the owning implementation or a type-only .mts module and update type imports. Declaration files in src/ are reserved for external JavaScript loaders.`
          : `${issue.file}: a sibling directory already represents this module. Move it inside ${issue.directory}/ with a name that describes its role, then update its imports.`
    findings.push({
      severity: 'error',
      code: `NAMING_${issue.kind.replace(/-/g, '_').toUpperCase()}`,
      file: issue.file,
      message: detail,
    })
  }
  return findings
}

export function checkNamingResult(
  root = REPO_ROOT,
  files?: readonly string[],
): CommandResult {
  const startedAt = performance.now()
  const targetFiles = files ?? [
    ...treePaths(path.join(root, 'src'), root),
    ...treePaths(path.join(root, 'scripts'), root),
  ]
  const findings = [
    ...collectNamingFindings(targetFiles),
    ...collectRepositoryGuardrailFindings(root),
  ]
  return createResult({
    command: 'naming:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { checkedFiles: targetFiles.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Reorganize the flagged files under their canonical directory names.',
  })
}

export function checkNaming(
  files = [
    ...treePaths(path.join(REPO_ROOT, 'src'), REPO_ROOT),
    ...treePaths(path.join(REPO_ROOT, 'scripts'), REPO_ROOT),
  ],
) {
  const findings = collectNamingFindings(files)
  if (findings.length === 0) {
    return
  }
  throw new Error(
    `Project naming needs organization.\n${findings.map(f => f.message).join('\n')}`,
  )
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'naming:check',
      brief: message`Verify src/ and scripts/ filename prefix grouping and source layout rules.`,
      description:
        'Check src/ and scripts/ for filename prefix groups and source layout violations.',
      mutates: false,
    },
    args,
    () => checkNamingResult(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
