import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizePath, toForwardSlashes, REPO_ROOT } from './paths.mts'
import { runNode } from './run-node.mts'

export type TaskKind = 'check' | 'update'
export interface Task {
  name: string
  entry: string
  args: string[]
}

export function files(directory: string, kind: TaskKind): string[] {
  const found: string[] = []
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const entry = path.join(directory, item.name)
    if (item.isDirectory()) {
      found.push(...files(entry, kind))
    } else if (item.isFile() && item.name === `${kind}.mts`) {
      found.push(entry)
    }
  }
  return found
}

export function packageTask(
  name: string,
  command: string,
  kind: TaskKind,
  root: string,
): Task {
  const match = /^node scripts\/run\.mts (\S+\.mts)(?: ([-\w ]+))?$/.exec(
    command,
  )
  if (!match) {
    throw new Error(
      `${name} must run its subject/${kind}.mts through scripts/run.mts`,
    )
  }
  const entry = path.resolve(root, match[1]!)
  const relative = normalizePath(path.relative(root, entry))
  if (
    !new RegExp(`^scripts/.+/${kind}\\.mts$`).test(relative) ||
    !existsSync(entry)
  ) {
    throw new Error(`${name} has no existing subject/${kind}.mts entrypoint`)
  }
  return { name, entry, args: match[2]?.split(/\s+/) || [] }
}

export function discoverTasks(kind: TaskKind, root = REPO_ROOT): Task[] {
  root = path.resolve(root)
  const hasRustWorkspace = existsSync(path.join(root, 'rust'))
  const isRustOnlyEntry = (entry: string) => {
    const rel = toForwardSlashes(path.relative(root, entry))
    return (
      rel.startsWith('scripts/rust/') ||
      rel.startsWith('scripts/selector-api/') ||
      rel.startsWith('scripts/sync/3-ts/')
    )
  }
  const pkg = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as {
    scripts: Record<string, string>
  }
  const tasks = new Map<string, Task>()
  for (const [name, command] of Object.entries(pkg.scripts)) {
    // Host diagnostics and index checks do not validate the complete repository.
    if (name === 'setup:check' || name === 'commit:check') {
      continue
    }
    if (name.endsWith(`:${kind}`)) {
      const task = packageTask(name, command, kind, root)
      if (hasRustWorkspace || !isRustOnlyEntry(task.entry)) {
        tasks.set(task.entry, task)
      }
    }
  }
  const directory = path.join(root, 'scripts')
  if (existsSync(directory)) {
    for (const entry of files(directory, kind)) {
      const parent = path.dirname(entry)
      // Root compatibility loaders delegate to the umbrella, so exclude them.
      if (
        parent !== directory &&
        !tasks.has(entry) &&
        (hasRustWorkspace || !isRustOnlyEntry(entry))
      ) {
        tasks.set(entry, {
          name: toForwardSlashes(path.relative(directory, parent)),
          entry,
          args: [],
        })
      }
    }
  }
  return [...tasks.values()].toSorted((a, b) => {
    const priority = (task: Task) =>
      task.name === 'dependency:update'
        ? 0
        : task.name === 'wpt-native:update'
          ? 2
          : 1
    return priority(a) - priority(b) || a.name.localeCompare(b.name)
  })
}

export const ARTIFACT_DEPENDENT_TASKS = new Set([
  'es5-helpers:check',
  'size:check',
])
export const ARTIFACT_SKIPPABLE_TASKS = new Set(['rust:budget:check'])
export const RUST_TOOLCHAIN_TASKS = new Set([
  'engine:check',
  'rust:budget:check',
  'rust:check',
])

export function runTasks(
  kind: TaskKind,
  args: string[] = [],
  run = runNode,
  options: {
    skipArtifacts?: boolean | undefined
    skipRustArtifacts?: boolean | undefined
    skipRust?: boolean | undefined
  } = {},
) {
  const tasks = discoverTasks(kind)
  const failures: Error[] = []
  for (const task of tasks) {
    if (options.skipArtifacts && ARTIFACT_DEPENDENT_TASKS.has(task.name)) {
      console.log(`[${kind}] ${task.name} (skipped: --skip-artifacts)`)
      continue
    }
    if (options.skipRust && RUST_TOOLCHAIN_TASKS.has(task.name)) {
      console.log(`[${kind}] ${task.name} (skipped: --skip-rust)`)
      continue
    }
    const skipRust = options.skipArtifacts || options.skipRustArtifacts
    const taskArgs = [
      ...task.args,
      ...(skipRust && ARTIFACT_SKIPPABLE_TASKS.has(task.name)
        ? ['--skip-artifacts']
        : []),
      ...args,
    ]
    console.log(`[${kind}] ${task.name}`)
    try {
      run(task.entry, taskArgs)
    } catch (error) {
      if (kind === 'update') {
        throw error
      }
      failures.push(new Error(`${task.name}: ${String(error)}`))
    }
  }
  if (failures.length) {
    throw new AggregateError(
      failures,
      `${failures.length} checks failed:\n${failures.map(error => error.message).join('\n')}`,
    )
  }
}

export function spawnTask(
  task: Task,
  taskArgs: string[],
): Promise<{ output: string; error?: Error }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [task.entry, ...taskArgs], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.on('error', err => {
      resolve({
        output: Buffer.concat(chunks).toString('utf8'),
        error: new Error(`${task.name}: ${err.message}`),
      })
    })
    child.on('close', code => {
      const output = Buffer.concat(chunks).toString('utf8')
      resolve(
        code === 0
          ? { output }
          : {
              output,
              error: new Error(
                `${task.name}: exited with code ${String(code)}`,
              ),
            },
      )
    })
  })
}

export async function runTasksAsync(
  kind: TaskKind,
  args: string[] = [],
  options: {
    skipArtifacts?: boolean | undefined
    skipRustArtifacts?: boolean | undefined
    skipRust?: boolean | undefined
    concurrency?: number | undefined
  } = {},
): Promise<void> {
  const skipRust = options.skipArtifacts || options.skipRustArtifacts
  const tasks = discoverTasks(kind).filter(task => {
    if (options.skipArtifacts && ARTIFACT_DEPENDENT_TASKS.has(task.name)) {
      console.log(`[${kind}] ${task.name} (skipped: --skip-artifacts)`)
      return false
    }
    if (options.skipRust && RUST_TOOLCHAIN_TASKS.has(task.name)) {
      console.log(`[${kind}] ${task.name} (skipped: --skip-rust)`)
      return false
    }
    return true
  })
  const limit = Math.max(
    1,
    Math.min(options.concurrency ?? 6, os.availableParallelism()),
  )
  const failures: Error[] = []
  let nextIndex = 0
  async function worker() {
    while (nextIndex < tasks.length) {
      const task = tasks[nextIndex++]!
      const taskArgs = [
        ...task.args,
        ...(skipRust && ARTIFACT_SKIPPABLE_TASKS.has(task.name)
          ? ['--skip-artifacts']
          : []),
        ...args,
      ]
      const result = await spawnTask(task, taskArgs)
      console.log(`[${kind}] ${task.name}`)
      if (result.output) {
        process.stdout.write(result.output)
      }
      if (result.error) {
        failures.push(result.error)
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, () => worker()),
  )
  if (failures.length) {
    throw new AggregateError(
      failures,
      `${failures.length} checks failed:\n${failures.map(error => error.message).join('\n')}`,
    )
  }
}
