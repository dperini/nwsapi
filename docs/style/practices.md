# Code style practices

Write code and explanations that a junior developer can follow. Use full sentences, concrete names, and direct statements. Keep implementation details in code and explain constraints in comments only when they are not obvious from the implementation.

Use braces around every conditional and loop body. Put the body on separate lines, even when it contains one statement. `oxlint` enforces braces, and `oxfmt` formats the block. Keep function complexity at or below 15. Extract a named operation when it makes the function easier to understand, rather than moving conditions merely to satisfy the number.

Use two-space indentation, an 80-column target, single quotes, trailing commas, and no optional semicolons in authored code. Use type-only imports for types. Keep generated output formatting separate when a measured distribution requirement calls for different settings.

Pass an explicit working directory to subprocesses. Do not change the current process directory while other work may run in the same process. Keep distributed code readable and do not enable bundler minification.

Test observable behavior, structured results, and parsed syntax. Do not assert Markdown wording or search source text to prove implementation behavior. A stable heading or structural marker may have a local allowance with a reason. Avoid snapshots of complete documents or generated source files.

Create filesystem fixtures with `mkdtemp` beneath `os.tmpdir()`. Build native paths with `path.join` and resolve a root once before combining relative and absolute paths. A leading slash on Windows does not specify a drive. Use `path.basename` for native filenames, shared path helpers for portable comparisons, and `path.delimiter` for PATH lists. Keep URL paths and Git references separate from filesystem paths. Test platform-specific executable suffixes and arguments through injected adapters.

These practices are adapted from the repository shared code-style guide. Repository-specific exceptions and the imported lint rules are recorded in the repository's style configuration documentation.

Split authored modules above 500 lines along their responsibilities. The hard cap is 1,000 lines. A leading `max-file-lines: <category> — <reason>` comment can justify an indivisible file above the hard cap. It cannot exempt a file in the 501–1,000-line band. Generated output and vendored fixtures are outside this rule's scope.

## Repository style practices

Follow the [shared style practices](../style/practices.md) and
[comment practices](../style/comments.md). The [local configuration](configuration.md)
describes the imported rules and repository exceptions.

Run `pnpm format`, `pnpm lint`, and `pnpm run type:check` before submitting changes.
Formatting and linting share their file list in `scripts/lib/tooling-scope.mts`.
Generated JavaScript and upstream fixtures are excluded.

Use two spaces, single quotes, no semicolons, and regex literals for static
patterns. Lint checks correctness, suspicious code, imports, and TypeScript.
Use default imports for `node:path`, `node:crypto`, and `node:os`.

Package scripts use `scripts/run.mts` to share an OS-temporary Node compile cache
with child processes. Existing cache settings and opt-outs are preserved.
Coverage runs disable the cache for accurate measurements.
The launcher permits pnpm, aube, and direct Node runs. Other package managers
receive a pnpm command to run instead. Published package consumers are unaffected.

The runtime keeps older syntax and compiler conventions. The adapter uses inline
type imports so its build remains CommonJS. Extension property quotes prevent the
build from introducing object shorthand into ES5 output. Build tests enforce
these compatibility requirements.

Type assertions remain allowed while the runtime and host declarations are
incrementally typed. Promise checks remain enabled.

The repository also ignores files by default. `.gitignore` opts in maintained file types within source directories and names root metadata explicitly. Add an opt-in when introducing a new maintained file type or directory; generated output, dependencies, and scratch directories stay ignored.
