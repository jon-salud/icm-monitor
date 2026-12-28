# Contributing to icm-monitor

Thanks for your interest in contributing to `icm-monitor`!

## Principles
- **Zero runtime dependencies**: Use built-in Node.js modules (`node:http`, `node:fs`, `node:path`, `node:url`) and Python stdlib only.
- **Shape-agnostic**: Never hardcode domain-specific stage names or repository layouts. Express behavior via `icm-monitor.config.json`, frontmatter, or auto-discovery.
- **Backward compatible**: Keep `live-status.json` schema v1 and v2 working seamlessly.

## Running Checks
```bash
npm test
npm run test:python
npm run validate:examples
```
