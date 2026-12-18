import { readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { selectorApiCoverage } from '../check/selector-api-coverage.mts'
import { runHelpOnlyCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { isMainModule } from '../lib/run-node.mts'

export function runSelectorApiCheck(root = REPO_ROOT) {
  const result = selectorApiCoverage(
    readFileSync(path.join(root, 'docs/repo/selector/api.md'), 'utf8'),
    readFileSync(path.join(root, 'rust/dom/README.md'), 'utf8'),
  )
  console.log(
    `Selector API inventory: ${result.rustBacked}/${result.total} have a Rust route (${result.percentage.toFixed(1)}%; ${result.direct} direct Rust, ${result.bridge} bridge, ${result.javascript} JS-only, ${result.reserved} reserved).`,
  )
  return result
}

if (isMainModule(import.meta.url)) {
  if (
    !runHelpOnlyCli(
      'selector-api:check',
      process.argv.slice(2),
      message`Verify Rust selector API coverage table against docs/repo/selector/api.md.`,
    )
  ) {
    runSelectorApiCheck()
  }
}
