import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  checkCacheDefaultsDocs,
  checkCommitConventions,
  checkDirectoryLayout,
  checkForbiddenResidue,
  checkMarkdownLinks,
  checkPackageManifest,
  checkVersionSync,
  checkWorkflows,
} from '../../scripts/check.mts'
import { mtsParser, nwsapiPlugin } from '../../scripts/eslint/plugin.mts'
import {
  coverageBadgePercentage,
  coverageBadgeSvg,
  percentBadgeColor,
  syncCoverageBadge,
} from '../../scripts/lib/coverage-badge.mts'
import { REPO_ROOT } from '../../scripts/lib/paths.mts'

const require = createRequire(import.meta.url)
const { Linter } = require('eslint') as {
  Linter: new () => {
    verify(
      code: string,
      config: Record<string, unknown>[],
      filename?: string,
    ): { ruleId: string | null; message: string }[]
  }
}

function lintSnippet(ruleName: string, code: string, filename = 'scripts/example.mjs') {
  const linter = new Linter()
  return linter.verify(
    code,
    [
      {
        files: ['**/*.{js,mjs,mts}'],
        languageOptions: { parser: mtsParser, ecmaVersion: 'latest', sourceType: 'module' },
        plugins: { nwsapi: nwsapiPlugin },
        rules: { [`nwsapi/${ruleName}`]: 'error' },
      },
    ],
    filename,
  )
}

test('ESLint guardrail rules reject every past regression pattern and accept safe alternatives', () => {
  assert.equal(
    lintSnippet(
      'no-missing-relative-path',
      "import './guardrails.test.mts'",
      path.join(REPO_ROOT, 'test/unit/example.test.mts'),
    ).length,
    0,
  )
  assert.equal(
    lintSnippet(
      'no-missing-relative-path',
      "new URL('../../css3-escape/test_nwsapi_escaped_identifiers.js', import.meta.url)",
      path.join(REPO_ROOT, 'test/integration/issue-269.test.mjs'),
    ).length,
    1,
  )

  assert.equal(
    lintSnippet(
      'require-test-source-env',
      "const f = require(process.env.NWSAPI_TEST_SOURCE || '../../src/nwsapi.js')",
    ).length,
    0,
  )
  assert.equal(
    lintSnippet('require-test-source-env', "const f = require('../../src/nwsapi.js')").length,
    1,
  )
  assert.equal(
    lintSnippet('require-test-source-env', "import nwsapi from '../../../src/nwsapi.js'").length,
    1,
  )

  assert.equal(lintSnippet('no-crlf-unsafe-split', "text.split(/\\r?\\n/)").length, 0)
  assert.equal(lintSnippet('no-crlf-unsafe-split', "text.split('\\n')").length, 1)

  assert.equal(
    lintSnippet(
      ['no-powershell-expand', 'archive'].join('-'),
      "'[System.IO.Compression.ZipFile]::ExtractToDirectory($a, $b)'",
    ).length,
    0,
  )
  assert.equal(
    lintSnippet(
      ['no-powershell-expand', 'archive'].join('-'),
      `'${['Expand', 'Archive'].join(' ').replace(' ', '-')} -Path a.zip'`,
    ).length,
    1,
  )

  assert.equal(
    lintSnippet('no-short-powershell-timeout', "spawnSync('powershell', [], { timeout: 30000 })")
      .length,
    0,
  )
  assert.equal(
    lintSnippet('no-short-powershell-timeout', "spawnSync('powershell', [], { timeout: 5000 })")
      .length,
    1,
  )

  assert.equal(
    lintSnippet(
      'no-project-npmrc-as-globalconfig',
      "spawnSync('npm', ['--globalconfig', path.join(home, 'global.npmrc')])",
    ).length,
    0,
  )
  assert.equal(
    lintSnippet(
      'no-project-npmrc-as-globalconfig',
      "spawnSync('npm', ['--globalconfig', path.join(root, '.npmrc')])",
    ).length,
    1,
  )
  assert.equal(
    lintSnippet(
      'no-project-npmrc-as-globalconfig',
      "const env = { NPM_CONFIG_GLOBALCONFIG: '.npmrc' }",
    ).length,
    1,
  )

  assert.equal(
    lintSnippet('no-overlapping-quantified-regex', 'const re = /(?:a|b)+/').length,
    0,
  )
  assert.equal(
    lintSnippet('no-overlapping-quantified-regex', 'const re = /(?:-|--|[\\w-])+/').length,
    1,
  )
  assert.equal(
    lintSnippet(
      'no-overlapping-quantified-regex',
      "var id = '(?:-|--|' + '[\\\\w-])+'; var re = RegExp(id)",
    ).length,
    1,
  )
  assert.equal(
    lintSnippet('no-overlapping-quantified-regex', 'const re = /(a+)+/').length,
    1,
  )
})

