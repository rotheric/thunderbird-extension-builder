# Check the full reference UI

Build the production pages with `npm run build`. Provide Playwright and its Chromium and Firefox binaries externally. This check is optional and adds no XPI or package dependencies. With a global install of Playwright, from the repository root run

```sh
export NODE_PATH="$(npm root -g)"
node scripts/ui-preview/check.cjs
node scripts/ui-preview/check.cjs --firefox
```

Set `UI_BUILD` to an alternate Vite output directory if needed. Pass `--capture` to the Chromium command to replace the three catalogue screenshots. Review the PNGs before committing them. The screenshots use 1100 × 800 light mode with full-page capture.

Each run checks 14 states at 1100 × 800 in light mode and 360 × 800 in dark mode. It covers the welcome and model steps, six settings categories, expanded model forms, OAuth fields, missing mail access in the popup, and all four Space views. It exercises Enter, browser history, heading focus and in-memory draft restoration. Page errors, horizontal document overflow and serious or critical axe violations fail the run.

The extension pages run in an isolated browser context with synthetic search replies, no mail access and no provider. HTTP requests are intercepted locally. The check assumes all reference modules are installed. Update the journey when adapting it to a fork. Host chrome, actual permissions, model execution, native message display and assistive technology still need separate checks in Thunderbird.
