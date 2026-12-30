/**
 * Generic reconciler merging on-disk stage verdicts with live-status.json (v1 & v2).
 */
import { existsSync, statSync } from "node:fs";
import { resolveCheckFilePath } from "./verdicts.mjs";

export function normalizeStageMetrics(stageStates, rawMetrics) {
  if (!Array.isArray(rawMetrics)) return [];
  return rawMetrics.map((m) => {
    if (!m || typeof m !== "object") return m;
    const onDiskPass = stageStates?.[m.stage]?.status === "pass";
    if ((m.status === "skipped" || m.status === "skip") && onDiskPass) {
      return { ...m, status: "prior", durationSec: m.durationSec > 0 ? m.durationSec : null };
    }
    return m;
  });
}

export function normalizeLiveStatus(rawLive) {
  if (!rawLive || typeof rawLive !== "object") return null;
  const live = structuredClone(rawLive);
  // Normalize v1 aliases to v2 canonical fields while keeping v1 keys intact.
  if (!live.targetId && live.slug) live.targetId = live.slug;
  if (!live.currentStage && live.activeStage) live.currentStage = live.activeStage;
  if (!Array.isArray(live.activeStages)) {
    const single = live.activeStage || live.currentStage;
    live.activeStages = single && live.status === "running" ? [single] : [];
  }
  if (!Array.isArray(live.workers) && Array.isArray(live.activeWorkers)) {
    live.workers = live.activeWorkers;
  }
  if (!live.proposal && live.learnProposal) live.proposal = live.learnProposal;
  if (live.summary && !live.summary.proposal && live.summary.learnProposal) {
    live.summary.proposal = live.summary.learnProposal;
  }
  if ((!Array.isArray(live.stageMetrics) || live.stageMetrics.length === 0) && Array.isArray(live.summary?.stageMetrics) && live.summary.stageMetrics.length > 0) {
    live.stageMetrics = structuredClone(live.summary.stageMetrics);
  }
  return live;
}

/**
 * Derive dynamic stage definitions when a pipeline has no static stage list
 * (e.g. live-status-only repositories).
 */
export function inferDynamicStages(live) {
  if (!live) return [];
  const seen = new Set();
  const ids = [];
  const add = (id) => {
    if (id && typeof id === "string" && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  for (const m of live.stageMetrics || []) add(m?.stage);
  for (const ev of live.events || []) add(ev?.stage);
  if (live.currentStage) add(live.currentStage);
  for (const s of live.activeStages || []) add(s);
  return ids.map((id) => ({ id, label: id, dependsOn: [], gate: false, optional: false, terminal: false }));
}

export function reconcileLiveStatus({ pipeline, stateDir, stages, stageStates, graphState, rawLive }) {
  const live = normalizeLiveStatus(rawLive);
  if (!live) return null;

  const terminalStage = stages.find((s) => s.terminal) || stages[stages.length - 1] || null;
  const gateIds = new Set(stages.filter((s) => s.gate).map((s) => s.id));
  const lastGate = [...stages].reverse().find((s) => s.gate && s.id !== terminalStage?.id) || null;

  // Case A: Graph reports complete while live-status is not yet marked completed.
  if (graphState.isComplete && live.status !== "completed" && stages.length > 0) {
    let finishMs = Date.now();
    if (terminalStage) {
      const checkPath = resolveCheckFilePath(stateDir, terminalStage.id, pipeline.checks);
      if (existsSync(checkPath)) {
        try {
          finishMs = statSync(checkPath).mtimeMs;
        } catch {}
      }
    }
    const finishIso = new Date(finishMs).toISOString();
    let pausedSec = Number(live.pausedDurationSec || 0);
    if (live.status === "paused" && live.pausedAt) {
      const pausedMs = Date.parse(live.pausedAt);
      if (Number.isFinite(pausedMs)) pausedSec += Math.max(0, Math.round((finishMs - pausedMs) / 1000));
    }

    live.status = "completed";
    live.currentStage = terminalStage?.id || live.currentStage;
    live.activeStages = [];
    live.pausedAt = null;
    live.pausedDurationSec = pausedSec;
    live.finishedAt = finishIso;
    live.updatedAt = finishIso;
    live.message = `All ${stages.length} stage${stages.length === 1 ? "" : "s"} passed.`;

    const metrics = Array.isArray(live.stageMetrics) && live.stageMetrics.length > 0
      ? live.stageMetrics
      : (Array.isArray(live.summary?.stageMetrics) ? structuredClone(live.summary.stageMetrics) : []);
    if (terminalStage && !metrics.some((m) => m.stage === terminalStage.id)) {
      metrics.push({
        stage: terminalStage.id,
        status: "pass",
        startedAt: finishIso,
        finishedAt: finishIso,
        durationSec: 0,
      });
    }
    live.stageMetrics = normalizeStageMetrics(stageStates, metrics);

    const events = Array.isArray(live.events) ? live.events : [];
    if (terminalStage && !events.some((e) => e.stage === terminalStage.id && /PASS/i.test(e.message || ""))) {
      events.push({ at: finishIso, stage: terminalStage.id, message: `${terminalStage.id} gate: PASS` });
    }
    live.events = events;

    if (live.summary) {
      const startedMs = Date.parse(live.startedAt || "");
      const totalDurationSec = Number.isFinite(startedMs)
        ? Math.max(0, Math.round((finishMs - startedMs) / 1000))
        : Number(live.summary.totalDurationSec || 0);
      live.summary = {
        ...live.summary,
        outcome: "completed",
        pausedDurationSec: pausedSec,
        totalDurationSec,
        activeDurationSec: Math.max(0, totalDurationSec - pausedSec),
        completedStagesCount: graphState.completedStages.length,
        nextAction: `All ${stages.length} stages passed.`,
        stageMetrics: live.stageMetrics,
      };
    }
    return live;
  }

  // Case B: An earlier human gate was approved on disk while live-status is still paused.
  // Keep the final pre-terminal gate pause intact until the terminal stage runs.
  if (
    live.status === "paused" &&
    live.currentStage &&
    (!lastGate || live.currentStage !== lastGate.id || !gateIds.has(live.currentStage)) &&
    stageStates?.[live.currentStage]?.status === "pass" &&
    graphState.nextStage &&
    graphState.nextStage !== live.currentStage
  ) {
    live.status = "idle";
    live.pausedAt = null;
    live.message = `Gate approved (${live.currentStage}: pass). Ready to resume at ${graphState.nextStage}.`;
    live.stageMetrics = normalizeStageMetrics(stageStates, live.stageMetrics);
    return live;
  }

  live.stageMetrics = normalizeStageMetrics(stageStates, live.stageMetrics);
  if (live.summary && Array.isArray(live.summary.stageMetrics)) {
    live.summary.stageMetrics = normalizeStageMetrics(stageStates, live.summary.stageMetrics);
  }
  return live;
}