test('structural repository validators detect layout, link, doc, manifest, workflow, residue, and commit regressions', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-check-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  assert.deepEqual(checkDirectoryLayout(['docs/releases.md', 'test/unit/types.test.mts']), [])
  assert.equal(checkDirectoryLayout(['docs/repo/guide.md']).length, 1)
  assert.equal(checkDirectoryLayout(['docs/development/ci-todo.md']).length, 1)

  mkdirSync(path.join(tmp, 'docs'), { recursive: true })
  writeFileSync(path.join(tmp, 'README.md'), '# Title\n\nSee [Guide](docs/guide.md#ok).\n')
  writeFileSync(path.join(tmp, 'docs/guide.md'), '# Guide\n\n## Ok\n')
  assert.deepEqual(checkMarkdownLinks(tmp, ['README.md']), [])
  writeFileSync(path.join(tmp, 'README.md'), 'See [Missing](docs/missing.md) and [Bad](docs/guide.md#nope).\n')
  assert.equal(checkMarkdownLinks(tmp, ['README.md']).length, 2)

  assert.deepEqual(checkCacheDefaultsDocs(REPO_ROOT), [])
  assert.deepEqual(checkVersionSync(REPO_ROOT), [])
  assert.deepEqual(checkPackageManifest(REPO_ROOT), [])
  assert.deepEqual(checkWorkflows(REPO_ROOT), [])

  writeFileSync(path.join(tmp, 'clean.txt'), 'hello world\n')
  assert.deepEqual(checkForbiddenResidue(tmp, ['clean.txt']), [])
  writeFileSync(path.join(tmp, 'dirty.txt'), `bad ${['wheel', 'house'].join('')}\n`)
  assert.equal(checkForbiddenResidue(tmp, ['dirty.txt']).length, 1)

  assert.deepEqual(
    checkCommitConventions({ subject: 'ci: add guardrails', gpgSignConfig: 'true' }),
    [],
  )
  assert.equal(
    checkCommitConventions({ subject: 'wip stuff', gpgSignConfig: 'false' }).length,
    2,
  )
})

test('coverage badge generator renders deterministic SVG and updates README.md', () => {
  assert.equal(percentBadgeColor(80), '#48bb78')
  assert.equal(percentBadgeColor(60), '#ed8936')
  assert.equal(percentBadgeColor(59), '#f56565')
  assert.equal(coverageBadgePercentage(99.6), 99)
  assert.equal(coverageBadgePercentage(100), 100)
  assert.ok(coverageBadgeSvg(100).includes('aria-label="Coverage: 100%"'))
  assert.ok(coverageBadgeSvg(undefined).includes('aria-label="Coverage: n/a"'))

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-badge-'))
  try {
    writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ repository: 'https://github.com/dperini/nwsapi.git' }),
    )
    writeFileSync(
      path.join(tmp, 'README.md'),
      '# NWSAPI\n\n![Coverage](https://img.shields.io/badge/coverage-90%25-green)\n',
    )
    const first = syncCoverageBadge({ repoRoot: tmp, pct: 100 })
    assert.equal(first.status, 'updated')
    const second = syncCoverageBadge({ repoRoot: tmp, pct: 100, check: true })
    assert.equal(second.status, 'current')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
