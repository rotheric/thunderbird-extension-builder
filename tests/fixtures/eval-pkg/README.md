# eval-pkg fixture

`evalpkg/` is copied to `<tmp>/node_modules/evalpkg` and bundled by a real Vite build
(see `tests/build/helpers.ts`, `buildEvalFixture`). It exists so the eval-allowlist seeds
exercise the module attribution of the real bundler output instead of hand-written markers.
Directory `evalpkg/` is not named `node_modules` here because `.gitignore` ignores that name.
