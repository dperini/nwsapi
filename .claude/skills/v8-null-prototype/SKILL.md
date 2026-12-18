---
name: v8-null-prototype
description: >-
  Replace slow V8 dictionary-mode null-prototype allocations (`{ __proto__: null }`
  and `Object.create(null)`) with fast-mode patterns across `src/`, `scripts/`,
  and `test/`.
---

# V8 null-prototype objects

Follow [Optimizing objects with null prototypes](https://adventures.nodeland.dev/archive/optimizing-objects-with-null-prototypes/)
when creating prototype-free objects.

1. Read [fast null-prototype patterns](references/patterns.md) before replacing
   or adding a null-prototype object.
2. Replace `{ __proto__: null }` and `Object.create(null)` with
   `Object.setPrototypeOf(..., null)` or a null-protoed class on hot paths.
3. Run `pnpm run lint:check` and `pnpm run type:check` until
   `nwsapi/no-slow-null-prototype` reports zero findings.
