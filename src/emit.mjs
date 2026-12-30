/**
 * Atomic live-status.json emitter for shell scripts, CI jobs, or any language via `icm-monitor emit`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { archiveRunSnapshot } from "./history.mjs";

function nowIso() {
  return new Date().toISOString();
}

function readState(filePath, defaults = {}) {
  if (existsSync(filePath)) {
    try {
      return JSON.parse(readFileSync(filePath, "utf8"));
    } catch {}
  }
  const now = nowIso();
  return {
    schemaVersion: 2,
    pipelineId: defaults.pipelineId || "default",
    targetId: defaults.targetId || "default",
    status: "running",
    currentStage: null,
    activeStages: [],
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    pausedAt: null,
    pausedDurationSec: 0,
    workersRun: 0,
    message: "Initializing pipeline...",
    workers: [],
    stageMetrics: [],
    events: [],
    issues: [],
    proposal: null,
    summary: null,
  };
}

function writeAtomic(filePath, state) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  state.updatedAt = nowIso();
  const tmp = `${abs}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, abs);
  return abs;
}

function elapsedSec(startIso, endIso) {
  const s = Date.parse(startIso || "");
  const e = Date.parse(endIso || "");
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 0;
  return Math.max(0, Math.round((e - s) / 1000));
}

function toNonNegInt(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

function applyTokenOptions(state, opts = {}) {
  const input = toNonNegInt(opts.inputTokens);
  const output = toNonNegInt(opts.outputTokens);
  const cacheRead = toNonNegInt(opts.cacheReadTokens);
  const explicitTotal = toNonNegInt(opts.tokens);
  const hasBreakdown = input !== null || output !== null || cacheRead !== null;
  if (explicitTotal !== null || hasBreakdown) {
    const breakdown = hasBreakdown
      ? { input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0 }
      : (state.tokensSnapshot?.breakdown || null);
    const total = explicitTotal !== null
      ? explicitTotal
      : (breakdown ? breakdown.input + breakdown.output + breakdown.cacheRead : 0);
    state.tokensSnapshot = { total, breakdown };
  }
  const reviewTokens = toNonNegInt(opts.reviewTokens);
  if (reviewTokens !== null) state.reviewTokens = reviewTokens;
  const maxTokens = toNonNegInt(opts.maxTokens);
  if (maxTokens !== null) state.maxTokens = maxTokens;
}

export function emitEvent({
  file,
  action,
  stage = "",
  worker = "",
  status = "",
  message = "",
  severity = "error",
  target = "",
  pipelineId = "default",
  targetId = "default",
  tokens = null,
  inputTokens = null,
  outputTokens = null,
  cacheReadTokens = null,
  reviewTokens = null,
  maxTokens = null,
}) {
  const abs = resolve(file);
  const state = readState(abs, { pipelineId, targetId });
  const now = nowIso();
  state.schemaVersion = 2;
  if (!state.activeStages) state.activeStages = [];
  if (!state.workers) state.workers = [];
  if (!state.stageMetrics) state.stageMetrics = [];
  if (!state.events) state.events = [];
  if (!state.issues) state.issues = [];
  applyTokenOptions(state, { tokens, inputTokens, outputTokens, cacheReadTokens, reviewTokens, maxTokens });

  switch (action) {
    case "stage-start": {
      if (!stage) throw new Error("--stage is required for stage-start");
      state.status = "running";
      state.currentStage = stage;
      state.pausedAt = null;
      if (!state.activeStages.includes(stage)) state.activeStages.push(stage);
      state.stageMetrics = state.stageMetrics.filter((m) => m.stage !== stage);
      state.stageMetrics.push({ stage, status: "running", startedAt: now, endedAt: null, durationSec: null });
      const msg = message || `Starting ${stage}`;
      state.message = msg;
      state.events.push({ at: now, stage, message: msg });
      break;
    }
    case "stage-end": {
      if (!stage) throw new Error("--stage is required for stage-end");
      const finalStatus = status || "pass";
      state.activeStages = state.activeStages.filter((s) => s !== stage);
      const metric = state.stageMetrics.find((m) => m.stage === stage);
      if (metric) {
        metric.status = finalStatus;
        metric.endedAt = now;
        metric.durationSec = elapsedSec(metric.startedAt, now);
      } else {
        state.stageMetrics.push({ stage, status: finalStatus, startedAt: now, endedAt: now, durationSec: 0 });
      }
      const msg = message || `${stage}: ${finalStatus}`;
      state.message = msg;
      state.events.push({ at: now, stage, message: msg });
      break;
    }
    case "worker-start": {
      if (!worker) throw new Error("--worker is required for worker-start");
      state.workersRun = Number(state.workersRun || 0) + 1;
      state.workers = state.workers.filter((w) => w.name !== worker);
      state.workers.push({ name: worker, stage: stage || state.currentStage || "", status: "running", startedAt: now });
      break;
    }
    case "worker-done": {
      if (!worker) throw new Error("--worker is required for worker-done");
      const w = state.workers.find((item) => item.name === worker);
      if (w) {
        w.status = status || "done";
        w.endedAt = now;
      }
      break;
    }
    case "issue": {
      if (!message) throw new Error("--message is required for issue");
      state.issues.push({
        stage: stage || state.currentStage || "pipeline",
        severity,
        target,
        summary: message,
        status: status || "fixed",
      });
      break;
    }
    case "event": {
      if (!message) throw new Error("--message is required for event");
      if (status) state.status = status;
      if (stage) state.currentStage = stage;
      state.message = message;
      state.events.push({ at: now, stage: stage || state.currentStage || "", message });
      break;
    }
    case "tokens": {
      if (state.tokensSnapshot == null && state.reviewTokens == null && state.maxTokens == null) {
        throw new Error("At least one token option is required for tokens action");
      }
      break;
    }
    case "finish": {
      const outcome = status || "completed";
      state.status = outcome;
      state.activeStages = [];
      state.finishedAt = now;
      const msg = message || `Pipeline ${outcome}.`;
      state.message = msg;
      state.events.push({ at: now, stage: stage || state.currentStage || "", message: msg });
      const totalSec = elapsedSec(state.startedAt, now);
      const pausedSec = Number(state.pausedDurationSec || 0);
      state.summary = {
        outcome,
        totalDurationSec: totalSec,
        pausedDurationSec: pausedSec,
        activeDurationSec: Math.max(0, totalSec - pausedSec),
        completedStagesCount: state.stageMetrics.filter((m) => ["pass", "warn", "prior", "skipped"].includes(m.status)).length,
        totalStages: state.stageMetrics.length,
        workersRun: Number(state.workersRun || 0),
        totalTokens: state.tokensSnapshot?.total ?? null,
        tokenBreakdown: state.tokensSnapshot?.breakdown ?? null,
        reviewTokens: state.reviewTokens ?? null,
        maxTokens: state.maxTokens ?? null,
        issuesFixedCount: state.issues.filter((i) => i.status === "fixed").length,
        nextAction: msg,
        stageMetrics: state.stageMetrics,
      };
      break;
    }
    default:
      throw new Error(`Unknown emit action "${action}". Expected: stage-start, stage-end, worker-start, worker-done, issue, event, tokens, finish.`);
  }

  state.events = state.events.slice(-40);
  writeAtomic(abs, state);
  let archived = null;
  if (action === "finish") {
    try {
      archived = archiveRunSnapshot(dirname(abs), state, {
        pipelineId: state.pipelineId || pipelineId,
        targetId: state.targetId || targetId,
      });
    } catch {}
  }
  return { path: abs, state, archived };
}
