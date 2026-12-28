import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, validateConfig } from "../src/config.mjs";
import { autoDiscoverConfig } from "../src/discover.mjs";
import { emitEvent } from "../src/emit.mjs";
import { renderStaticExportHtml } from "../src/export.mjs";
import { computeWaves, evaluateGraphState, normalizeStages, validateGraph } from "../src/graph.mjs";
import { collectIssuesReport, renderIssuesReportHtml, trimWords } from "../src/issues.mjs";
import { reconcileLiveStatus } from "../src/reconcile.mjs";
import { buildSnapshot } from "../src/snapshot.mjs";
import { parseVerdictText } from "../src/verdicts.mjs";

const examplesDir = new URL("../examples", import.meta.url).pathname;

test("graph: detects cycles and missing dependencies", () => {
  const cyc = normalizeStages([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }], "dag");
  assert.equal(validateGraph(cyc).ok, false);
  assert.match(validateGraph(cyc).errors.join(" "), /Cycle/);

  const missing = normalizeStages([{ id: "a", dependsOn: ["nope"] }], "dag");
  assert.equal(validateGraph(missing).ok, false);
});

test("graph: computes topological waves and ready/blocked stages", () => {
  const stages = normalizeStages(
    [
      { id: "spec", gate: true },
      { id: "backend", dependsOn: ["spec"] },
      { id: "frontend", dependsOn: ["spec"] },
      { id: "e2e", dependsOn: ["backend", "frontend"] },
    ],
    "dag"
  );
  const waves = computeWaves(stages);
  assert.equal(waves.length, 3);
  assert.deepEqual(waves[0].stageIds, ["spec"]);
  assert.deepEqual(waves[1].stageIds, ["backend", "frontend"]);
  assert.deepEqual(waves[2].stageIds, ["e2e"]);

  const st = evaluateGraphState(stages, {
    spec: { status: "pass" },
    backend: { status: "pass" },
    frontend: { status: "pending" },
    e2e: { status: "pending" },
  });
  assert.deepEqual(st.readyStages, ["frontend"]);
  assert.equal(st.blockedStages[0].id, "e2e");
  assert.deepEqual(st.blockedStages[0].waitingFor, ["frontend"]);
  assert.equal(st.isComplete, false);
});

test("verdicts: parses prefix, frontmatter, and json formats", () => {
  assert.equal(parseVerdictText("pass: looks good").status, "pass");
  assert.equal(parseVerdictText("fail: broken link").reason, "broken link");
  assert.equal(parseVerdictText("---\nstatus: warn\nreason: minor drift\n---\nbody", { format: "frontmatter" }).status, "warn");
  assert.equal(parseVerdictText('{"status":"pass"}', { format: "json" }).status, "pass");
});

test("discover & config: validates all 5 example shapes", () => {
  for (const name of ["single-root-linear", "multi-target-linear", "parallel-dag", "multi-pipeline", "live-only"]) {
    const cfg = loadConfig(join(examplesDir, name));
    const res = validateConfig(cfg);
    assert.equal(res.ok, true, `${name}: ${res.errors.join("; ")}`);
    const snap = buildSnapshot(cfg);
    assert.ok(snap.stages.length > 0, `${name}: expected stages`);
  }
});

test("discover: auto-discovers multi-target layout cleanly", () => {
  const cfg = autoDiscoverConfig(join(examplesDir, "multi-target-linear"));
  assert.equal(cfg.pipelines[0].targets.mode, "glob");
  assert.equal(cfg.pipelines[0].targets.baseDir, "features");
  assert.equal(cfg.targetLabel, "Feature");
});

test("discover: auto-discovers canonical icm-architect stages/<id>/output/check.md layout", () => {
  const dir = mkdtempSync(join(tmpdir(), "icm-arch-test-"));
  try {
    mkdirSync(join(dir, "stages", "01_research", "output"), { recursive: true });
    mkdirSync(join(dir, "stages", "02_script", "output"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "# Demo Pipeline\n");
    writeFileSync(join(dir, "stages", "01_research", "CONTEXT.md"), "# 01_research\n");
    writeFileSync(join(dir, "stages", "01_research", "output", "check.md"), "pass\n");
    writeFileSync(join(dir, "stages", "02_script", "CONTEXT.md"), "# 02_script\n");
    writeFileSync(join(dir, "stages", "02_script", "output", "check.md"), "fail: hook missing\n");

    const cfg = loadConfig(dir);
    assert.equal(cfg.pipelines[0].checks.pattern, "{stage}/output/check.md");
    const snap = buildSnapshot(cfg);
    assert.equal(snap.pipeline.stages["01_research"].status, "pass");
    assert.equal(snap.pipeline.stages["02_script"].status, "fail");
    assert.equal(snap.pipeline.stages["02_script"].reason, "hook missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: supports v1 slug/learnProposal aliases and generic terminal completion", () => {
  const stages = normalizeStages([{ id: "plan", gate: true }, { id: "ship", terminal: true }], "linear");
  const live = reconcileLiveStatus({
    pipeline: { checks: { pattern: "{stage}-check.md" } },
    stateDir: "/nonexistent",
    stages,
    stageStates: { plan: { status: "pass" }, ship: { status: "pass" } },
    graphState: evaluateGraphState(stages, { plan: { status: "pass" }, ship: { status: "pass" } }),
    rawLive: { schemaVersion: 1, slug: "demo", status: "paused", currentStage: "plan", learnProposal: { summary: "hi" } },
  });
  assert.equal(live.targetId, "demo");
  assert.equal(live.proposal.summary, "hi");
  assert.equal(live.status, "completed");
});

test("emit & export: writes atomic live-status.json and offline HTML snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "icm-mon-test-"));
  try {
    const file = join(dir, ".pipeline", "live-status.json");
    emitEvent({ file, action: "stage-start", stage: "build" });
    emitEvent({ file, action: "worker-start", worker: "Builder", stage: "build" });
    emitEvent({ file, action: "worker-done", worker: "Builder", status: "done" });
    emitEvent({ file, action: "stage-end", stage: "build", status: "pass" });
    const { state } = emitEvent({ file, action: "finish", status: "completed", message: "Shipped." });
    assert.equal(state.status, "completed");
    assert.equal(state.workersRun, 1);

    const cfg = loadConfig(dir);
    const snap = buildSnapshot(cfg);
    const html = renderStaticExportHtml(snap);
    assert.match(html, /id="icm-static-snapshot"/);
    assert.match(html, /Shipped\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issues: trims words, deduplicates, and renders HTML report", () => {
  assert.equal(trimWords("one two three four", 2), "one two...");
  const dir = mkdtempSync(join(tmpdir(), "icm-issues-"));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "issues-report.md"), "| Stage | Type | Target | Summary | Status |\n|---|---|---|---|---|\n| `build` | error | `app.js` | Fixed typo | fixed |\n");
    const items = collectIssuesReport({ stateDir: dir, targetId: "demo", live: { issues: [{ stage: "build", target: "app.js", summary: "Fixed typo", status: "fixed" }] } });
    assert.equal(items.length, 1);
    const html = renderIssuesReportHtml({ title: "Demo", pipelineId: "p1", targetId: "demo", issues: items });
    assert.match(html, /Fixed typo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
