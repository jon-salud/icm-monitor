# icm-monitor

Zero-dependency live monitor, DAG wave visualizer, static HTML exporter, and CLI/Python emitter for any **Interpretable Context Methodology (ICM)** repository.

## Why

ICM repositories share a clean pattern: stage contracts, on-disk check verdicts, and optional live workflow events. `icm-monitor` works across **any** ICM pipeline shape:

1. **Single-root linear** (`.pipeline/<stage>-check.md`)
2. **Multi-target linear** (`courses/<id>/.pipeline/`, `features/<id>/.pipeline/`, etc.)
3. **Parallel / branching DAG** (`dependsOn` rendered as topological wave columns with hover/click dependency highlighting)
4. **Multi-pipeline monorepo** (multiple pipelines in one `icm-monitor.config.json`)
5. **Custom verdict formats** (`prefix`, YAML `frontmatter`, or `json`)
6. **Live-status-only** (dynamic stages inferred from `live-status.json`)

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

## Compatibility

Validated against [`RinDig/icm-architect`](https://github.com/RinDig/icm-architect) (ICM paper `arXiv:2603.16021`):

| Upstream Reference | Value |
| :--- | :--- |
| Repository | `https://github.com/RinDig/icm-architect` |
| Release / Tag | None published yet (tracks `main`) |
| Validated commit | `8bc2f56` (`8bc2f5610d3843b3ffa31a142effe6b6337fef3c`, `2026-10-24`, PR #15) |
| Entry file convention | `AGENTS.md` (with optional `@AGENTS.md` / `@./AGENTS.md` pointers) |
| Stage verdict format | First line `pass` or `fail: <why>` (matches default `prefix` parser) |
| Canonical pipeline layout | `stages/<NN_name>/output/check.md` (auto-discovered by Probe 3) |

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

## License

MIT
