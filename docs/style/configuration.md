# Style configuration

Use the [repository practices](practices.md) for everyday commands and conventions.

The authoring settings in `.config/oxfmt.json` define the base formatter profile. The extension override preserves property quoting because these scripts retain their registration format. Distribution formatting stays in `.config/build.config.mts`, where the measured file-size choices are documented.

The base `oxlint` profile enforces curly braces and a complexity limit of 15. Complexity applies to every authored module, including the core compiler and legacy extension. The file-wide complexity exclusions have been removed.

## Custom rules

The following rules run through the repository's `nwsapi` plugin during `pnpm run check`.

| Local rule                          | Purpose                                                                       |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| `nwsapi/max-file-lines`             | Reports modules above 500 lines, with a 1,000-line hard cap.                  |
| `nwsapi/max-comment-block-lines`    | Reports oversized inline and documentation comments.                          |
| `nwsapi/no-comment-glob-star-slash` | Fixes escaped glob text that formatting could turn into a comment terminator. |
| `nwsapi/no-process-chdir`           | Requires explicit working directories outside tests.                          |
| `nwsapi/no-minified-bundler-output` | Rejects minification and bundled source-map output.                           |

The rules use the installed `oxlint` AST types with no external library dependencies. Standard local `oxlint-disable-next-line` comments remain available for a specific rule with a reason.

`nwsapi/no-map-async-callback` rejects discarded async map results for array literals and bindings initialized from array literals. Unknown receivers and reassigned bindings stay outside this syntax-based check. Awaited, returned, and assigned results remain valid.

`nwsapi/no-spawnsync-code-property` rejects `.code` and `['code']` on recognized `spawnSync` results. Node exposes the exit status as `.status`. The rule respects shadowed bindings and leaves reassigned values alone.

## Other rules reviewed

The source-content test rule is relevant, but enforcing it requires migrating the remaining document and source assertions. The shared practice prohibits new instances now. This pass does not claim that existing assertions are all migrated or that the prohibition is lint-enforced.

The audit does not replace the existing ES5 compatibility checks, runtime loop rule, selector tests, or package-layout checks. These enforce requirements specific to `nwsapi`.

The size rule enforces a hard-cap-only justification marker. Files between 501 and 1,000 lines must split even when marked. Both bands fail local lint. Generated outputs and vendored fixtures stay outside the authored tooling scope.
