import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { activateTool } from '../../../../scripts/setup/tools.mts'
import manifest from '../../../../.config/external-tools.json' with { type: 'json' }
import { REPO_ROOT } from '../../../../scripts/lib/paths.mts'

test('activating Node again through its managed launcher preserves the executable', () => {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), 'nwsapi-tool-activation-'),
  )
  try {
    const launcher = path.join(
      directory,
      process.platform === 'win32' ? 'node.exe' : 'node',
    )
    activateTool('node', process.execPath, directory)
    activateTool('node', launcher, directory)
    expect(
      execFileSync(launcher, ['--version'], {
        cwd: directory,
        encoding: 'utf8',
      }).trim(),
    ).toBe(process.version)
    if (process.platform !== 'win32') {
      expect(realpathSync(launcher)).toBe(realpathSync(process.execPath))
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('failed configuration preflight preserves existing manager launchers', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-tool-failure-'))
  try {
    const files = [
      'scripts/setup/tools.mts',
      'scripts/setup/prerequisites.mts',
      'scripts/setup/mise.mts',
      'scripts/setup/firewall.mts',
      'scripts/setup/install.mts',
      'scripts/setup/download.mts',
      'scripts/setup/archive.mts',
      'scripts/node.mts',
      'scripts/external-tools.mts',
      'scripts/lib/paths.mts',
      'scripts/lib/run-node.mts',
      'scripts/lib/external-git-environment.mts',
      'scripts/lib/platform.mts',
      'scripts/lib/tool-process.mts',
      'scripts/lib/tool-worker.mts',
      '.config/node-interop.json',
      '.config/generated/external-tools.mts',
    ]
    for (let i = 0, length = files.length; i < length; i += 1) {
      const file = files[i]!
      const target = path.join(directory, file)
      mkdirSync(path.dirname(target), { recursive: true })
      copyFileSync(path.join(REPO_ROOT, file), target)
    }
    const invalid = structuredClone(manifest)
    invalid.tools.sfw.version = 'latest'
    writeFileSync(
      path.join(directory, '.config/external-tools.json'),
      JSON.stringify(invalid),
    )
    const bin = path.join(directory, '.cache/bin')
    activateTool('npm', process.execPath, bin)
    activateTool('pnpm', process.execPath, bin)
    const setup = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { setupTools } from './scripts/setup/tools.mts'
try {
  await setupTools()
} catch (error) {
  console.error(JSON.stringify({ code: error.code }))
  process.exitCode = 1
}`,
      ],
      { cwd: directory, encoding: 'utf8' },
    )
    expect(setup.status).toBe(1)
    expect(JSON.parse(setup.stderr)).toEqual({ code: 'ERR_TOOL_CONFIG' })
    const names = ['npm', 'pnpm']
    for (let i = 0, length = names.length; i < length; i += 1) {
      const name = names[i]!
      const windows = process.platform === 'win32'
      const command = path.join(bin, windows ? `${name}.cmd` : name)
      const result = spawnSync(
        windows ? 'cmd.exe' : command,
        windows ? ['/d', '/c', command, '--version'] : ['--version'],
        { cwd: directory, encoding: 'utf8' },
      )
      expect(result.status).toBe(0)
      expect(result.stdout.trim()).toBe(process.version)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
