# Linting and static checks

Run the repository checks from the checkout root:

```sh
npm run lint
```

`npm run lint` runs ESLint (including custom AST rules for `src/nwsapi.js`,
`src/modules/*.js`, `scripts/`, `test/`, and `bench/`), strict TypeScript
typechecking (`npm run typecheck`), and structural repository invariant checks
(`npm run check`).
