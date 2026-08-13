# Contributing to LifeProgress

Thank you for your interest in contributing! Bug reports, feature ideas, and pull requests are all welcome.

## Project Overview

LifeProgress is an Electron desktop app that screenshots your screen every 20 seconds and sends it to GLM/Qwen cloud vision models for AI analysis — building a complete activity timeline, daily summaries, diaries, and a natural-language Q&A layer.

## Getting Started

**Requirements**: Node.js 18+

```bash
# Install dependencies
npm install

# Run the app (first launch shows the setup wizard)
npm start
```

## Running Tests

The project ships a self-verifying test suite (no external test framework — every script is a Node check):

```bash
npm test
```

This runs 8 verification scripts covering: config-constants sync, date-utils sync, CSS category sync, SRI hashes, vendored-file checksums, IPC whitelist sync, audit-restore behavior, and directory health.

## Code Structure

```
src/
├── main.js               Electron main process (IPC + tray + timers + scheduler)
├── main-state.js         Shared runtime state (single source of truth)
├── config.js             Config: providers / constants / getters
├── glm.js                AI API client (GLM / Qwen / custom)
├── engine.js             Service barrel export
├── preload.js            IPC security bridge (200-command whitelist)
├── renderer.html/.css    Frontend UI + styles
├── renderer/             Frontend logic modules by domain
├── handlers/             IPC handler modules (factory + ctx-injected)
├── scripts/              Verify / audit scripts (npm test)
└── services/             Business logic (summary / analytics / export / backup / ...)
```

Key conventions:

- **IPC whitelist**: every new IPC command must be added to the `CMD_WHITELIST` in `src/preload.js` — it is the single choke point.
- **Handler pattern**: new handlers are thin routes using a factory + injected `ctx`; business logic goes into `services/`.
- **CSS colors**: hardcoded colors must be defined as CSS variables in `:root`.
- **Vendored files**: `vendor/` files are pinned by SHA-256 in `src/scripts/verify-vendor-checksum.js`. Do not edit them casually.

## Submitting Changes

1. Fork the repo and create a feature branch.
2. Make your change, keeping it focused on the task at hand.
3. Run `npm test` — it must pass.
4. Open a pull request with a clear description of the change and why it is needed.

## Commit Messages

Follow conventional style: `type: short summary`. Examples: `feat: add scheduled export`, `fix: resolve tray quit guard`, `docs: update architecture diagram`.

## Security

This app handles screenshots of your own screen and sends them to cloud vision models. Privacy is a core concern:

- Never hardcode API keys, paths, or credentials.
- If you add features that send data to the cloud, respect the existing privacy-exclusion mechanisms (process / keyword / PII exclusion lists).
- Report security issues privately via the repository's Security tab rather than in public issues.

## License

By contributing, you agree that your contributions are licensed under the [AGPL-3.0](LICENSE).
