import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RuleTester } from 'oxlint/plugins-dev'
import { describe, expect, it, test } from 'vitest'
import noCrlfUnsafeSplit from '../../../.config/oxlint-plugin/rules/no-crlf-unsafe-split/index.mts'
import noOverlappingQuantifiedRegex from '../../../.config/oxlint-plugin/rules/no-overlapping-quantified-regex/index.mts'
import noPowershellExpandArchive from '../../../.config/oxlint-plugin/rules/no-powershell-expand-archive/index.mts'
import noProjectNpmrcAsGlobalconfig from '../../../.config/oxlint-plugin/rules/no-project-npmrc-as-globalconfig/index.mts'
import noShortPowershellTimeout from '../../../.config/oxlint-plugin/rules/no-short-powershell-timeout/index.mts'
import {
  checkBranchPinConsistency,
  checkForbiddenInlineCommands,
} from '../../../scripts/workflows/verify.mts'
import { checkMarkdownFileLinks } from '../../../scripts/docs/links/check.mts'
import {
  checkCacheDefaultsDocs,
  checkCommitConventions,
  checkDirectoryLayout,
  checkForbiddenResidue,
} from '../../../scripts/naming/guardrails.mts'
import { REPO_ROOT } from '../../../scripts/lib/paths.mts'

RuleTester.describe = describe as RuleTester.DescribeFn
RuleTester.it = it as RuleTester.ItFn

const ruleTester = new RuleTester()

ruleTester.run(
  'no-crlf-unsafe-split',
  noCrlfUnsafeSplit as Parameters<RuleTester['run']>[1],
  {
    valid: ['text.split(/\\r?\\n/)'],
    invalid: [
      {
        code: "text.split('\\n')",
        errors: [{ messageId: 'unsafeSplit' }],
      },
    ],
  },
)

ruleTester.run(
  ['no-powershell-expand', 'archive'].join('-'),
  noPowershellExpandArchive as Parameters<RuleTester['run']>[1],
  {
    valid: ["'[System.IO.Compression.ZipFile]::ExtractToDirectory($a, $b)'"],
    invalid: [
      {
        code: `'${['Expand', 'Archive'].join(' ').replace(' ', '-')} -Path a.zip'`,
        errors: [{ messageId: 'expandArchive' }],
      },
    ],
  },
)

ruleTester.run(
  'no-short-powershell-timeout',
  noShortPowershellTimeout as Parameters<RuleTester['run']>[1],
  {
    valid: ["spawnSync('powershell', [], { timeout: 30000 })"],
    invalid: [
      {
        code: "spawnSync('powershell', [], { timeout: 5000 })",
        errors: [{ messageId: 'shortTimeout' }],
      },
    ],
  },
)

ruleTester.run(
  'no-project-npmrc-as-globalconfig',
  noProjectNpmrcAsGlobalconfig as Parameters<RuleTester['run']>[1],
  {
    valid: [
      "spawnSync('npm', ['--globalconfig', path.join(home, 'global.npmrc')])",
    ],
    invalid: [
      {
        code: "spawnSync('npm', ['--globalconfig', path.join(root, '.npmrc')])",
        errors: [{ messageId: 'projectNpmrcGlobalconfig' }],
      },
      {
        code: "const env = { NPM_CONFIG_GLOBALCONFIG: '.npmrc' }",
        errors: [{ messageId: 'projectNpmrcGlobalconfig' }],
      },
    ],
  },
)

ruleTester.run(
  'no-overlapping-quantified-regex',
  noOverlappingQuantifiedRegex as Parameters<RuleTester['run']>[1],
  {
    valid: ['const re = /(?:a|b)+/'],
    invalid: [
      {
        code: 'const re = /(?:-|--|[\\w-])+/;',
        errors: [{ messageId: 'unsafeRegex' }],
      },
      {
        code: "var id = '(?:-|--|' + '[\\\\w-])+'; var re = RegExp(id);",
        errors: [{ messageId: 'unsafeRegex' }],
      },
      {
        code: 'const re = /(a+)+/;',
        errors: [{ messageId: 'unsafeRegex' }],
      },
    ],
  },
)

test('structural repository validators detect layout, link, workflow, residue, and commit regressions', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'nwsapi-v3-guardrails-'))
  t.onTestFinished(() => rmSync(tmp, { recursive: true, force: true }))

  expect(checkDirectoryLayout(['docs/development/agent-guidance.md'])).toEqual(
    [],
  )
  expect(checkDirectoryLayout(['docs/repo/guide.md']).length).toBe(1)
  expect(checkDirectoryLayout(['docs/ci-todo.md']).length).toBe(1)

  mkdirSync(path.join(tmp, 'docs'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'README.md'),
    '# Title\n\nSee [Guide](docs/guide.md#ok).\n',
  )
  writeFileSync(path.join(tmp, 'docs/guide.md'), '# Guide\n\n## Ok\n')
  expect(checkMarkdownFileLinks(tmp, 'README.md', null)).toEqual([])

  writeFileSync(
    path.join(tmp, 'README.md'),
    'See [Missing](docs/missing.md) and [Bad](docs/guide.md#nope).\n',
  )
  expect(checkMarkdownFileLinks(tmp, 'README.md', null).length).toBe(2)

  expect(checkCacheDefaultsDocs(REPO_ROOT)).toEqual([])

  writeFileSync(path.join(tmp, 'clean.txt'), 'hello world\n')
  expect(checkForbiddenResidue(tmp, ['clean.txt'])).toEqual([])
  writeFileSync(
    path.join(tmp, 'dirty.txt'),
    `bad ${['wheel', 'house'].join('')}\n`,
  )
  expect(checkForbiddenResidue(tmp, ['dirty.txt']).length).toBe(1)

  expect(
    checkCommitConventions({
      subject: 'ci: add guardrails',
      gpgSignConfig: 'true',
    }),
  ).toEqual([])
  expect(
    checkCommitConventions({ subject: 'wip stuff', gpgSignConfig: 'false' })
      .length,
  ).toBe(2)

  expect(() =>
    checkForbiddenInlineCommands('.github/workflows/ci.yml', {
      jobs: {
        test: {
          steps: [
            {
              run: `${['Expand', 'Archive'].join(' ').replace(' ', '-')} a.zip`,
            },
          ],
        },
      },
    }),
  ).toThrow()

  expect(() =>
    checkBranchPinConsistency(
      '.github/workflows/ci.yml',
      { on: { push: { branches: ['prerelease/3-blood'] } } },
      tmp,
    ),
  ).toThrow()
})
