---
name: explicit-state-machines
description: >-
  Audit implicit state machines across flags, nullable phase markers, and
  multi-step lifecycles, then refactor them into explicit discriminated unions
  or transition tables without breaking public contracts.
---

# Explicit state machines

Separate read-only discovery from conversion so illegal states and external
contracts are mapped before changing code.

1. Run a read-only audit using [audit checklist](references/audit-checklist.md)
   to map legal states, impossible combinations, and one recommendation per
   candidate (_convert_, _convert lightly_, or _leave alone_).
2. Execute approved refactors using
   [conversion playbook](references/conversion-playbook.md), pinning observable
   behavior with tests before changing types or control flow.
3. Verify affected unit tests, type checks, and lint pass with public contracts
   unchanged.
