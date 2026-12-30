/**
 * Run history archive and cross-run comparison helpers for icm-monitor.
 * Persists compact run summaries under `<stateDir>/history/<runId>.json`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const RETRY_WORKER_RE = /(?:^fixer-|-fix-|-retry-|\bretry\b)/i;

function safeSlug(value, fallback = "run") {
  const cleaned = String(value || "")
    .trim()
    .replace(/[:.]/g, "-")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || fallback;
}

function toFiniteNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function inferRetryCount(state, summary) {
  const explicit = toFiniteNumber(summary?.retryCount ?? state?.retryCount);
  if (explicit !== null) return Math.max(0, Math.round(explicit));

  let retries = 0;
  const metrics = Array.isArray(summary?.stageMetrics)
    ? summary.stageMetrics
    : Array.isArray(state?.stageMetrics)
      ? state.stageMetrics
      : [];
  for (const m of metrics) {
    const r = toFiniteNumber(m?.retries);
    if (r !== null && r > 0) retries += Math.round(r);
  }

  const workers = Array.isArray(state?.workers)
    ? state.workers
    : Array.isArray(state?.activeWorkers)
      ? state.activeWorkers
      : [];
  for (const w of workers) {
    const name = typeof w === "string" ? w : w?.name || w?.role || "";
    if (RETRY_WORKER_RE.test(name)) retries += 1;
  }
  return retries;
}

function extractStageDurations(state, summary) {
  const out = {};
  const metrics = Array.isArray(summary?.stageMetrics)
    ? summary.stageMetrics
    : Array.isArray(state?.stageMetrics)
      ? state.stageMetrics
      : [];
  for (const m of metrics) {
    if (!m?.stage) continue;
    const dur = toFiniteNumber(m.durationSec);
    if (dur !== null) out[m.stage] = Math.max(0, Math.round(dur));
  }
  return out;
}

function extractTokenStats(state, summary) {
  const totalTokens = toFiniteNumber(summary?.totalTokens ?? state?.tokensSnapshot?.total);
  const reviewTokens = toFiniteNumber(summary?.reviewTokens ?? state?.reviewTokens);
  const tb = summary?.tokenBreakdown || state?.tokensSnapshot?.breakdown || null;
  let uncachedTokens = null;
  if (tb && (tb.input != null || tb.output != null || tb.cacheRead != null)) {
    uncachedTokens = Math.max(0, Math.round((toFiniteNumber(tb.input) || 0) + (toFiniteNumber(tb.output) || 0)));
  }
  return {
    totalTokens: totalTokens !== null ? Math.max(0, Math.round(totalTokens)) : null,
    uncachedTokens,
    reviewTokens: reviewTokens !== null ? Math.max(0, Math.round(reviewTokens)) : null,
  };
}

export function buildHistoryEntry(state, { pipelineId = "", targetId = "" } = {}) {
  if (!state || typeof state !== "object") {
    throw new Error("Cannot build history entry from empty state.");
  }
  const summary = state.summary && typeof state.summary === "object" ? state.summary : null;
  const startedAt = state.startedAt || null;
  const finishedAt = state.finishedAt || state.updatedAt || new Date().toISOString();
  const outcome = summary?.outcome || state.status || "completed";

  let totalDurationSec = toFiniteNumber(summary?.totalDurationSec);
  if (totalDurationSec === null && startedAt && finishedAt) {
    const s = Date.parse(startedAt);
    const e = Date.parse(finishedAt);
    if (Number.isFinite(s) && Number.isFinite(e)) totalDurationSec = Math.max(0, Math.round((e - s) / 1000));
  }
  totalDurationSec = Math.max(0, Math.round(totalDurationSec || 0));

  const pausedDurationSec = Math.max(0, Math.round(toFiniteNumber(summary?.pausedDurationSec ?? state.pausedDurationSec) || 0));
  const activeDurationSec = Math.max(
    0,
    Math.round(
      toFiniteNumber(summary?.activeDurationSec) ?? Math.max(0, totalDurationSec - pausedDurationSec)
    )
  );

  const stageMetrics = Array.isArray(summary?.stageMetrics)
    ? summary.stageMetrics
    : Array.isArray(state.stageMetrics)
      ? state.stageMetrics
      : [];
  const completedStagesCount = Math.max(
    0,
    Math.round(
      toFiniteNumber(summary?.completedStagesCount) ??
        stageMetrics.filter((m) => ["pass", "warn", "prior", "skipped"].includes(m?.status)).length
    )
  );
  const totalStages = Math.max(0, Math.round(toFiniteNumber(summary?.totalStages) ?? stageMetrics.length));
  const workersRun = Math.max(
    0,
    Math.round(
      toFiniteNumber(summary?.workersRun ?? state.workersRun) ??
        (Array.isArray(state.workers) ? state.workers.length : 0)
    )
  );
  const issuesFixedCount = Math.max(
    0,
    Math.round(
      toFiniteNumber(summary?.issuesFixedCount) ??
        (Array.isArray(state.issues) ? state.issues.filter((i) => i?.status === "fixed").length : 0)
    )
  );

  const resolvedPipelineId = pipelineId || state.pipelineId || "default";
  const resolvedTargetId = targetId || state.targetId || state.slug || "default";
  const stamp = safeSlug(finishedAt, "unknown-time");
  const tokens = extractTokenStats(state, summary);
  const stageDurations = extractStageDurations(state, summary);
  const fingerprint = createHash("sha1")
    .update(
      JSON.stringify({
        pipelineId: resolvedPipelineId,
        targetId: resolvedTargetId,
        outcome,
        startedAt,
        finishedAt,
        totalDurationSec,
        workersRun,
        retryCount: inferRetryCount(state, summary),
        totalTokens: tokens.totalTokens,
        stageDurations,
      })
    )
    .digest("hex")
    .slice(0, 8);
  const runId = `${stamp}-${safeSlug(outcome, "done")}-${fingerprint}`;

  return {
    schemaVersion: 1,
    runId,
    pipelineId: resolvedPipelineId,
    targetId: resolvedTargetId,
    outcome,
    startedAt,
    finishedAt,
    totalDurationSec,
    pausedDurationSec,
    activeDurationSec,
    completedStagesCount,
    totalStages,
    workersRun,
    retryCount: inferRetryCount(state, summary),
    issuesFixedCount,
    totalTokens: tokens.totalTokens,
    uncachedTokens: tokens.uncachedTokens,
    reviewTokens: tokens.reviewTokens,
    stageDurations,
  };
}

export function archiveRunSnapshot(stateDir, state, { historyDir = "history", pipelineId = "", targetId = "", maxEntries = 100 } = {}) {
  const dir = resolve(join(stateDir, historyDir));
  mkdirSync(dir, { recursive: true });
  const entry = buildHistoryEntry(state, { pipelineId, targetId });
  const filePath = join(dir, `${entry.runId}.json`);
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);

  if (Number.isFinite(maxEntries) && maxEntries > 0) {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .reverse();
    for (const stale of files.slice(maxEntries)) {
      try {
        unlinkSync(join(dir, stale));
      } catch {}
    }
  }

  return { path: filePath, entry };
}

export function readRunHistory(stateDir, { historyDir = "history", pipelineId = "", targetId = "", limit = 20 } = {}) {
  const dir = join(stateDir, historyDir);
  if (!existsSync(dir)) return [];

  let files;
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }

  const runs = [];
  for (const name of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      if (pipelineId && parsed.pipelineId && parsed.pipelineId !== pipelineId) continue;
      if (targetId && parsed.targetId && parsed.targetId !== targetId) continue;
      runs.push(parsed);
    } catch {}
  }

  runs.sort((a, b) => {
    const ta = Date.parse(a.finishedAt || a.startedAt || "") || 0;
    const tb = Date.parse(b.finishedAt || b.startedAt || "") || 0;
    if (tb !== ta) return tb - ta;
    return String(b.runId || "").localeCompare(String(a.runId || ""));
  });

  return Number.isFinite(limit) && limit > 0 ? runs.slice(0, limit) : runs;
}

function delta(latestVal, prevVal) {
  const a = toFiniteNumber(latestVal);
  const b = toFiniteNumber(prevVal);
  if (a === null || b === null) return null;
  return a - b;
}

function avgOf(values) {
  const nums = values.map(toFiniteNumber).filter((n) => n !== null);
  if (!nums.length) return null;
  return Math.round(nums.reduce((acc, n) => acc + n, 0) / nums.length);
}

export function summarizeHistoryTrends(runs = []) {
  if (!Array.isArray(runs) || runs.length === 0) {
    return {
      count: 0,
      latest: null,
      previous: null,
      hasTokens: false,
      deltas: {
        activeDurationSec: null,
        retryCount: null,
        totalTokens: null,
        uncachedTokens: null,
      },
      averages: {
        activeDurationSec: null,
        retryCount: null,
        totalTokens: null,
      },
    };
  }

  const latest = runs[0];
  const previous = runs.length >= 2 ? runs[1] : null;
  const hasTokens = runs.some((r) => toFiniteNumber(r?.totalTokens) !== null);

  return {
    count: runs.length,
    latest,
    previous,
    hasTokens,
    deltas: {
      activeDurationSec: previous ? delta(latest.activeDurationSec, previous.activeDurationSec) : null,
      retryCount: previous ? delta(latest.retryCount, previous.retryCount) : null,
      totalTokens: previous ? delta(latest.totalTokens, previous.totalTokens) : null,
      uncachedTokens: previous ? delta(latest.uncachedTokens, previous.uncachedTokens) : null,
    },
    averages: {
      activeDurationSec: avgOf(runs.map((r) => r.activeDurationSec)),
      retryCount: avgOf(runs.map((r) => r.retryCount)),
      totalTokens: avgOf(runs.map((r) => r.totalTokens)),
    },
  };
}
