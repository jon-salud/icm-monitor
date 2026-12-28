# icm-monitor

Zero-dependency live monitor, DAG wave visualizer, static HTML exporter, and CLI/Python emitter for any **Interpretable Context Methodology (ICM)** repository.

> **New to ICM?** Start with [**RinDig/icm-architect**](https://github.com/RinDig/icm-architect), the open-source agent skill that designs any process, idea, or repo into a clean ICM workspace (folder structure as agent architecture, plain Markdown state, and the cold-walk test). Once your workspace is built with `icm-architect`, point `icm-monitor` at it for zero-config live observability.

## Screenshots

### Parallel DAG Wave View (Dark Mode)
![icm-monitor parallel DAG wave view in dark mode](docs/screenshots/dag-wave-dark.png)

### Dependency Highlighting (Light Mode)
Click or hover any stage card to highlight upstream dependencies in blue and downstream dependents in amber:
![icm-monitor dependency highlighting in light mode](docs/screenshots/dag-wave-light.png)

### Run Summary Modal (Dynamic / Linear Runs)
![icm-monitor run summary modal on a completed run](docs/screenshots/linear-summary-dark.png)

## Why

ICM repositories share a clean pattern: stage contracts, on-disk check verdicts, and optional live workflow events. `icm-monitor` works across **any** ICM pipeline shape:

1. **Canonical `icm-architect` Pipeline** (`stages/<NN_name>/output/check.md`)
2. **Single-root linear** (`.pipeline/<stage>-check.md`)
3. **Multi-target linear** (`courses/<id>/.pipeline/`, `features/<id>/.pipeline/`, etc.)
4. **Parallel / branching DAG** (`dependsOn` rendered as topological wave columns with hover/click dependency highlighting)
5. **Multi-pipeline monorepo** (multiple pipelines in one `icm-monitor.config.json`)
6. **Custom verdict formats** (`prefix`, YAML `frontmatter`, or `json`)
7. **Live-status-only** (dynamic stages inferred from `live-status.json`)

## Quickstart

Zero config (auto-discovers your repo shape):

```bash
node bin/icm-monitor.mjs --root /path/to/your-icm-repo
```

Generate a starter `icm-monitor.config.json`:

```bash
icm-monitor init --root .
```

Validate config, DAG acyclicity, and dependencies (CI-friendly exit codes):

```bash
icm-monitor validate --root .
```

Export a standalone offline HTML snapshot of a run:

```bash
icm-monitor --root . --target my-feature --export reports/run-snapshot.html
```

## Emit Live Events from Any Language (CLI)

```bash
icm-monitor emit stage-start --file .pipeline/live-status.json --stage build
icm-monitor emit worker-start --file .pipeline/live-status.json --worker "Backend Builder" --stage build
icm-monitor emit worker-done --file .pipeline/live-status.json --worker "Backend Builder" --status done
icm-monitor emit stage-end --file .pipeline/live-status.json --stage build --status pass
icm-monitor emit finish --file .pipeline/live-status.json --status completed --message "All checks passed."
```

## Python Emitter (Zero Dependencies)

```python
from icm_monitor import StatusEmitter, ensure_monitor_running

ensure_monitor_running(repo_root=".", pipeline_id="default", target_id="my-feature")
emitter = StatusEmitter(status_path=".pipeline/live-status.json", target_id="my-feature")
emitter.stage_start("spec")
emitter.stage_end("spec", "pass")
emitter.event("Done!", status="completed")
```

## Optional Token Usage Display

Token metrics are completely optional so pipelines on runtimes or models without token reporting stay clean. When `live-status.json` includes token data (either inside `summary` or at the top level via `tokensSnapshot`, `reviewTokens`, and `maxTokens`, as emitted by Antigravity), `icm-monitor` automatically displays:
- A live **Tokens** KPI in the status banner (with uncached count and `In / Out / Cache read` hover tooltip when `breakdown` is present).
- Full **Total tokens**, **Review tokens / budget**, and uncached vs. cache-read breakdown inside the **Run Summary** modal, including on in-progress or paused runs where `summary` is still `null`.

When token fields are omitted, both the banner KPI and Summary modal token rows stay hidden.

## Built For `RinDig/icm-architect`

If you want to adopt ICM in a new or existing repo, check out [**RinDig/icm-architect**](https://github.com/RinDig/icm-architect). It turns messy folders or plain-English workflows into clean, auditable, agent-ready ICM workspaces using plain Markdown and folder structure as control flow.

### Compatibility Matrix

Validated against [`RinDig/icm-architect`](https://github.com/RinDig/icm-architect) (ICM paper `arXiv:2603.16021`):

| Upstream Reference | Value |
| :--- | :--- |
| Repository | `https://github.com/RinDig/icm-architect` |
| Release / Tag | None published yet (tracks `main`) |
| Validated commit | `8bc2f56` (`8bc2f5610d3843b3ffa31a142effe6b6337fef3c`, `2026-10-24`, PR #15) |
| Entry file convention | `AGENTS.md` (with optional `@AGENTS.md` / `@./AGENTS.md` pointers) |
| Stage verdict format | First line `pass` or `fail: <why>` (matches default `prefix` parser) |
| Canonical pipeline layout | `stages/<NN_name>/output/check.md` (auto-discovered via Probe 3) |

> Because `RinDig/icm-architect` does not yet publish versioned releases, future upstream changes may introduce breaking layout or verdict conventions. If your workspace diverges from the defaults above, declare custom `stagesDir`, `targets`, and `checks.pattern` in `icm-monitor.config.json`.

### What's Covered vs. Out of Scope
- **Supported:** Form 1 **Pipeline** (canonical `stages/<NN_name>/output/check.md` and `.pipeline/<stage>-check.md` / `.icm/` layouts), multi-target pipelines, branching DAGs, and live-status-only workflows.
- **Out of scope (for v1):** Non-pipeline `icm-architect` forms (Record libraries, Knowledge bundles, Context maps, System maps) which have no sequential execution runs or stage checks.

## Examples

Runnable fixtures live in `examples/`:
- `examples/single-root-linear`
- `examples/multi-target-linear`
- `examples/parallel-dag`
- `examples/multi-pipeline`
- `examples/live-only`

Try one:

```bash
node bin/icm-monitor.mjs --root examples/parallel-dag --no-open
```

## Community & License

- [Contributing](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [MIT License](LICENSE)
