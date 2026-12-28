import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { REPO_ROOT } from '../../lib/paths.mts'
import { cargoInvocation, readRustBudgets } from '../../rust/pipeline.mts'
import { readRustToolchainChannel } from '../../setup/rust/toolchain.mts'
import type { EngineAction, EngineAdapter } from '../adapter.mts'
import { runRepoScript } from '../adapter.mts'
import { formatWasmShakeSummary, runWasmShakePipeline } from '../wasm.mts'

export function runCargo(args: readonly string[]): number {
  const { command, prefix } = cargoInvocation(readRustToolchainChannel())
  const res = spawnSync(command, [...prefix, ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  })
  return res.status ?? 1
}

export const adapter: EngineAdapter = {
  name: 'rust',
  capabilities: {
    wasm: true,
    warmCache: true,
  },
  runAction(action: Exclude<EngineAction, 'all'>): number {
    switch (action) {
      case 'check':
        return runRepoScript('scripts/rust/check.mts')
      case 'test':
        return runCargo([
          'test',
          '--manifest-path',
          'rust/Cargo.toml',
          '--locked',
          '--workspace',
        ])
      case 'cover':
        return runRepoScript('scripts/rust/cover/run.mts')
      case 'bench':
        return runCargo([
          'bench',
          '--manifest-path',
          'rust/Cargo.toml',
          '-p',
          'nwsapi',
          '--bench',
          'selectors',
          '--',
          '--timer',
          'os',
        ])
      case 'build':
        return runRepoScript('scripts/rust/build.mts', ['--target', 'all'])
      case 'wasm': {
        const buildCode = runRepoScript('scripts/rust/build.mts', [
          '--target',
          'wasm',
        ])
        if (buildCode !== 0) {
          return buildCode
        }
        const streamCode = runRepoScript('scripts/rust/build.mts', [
          '--target',
          'stream-wasm',
        ])
        if (streamCode !== 0) {
          return streamCode
        }
        const budgets = readRustBudgets(REPO_ROOT)
        for (const target of [
          budgets.targets.wasm,
          budgets.targets.streamWasm,
        ]) {
          const res = runWasmShakePipeline({
            root: REPO_ROOT,
            wasmPath: path.join(REPO_ROOT, target.artifact),
            verify: true,
          })
          console.log(
            formatWasmShakeSummary(
              'rust',
              target.package,
              res,
              res.postOptBytes,
            ),
          )
        }
        return 0
      }
      default:
        throw new Error(`Unsupported Rust engine action: ${String(action)}`)
    }
  },
}
