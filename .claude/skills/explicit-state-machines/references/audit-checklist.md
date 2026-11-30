# Implicit state machine audit checklist

Trace the state model without modifying source files first.

## Smells to scan for

- Scattered boolean flags (`isLoading`, `active`, `exact`) that must move
  together or represent mutually exclusive modes.
- Nullable or optional fields acting as implicit phase markers
  (`observer: T | null`, `engine?: T`) where presence implies a lifecycle step.
- Unbounded counters, status strings, or parallel maps whose valid combinations
  and ordering are enforced only by convention across callers.

## Read-only discovery steps

1. Read the owning module, its callers, and existing tests.
2. Trace every state mutation, branch guard, and phase boundary.
3. Enumerate legal states and compare them against the combinations allowed by
   current types, noting which impossible states are reachable.
4. Rank findings by bug risk, caller coupling, and concurrency or reset hazards.
5. Assign one recommendation per candidate before editing:
   - **convert** when illegal combinations cause real risk.
   - **convert lightly** when a small local union or helper clarifies an
     interface.
   - **leave alone** when a single flag or counter is genuinely independent.
