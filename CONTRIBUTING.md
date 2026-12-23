# Contributing to Linc

## Issues

Describe what happened or what you want to change and why. For bugs, include your Linc version, relevant errors, and reproduction steps if available. Remove credentials and private data from anything you share.

## Pull requests

Explain what changed and why. If you use a coding agent, review its changes yourself and start it from the repo root so it can read [AGENTS.md](AGENTS.md).

For code changes, run:

```bash
npm run check
./test.sh
```

Maintainers add changelog entries. If a feature can be an [extension](packages/coding-agent/docs/extensions.md), prefer that over expanding the core. If you're adding a model provider, see the [provider checklist](.pi/skills/add-llm-provider.md).
