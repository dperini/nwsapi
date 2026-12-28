# Fast V8 null-prototype patterns

Reference for Matteo Collina's
[Optimizing objects with null prototypes](https://adventures.nodeland.dev/archive/optimizing-objects-with-null-prototypes/).

## Why `{ __proto__: null }` and `Object.create(null)` are slow

- V8 allocates `{ __proto__: null }` and `Object.create(null)` in permanent
  dictionary mode instead of fast-property hidden classes.
- Creation takes roughly `500ns` to `1500ns`, and every property read or write
  goes through hash-table lookups without fast inline caches.

## Pattern selection

- **Option bags, config objects, return shapes**: use
  `Object.setPrototypeOf({ ... }, null)` to keep null-prototype safety and V8
  fast mode; preserve TypeScript types with annotations or `as` / `satisfies`.
- **Repeated instances on hot paths**: use
  `class Bag { ... }; Object.setPrototypeOf(Bag.prototype, null)` for fast
  allocation and fast inline-cached property access.
- **Fixed own properties**: use a plain object literal `{ a, b }` when callers
  only inspect own properties.
- **Dynamic-key lookup tables**: use `Object.setPrototypeOf({}, null)` and
  annotate with `Record<...>` instead of `Object.create(null)`.

## Lint enforcement

- `nwsapi/no-slow-null-prototype` enforces fast null-prototype creation
  globally as an error across `src/`, `scripts/`, and `test/`.
