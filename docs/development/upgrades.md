# Upgrade dependencies and shared tooling

Dependency upgrades, payload restoration, and product releases have different effects. Choose the operation that matches the intended change.

## Update dependencies

Use `pnpm run update` from the repository root. The shared updater applies dependency-age policy, reconciles shared pins and stable aliases, refreshes lockfiles, and runs the configured ecosystem updates. Read its help before running it because the command can affect more than JavaScript dependencies.

Keep manifest and lockfile changes together. Review changed versions, patches, and generated configuration. Preserve the dependency-age policy and immutable references. Do not work around a failed install by dropping an integrity check or changing a tool pin without evidence.

A baseline alias gives tooling an independent installed implementation. Updating it must not redirect product tests away from the current source. Follow the [test quality guidance](../testing/quality.md).

## Restore or refresh the shared payload

Use the tracked `scripts/setup/bootstrap.mts` entry point. Some repositories expose it through `pnpm run setup`; check the package scripts first. Read the bootstrap's help for the supported source and refresh options.

Restoring the selected payload repairs missing shared files. Adopting a different payload version changes the tooling used by the repository. Review that change separately from product dependency updates.

Edit shared files at their canonical the repository source. repository-owned settings belong in `.config/commands.json`. Read-only files under shared directories are installed outputs. Follow the source ownership rule.

## Verify the result

Run the affected build, test, lint, and configuration checks. Check the resolved tool versions and payload identity before declaring the upgrade complete. Preserve useful failure reports, and distinguish a completed local update from changes published to other repositories.

Publishing a new shared payload is a maintainer operation. Its release and propagation procedures belong in the repository `docs/`. Updating a repository does not authorize publishing or propagating changes to the rest of the repository.
