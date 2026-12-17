# Thunderbird Agent Skeleton

Skeleton for building AI-agent Thunderbird MailExtensions: one standalone MV3 XPI, no native companion.

A working reference extension with five removable modules (agent chat, prompt filter, automatic classification, semantic search,
inbox briefing). Coding agents start with [AGENTS.md](AGENTS.md).

- Start with [guided setup](docs/setup.md), then open the Space. Use Settings for [models, automation and data](docs/preferences.md).
- To build your own extension, choose an [example configuration](examples/README.md#choose-a-starting-point) and [customize its interface](docs/customization.md#shape-the-user-interface).
- [Browse screenshots](docs/ui-catalog.md) or [run the browser checks](scripts/ui-preview/README.md).
- Install: the release XPI is committed as `dist/<name>-<version>.xpi`; see the [install instructions](docs/build-and-distribution.md#install-from-file)
  (and the [release procedure](docs/build-and-distribution.md#release) for rebuilding it byte for byte).
- The [compatibility record](docs/compatibility.md): the target Thunderbird version and what was verified in a real Thunderbird;
  the [manual checklist](docs/manual-verification.md) is what a person still runs on a release.

```
npm ci && npm run typecheck && npm test && npm run build && npm run package
```

License: MIT.
