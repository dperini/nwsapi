import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { extractArchive } from '../../../../scripts/lib/tools/archive.mjs'

test('extractArchive uses tar for non-zip archives', () => {
  const calls: { command: string; args: string[]; options: object }[] = []
  extractArchive('tool.tar.gz', '/tmp/stage', {
    platform: 'linux',
    run: (command, args, options) => {
      calls.push({ command, args, options })
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'tar')
  assert.deepEqual(calls[0].args, ['-xf', 'tool.tar.gz'])
  assert.deepEqual(calls[0].options, { cwd: '/tmp/stage', stdio: 'inherit' })
})

test('extractArchive uses unzip for zip archives on POSIX', () => {
  const calls: { command: string; args: string[]; options: object }[] = []
  extractArchive('tool.zip', '/tmp/stage', {
    platform: 'linux',
    run: (command, args, options) => {
      calls.push({ command, args, options })
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'unzip')
  assert.deepEqual(calls[0].args, ['-q', 'tool.zip', '-d', '/tmp/stage'])
  assert.deepEqual(calls[0].options, { cwd: '/tmp/stage', stdio: 'inherit' })
})

test('extractArchive uses .NET ZipFile directly on Windows to avoid PowerShell 7 PSModulePath conflicts', () => {
  const calls: {
    command: string
    args: string[]
    options: { cwd: string; env: Record<string, string | undefined> }
  }[] = []
  extractArchive('tool.zip', '/tmp/stage', {
    platform: 'win32',
    run: (command, args, options) => {
      calls.push({ command, args, options })
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'powershell')
  assert.deepEqual(calls[0].args.slice(0, 3), [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
  ])
  assert.match(calls[0].args[3], /\$ErrorActionPreference = 'Stop'/)
  assert.match(
    calls[0].args[3],
    /\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory\(\$env:NWSAPI_TOOL_ARCHIVE, \$env:NWSAPI_TOOL_DIRECTORY\)/,
  )
  assert.doesNotMatch(calls[0].args[3], /Expand-Archive/)
  assert.equal(
    calls[0].options.env.NWSAPI_TOOL_ARCHIVE,
    path.join('/tmp/stage', 'tool.zip'),
  )
  assert.equal(calls[0].options.env.NWSAPI_TOOL_DIRECTORY, '/tmp/stage')
})
