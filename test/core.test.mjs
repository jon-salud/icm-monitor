import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, validateConfig } from "../src/config.mjs";
import { autoDiscoverConfig } from "../src/discover.mjs";
import { emitEvent } from "../src/emit.mjs";
import { renderStaticExportHtml } from "../src/export.mjs";
import { archiveRunSnapshot, buildHistoryEntry, readRunHistory, summarizeHistoryTrends } from "../src/history.mjs";
import { computeWaves, evaluateGraphState, normalizeStages, validateGraph } from "../src/graph.mjs";
import { collectIssuesReport, renderIssuesReportHtml, trimWords } from "../src/issues.mjs";
import { reconcileLiveStatus } from "../src/reconcile.mjs";
import { createMonitorServer } from "../src/server.mjs";
import { buildSnapshot } from "../src/snapshot.mjs";
import { parseVerdictText } from "../src/verdicts.mjs";
import { createTargetWatcher, dedupeWatchRoots, shouldIgnoreWatchPath } from "../src/watch.mjs";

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

test("reconcile: preserves summary.stageMetrics when top-level stageMetrics is absent", () => {
  const stages = normalizeStages(
    [{ id: "01_brief" }, { id: "04_audio" }, { id: "08_package", terminal: true }],
    "linear"
  );
  const stageStates = {
    "01_brief": { status: "pass" },
    "04_audio": { status: "pass" },
    "08_package": { status: "pass" },
  };
  const live = reconcileLiveStatus({
    pipeline: { checks: { pattern: "{stage}-check.md" } },
    stateDir: "/nonexistent",
    stages,
    stageStates,
    graphState: evaluateGraphState(stages, stageStates),
    rawLive: {
      version: 2,
      targetId: "demo",
      status: "running",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      pausedDurationSec: 20,
      summary: {
        outcome: "completed",
        totalDurationSec: 90,
        pausedDurationSec: 20,
        activeDurationSec: 70,
        stageMetrics: [
          { stage: "01_brief", status: "pass", durationSec: 12 },
          { stage: "04_audio", status: "pass", durationSec: 40 },
          { stage: "08_package", status: "pass", durationSec: 5 },
        ],
      },
    },
  });
  assert.equal(live.status, "completed");
  assert.equal(live.stageMetrics.length, 3);
  assert.deepEqual(
    live.summary.stageMetrics.map((m) => [m.stage, m.durationSec]),
    [
      ["01_brief", 12],
      ["04_audio", 40],
      ["08_package", 5],
    ]
  );
  assert.equal(live.summary.activeDurationSec, live.summary.totalDurationSec - live.summary.pausedDurationSec);
});

