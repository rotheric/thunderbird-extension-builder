# Check the full reference UI

Build the production pages with `npm run build`. Provide Playwright and its Chromium and Firefox binaries externally. This check is optional and adds no XPI or package dependencies. With a global install of Playwright, from the repository root run

```sh
export NODE_PATH="$(npm root -g)"
node scripts/ui-preview/check.cjs
node scripts/ui-preview/check.cjs --firefox
```

Set `UI_BUILD` to an alternate Vite output directory if needed. Pass `--capture` to the Chromium command to replace the three catalogue screenshots. Review the PNGs before committing them. The screenshots use 1100 × 800 light mode with full-page capture.

Each run checks 16 states at 1100 × 800 in light mode and 360 × 800 in dark mode. It covers the welcome and model steps, six settings categories, expanded model forms, OAuth fields, missing mail access and missing models in the popup, expanded Filter, and all four Space views. It exercises Enter, browser history, heading focus and in-memory draft restoration. Page errors, horizontal document overflow and serious or critical axe violations fail the run.

The extension pages run in an isolated browser context with synthetic search replies, no mail access and no provider. HTTP requests are intercepted locally. The check assumes all reference modules are installed. Update the journey when adapting it to a fork. Host chrome, actual permissions, model execution, native message display and assistive technology still need separate checks in Thunderbird.

## Smaller forks

Run `node scripts/ui-preview/forks.mjs` after installing project dependencies in a complete checkout. It builds five smaller configurations in disposable copies, runs the TypeScript and XPI checks and verifies that the page title reflects the fork name. It does not install or publish them. See the [examples](../../examples/README.md) for the corresponding settings. These are build checks. Use the browser check above for the full interactive example and the repository's removal matrix for full tests after each single-module removal.
