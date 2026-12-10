# Controlled state-machine conversion playbook

Execute approved conversions in small, verifiable steps.

## Conversion sequence

1. Pin current observable behavior with focused tests before refactoring types
   or control flow.
2. Model legal states and phase-specific payloads with explicit discriminated
   unions (`kind` tags in TypeScript, `enum` variants in Rust) or transition
   tables so illegal combinations cannot be constructed.
3. Keep external API contracts, serialized values, and public types stable at
   module boundaries unless an explicit migration is approved.
4. Separate pinning tests from conversion commits when practical so behavior
   preservation stays easy to review.

## Guardrails

- Do not opportunistically rename persisted, wire, or public state values while
  refactoring internal representation.
- Do not skip pinning tests before changing lifecycle code.
- Do not add state-machine boilerplate where a single independent boolean or
  orthogonal option is already clear and safe.