test("emit: records token breakdown, reviewTokens, and maxTokens into summary and history", () => {
  const dir = mkdtempSync(join(tmpdir(), "icm-emit-tokens-"));
  const file = join(dir, "live-status.json");
  try {
    emitEvent({ file, action: "stage-start", stage: "build", pipelineId: "demo", targetId: "t1" });
    emitEvent({
      file,
      action: "tokens",
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 500,
      reviewTokens: 250,
      maxTokens: 100000,
    });
    emitEvent({ file, action: "stage-end", stage: "build", status: "pass" });
    const out = emitEvent({ file, action: "finish", status: "completed", pipelineId: "demo", targetId: "t1" });
    assert.equal(out.state.summary.totalTokens, 2000);
    assert.deepEqual(out.state.summary.tokenBreakdown, { input: 1200, output: 300, cacheRead: 500 });
    assert.equal(out.state.summary.reviewTokens, 250);
    assert.equal(out.state.summary.maxTokens, 100000);
    const history = readRunHistory(dir, { pipelineId: "demo", targetId: "t1" });
    assert.equal(history.length, 1);
    assert.equal(history[0].totalTokens, 2000);
    assert.equal(history[0].uncachedTokens, 1500);
    assert.equal(history[0].reviewTokens, 250);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("history: archives snapshots, infers retries, computes cross-run trends, and integrates with emit/snapshot/export", () => {
  const dir = mkdtempSync(join(tmpdir(), "icm-history-test-"));
  try {
    const stateDir = join(dir, ".pipeline");
    mkdirSync(stateDir, { recursive: true });

    const run1 = {
      schemaVersion: 2,
      pipelineId: "explainer",
      targetId: "default",
      status: "completed",
      startedAt: "2026-12-29T10:00:00Z",
      finishedAt: "2026-12-29T10:05:00Z",
      workersRun: 3,
      workers: [
        { name: "script-writer", status: "done" },
        { name: "fixer-script-1", status: "done" },
      ],
      stageMetrics: [
        { stage: "research", status: "pass", durationSec: 120 },
        { stage: "script", status: "pass", durationSec: 180 },
      ],
      tokensSnapshot: {
        total: 100000,
        breakdown: { input: 30000, output: 10000, cacheRead: 60000 },
      },
    };
    const run2 = {
      schemaVersion: 2,
      pipelineId: "explainer",
      targetId: "default",
      status: "completed",
      startedAt: "2026-12-30T10:00:00Z",
      finishedAt: "2026-12-30T10:03:00Z",
      workersRun: 2,
      workers: [{ name: "script-writer", status: "done" }],
      stageMetrics: [
        { stage: "research", status: "pass", durationSec: 90 },
        { stage: "script", status: "pass", durationSec: 90 },
      ],
      tokensSnapshot: {
        total: 80000,
        breakdown: { input: 20000, output: 8000, cacheRead: 52000 },
      },
    };

    const entry1 = buildHistoryEntry(run1);
    assert.equal(entry1.activeDurationSec, 300);
    assert.equal(entry1.retryCount, 1);
    assert.equal(entry1.totalTokens, 100000);
    assert.equal(entry1.uncachedTokens, 40000);
    assert.deepEqual(entry1.stageDurations, { research: 120, script: 180 });

    archiveRunSnapshot(stateDir, run1);
    archiveRunSnapshot(stateDir, run1); // idempotent duplicate
    archiveRunSnapshot(stateDir, run2);

    const runs = readRunHistory(stateDir, { pipelineId: "explainer", targetId: "default" });
    assert.equal(runs.length, 2);
    assert.equal(runs[0].finishedAt, "2026-12-30T10:03:00Z");

    // P1: distinct runs finished in the exact same second do not overwrite each other
    const sameSecA = { ...run2, finishedAt: "2026-12-30T11:00:00Z", workersRun: 2 };
    const sameSecB = { ...run2, finishedAt: "2026-12-30T11:00:00Z", workersRun: 4 };
    archiveRunSnapshot(stateDir, sameSecA);
    archiveRunSnapshot(stateDir, sameSecB);
    const afterSameSec = readRunHistory(stateDir, { pipelineId: "explainer", targetId: "default" });
    assert.equal(afterSameSec.length, 4);

    // P2: pipelines sharing a stateDir are isolated by pipelineId
    archiveRunSnapshot(stateDir, { ...run2, pipelineId: "shortform", finishedAt: "2026-12-30T12:00:00Z" });
    assert.equal(readRunHistory(stateDir, { pipelineId: "shortform", targetId: "default" }).length, 1);
    assert.equal(readRunHistory(stateDir, { pipelineId: "explainer", targetId: "default" }).length, 4);

    const trends = summarizeHistoryTrends(runs);
    assert.equal(trends.count, 2);
    assert.equal(trends.hasTokens, true);
    assert.equal(trends.deltas.activeDurationSec, -120);
    assert.equal(trends.deltas.retryCount, -1);
    assert.equal(trends.deltas.totalTokens, -20000);
    assert.equal(trends.deltas.uncachedTokens, -12000);
    assert.equal(trends.averages.activeDurationSec, 240);

    // emit finish auto-archives under <stateDir>/history/
    const liveFile = join(stateDir, "live-status.json");
    emitEvent({ file: liveFile, action: "stage-start", stage: "build" });
    emitEvent({ file: liveFile, action: "stage-end", stage: "build", status: "pass" });
    const finished = emitEvent({ file: liveFile, action: "finish", status: "completed", message: "All good." });
    assert.ok(finished.archived && finished.archived.path.includes("history"));

    const cfg = loadConfig(dir);
    const snap = buildSnapshot(cfg);
    assert.equal(snap.history.length, 1);
    assert.equal(snap.history[0].pipelineId, "default");
    const html = renderStaticExportHtml(snap);
    assert.match(html, /history-panel/);
    assert.match(html, /"historyTrends"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test("watch: filters noisy paths, deduplicates roots, debounces bursts, and falls back on errors", async () => {
  assert.equal(shouldIgnoreWatchPath("live-status.json.tmp"), true);
  assert.equal(shouldIgnoreWatchPath("history/run-1.json"), false);
  assert.equal(shouldIgnoreWatchPath("node_modules/pkg/index.js"), true);
  assert.equal(shouldIgnoreWatchPath("stages/01_research/output/check.md"), false);
  assert.equal(shouldIgnoreWatchPath("live-status.json"), false);

  const dir = mkdtempSync(join(tmpdir(), "icm-watch-"));
  try {
    const sub = join(dir, ".pipeline");
    mkdirSync(sub, { recursive: true });
    assert.deepEqual(dedupeWatchRoots([dir, sub, join(dir, "missing")]), [dir]);

    // Debounce burst + ignore noisy files
    let listener = null;
    let fakeClosed = false;
    const fakeWatch = (_root, _opts, cb) => {
      listener = cb;
      const emitter = new EventEmitter();
      emitter.close = () => {
        fakeClosed = true;
      };
      return emitter;
    };
    let calls = 0;
    const w = createTargetWatcher({
      dirs: [dir],
      onChange: () => {
        calls++;
      },
      debounceMs: 30,
      pollIntervalMs: 500,
      watchFn: fakeWatch,
    });
    assert.equal(w.mode, "watch");
    listener("change", "live-status.json.tmp");
    listener("change", "node_modules/pkg/index.js");
    await delay(60);
    assert.equal(calls, 0);

    listener("change", "history/run.json");
    await delay(60);
    assert.equal(calls, 1);

    listener("change", "live-status.json");
    listener("rename", "live-status.json");
    listener("change", "01_research/output/check.md");
    await delay(60);
    assert.equal(calls, 2);
    w.close();
    assert.equal(fakeClosed, true);

    // Fallback when watchFn throws
    let fallbackReason = null;
    let pollCalls = 0;
    const wThrow = createTargetWatcher({
      dirs: [dir],
      onChange: () => {
        pollCalls++;
      },
      pollIntervalMs: 30,
      watchFn: () => {
        throw new Error("recursive unsupported");
      },
      onFallback: (err) => {
        fallbackReason = err.message;
      },
    });
    assert.equal(wThrow.mode, "poll");
    assert.match(fallbackReason, /recursive unsupported/);
    await delay(80);
    assert.ok(pollCalls >= 1);
    wThrow.close();

    // Fallback when watcher emits an error event
    let emitterRef = null;
    const wErr = createTargetWatcher({
      dirs: [dir],
      onChange: () => {},
      pollIntervalMs: 50,
      watchFn: () => {
        emitterRef = new EventEmitter();
        emitterRef.close = () => {};
        return emitterRef;
      },
    });
    assert.equal(wErr.mode, "watch");
    emitterRef.emit("error", new Error("ENOSPC"));
    assert.equal(wErr.mode, "poll");
    wErr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server: /api/events pushes live updates via fs.watch and polling fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "icm-sse-"));
  const stagesDir = join(dir, "stages", "01_research", "output");
  mkdirSync(stagesDir, { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), "# SSE Demo\n");
  writeFileSync(join(dir, "stages", "01_research", "CONTEXT.md"), "# 01_research\n");
  const checkFile = join(stagesDir, "check.md");
  const liveFile = join(dir, "stages", "live-status.json");

  const runSseCheck = async ({ watchFn }) => {
    const server = createMonitorServer({
      repoRoot: dir,
      port: 0,
      debounceMs: 30,
      pollIntervalMs: 50,
      ...(watchFn ? { watchFn } : {}),
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const events = [];
    let req = null;

    try {
      await new Promise((resolve, reject) => {
        req = http.get({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            buf += chunk;
            const parts = buf.split("\n\n");
            buf = parts.pop() || "";
            for (const part of parts) {
              const line = part.split("\n").find((l) => l.startsWith("data: "));
              if (line) {
                events.push(JSON.parse(line.slice(6)));
              }
            }
          });
          resolve();
        });
        req.on("error", (err) => {
          if (err.code !== "ECONNRESET") reject(err);
        });
      });

      const waitForEvent = async (predicate, timeoutMs = 2000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (events.some(predicate)) return;
          await delay(20);
        }
        throw new Error(`Timed out waiting for SSE event (got ${events.length} events)`);
      };

      await waitForEvent((e) => e.pipeline?.stages?.["01_research"]?.status === "pending");

      // Atomic live-status.json rename via emitEvent
      emitEvent({ file: liveFile, action: "stage-start", stage: "01_research" });
      await waitForEvent((e) => e.live?.currentStage === "01_research" || e.live?.status === "running");

      // Verdict file change
      writeFileSync(checkFile, "pass: verified\n");
      await waitForEvent((e) => e.pipeline?.stages?.["01_research"]?.status === "pass");
    } finally {
      req?.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };

  try {
    await runSseCheck({});
    // Reset and verify automatic fallback to polling when watch throws
    rmSync(checkFile, { force: true });
    rmSync(liveFile, { force: true });
    await runSseCheck({
      watchFn: () => {
        throw new Error("no recursive watch");
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ui export: includes SVG Bezier DAG overlay hooks and edge toggle", () => {
  const cfg = loadConfig(join(examplesDir, "parallel-dag"));
  const snap = buildSnapshot(cfg);
  const html = renderStaticExportHtml(snap);
  assert.match(html, /class:\s*"dag-edges"/);
  assert.match(html, /id="edge-toggle"/);
  assert.match(html, /function drawDagEdges\(\)/);
  assert.match(html, /ResizeObserver/);
  assert.match(html, /dag-arrow-/);
  const waveColBlock = html.match(/\.wave-col\s*\{[^}]*\}/)?.[0] || "";
  assert.doesNotMatch(waveColBlock, /z-index\s*:/);
});
