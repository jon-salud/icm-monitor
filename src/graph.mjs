/**
 * Topological graph utilities for linear and DAG ICM pipelines.
 * Produces wave columns (for Option A UI) plus ready/blocked/complete calculations.
 */

export function normalizeStages(rawStages = [], topology = "linear") {
  const seen = new Set();
  const stages = [];
  for (const raw of rawStages) {
    const entry = typeof raw === "string" ? { id: raw } : raw;
    if (!entry || !entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    stages.push({
      id: entry.id,
      label: entry.label || entry.id,
      dependsOn: Array.isArray(entry.dependsOn) ? [...new Set(entry.dependsOn.filter(Boolean))] : [],
      gate: Boolean(entry.gate),
      optional: Boolean(entry.optional),
      terminal: Boolean(entry.terminal),
    });
  }

  // For linear pipelines without explicit dependsOn, chain sequentially.
  if (topology === "linear") {
    const anyExplicit = stages.some((s) => s.dependsOn.length > 0);
    if (!anyExplicit) {
      for (let i = 1; i < stages.length; i++) {
        stages[i].dependsOn = [stages[i - 1].id];
      }
    }
  }

  return stages;
}

export function validateGraph(stages) {
  const errors = [];
  const byId = new Map(stages.map((s) => [s.id, s]));

  for (const s of stages) {
    for (const dep of s.dependsOn || []) {
      if (dep === s.id) {
        errors.push(`Stage "${s.id}" depends on itself.`);
      } else if (!byId.has(dep)) {
        errors.push(`Stage "${s.id}" depends on unknown stage "${dep}".`);
      }
    }
  }

  // Cycle detection via Kahn's algorithm
  const inDegree = new Map();
  const dependents = new Map();
  for (const s of stages) {
    inDegree.set(s.id, 0);
    dependents.set(s.id, []);
  }
  for (const s of stages) {
    for (const dep of s.dependsOn || []) {
      if (!byId.has(dep) || dep === s.id) continue;
      inDegree.set(s.id, inDegree.get(s.id) + 1);
      dependents.get(dep).push(s.id);
    }
  }

  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift();
    visited++;
    for (const next of dependents.get(id) || []) {
      const nextDeg = inDegree.get(next) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (visited < stages.length) {
    const stuck = [...inDegree.entries()].filter(([, d]) => d > 0).map(([id]) => id);
    errors.push(`Cycle detected involving stage(s): ${stuck.join(", ")}.`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Group stages into topological wave columns (0, 1, 2, ...).
 * Every stage in wave k has all its dependencies in waves < k.
 */
export function computeWaves(stages) {
  const byId = new Map(stages.map((s) => [s.id, s]));
  const waveOf = new Map();
  const visiting = new Set();

  function depth(id) {
    if (waveOf.has(id)) return waveOf.get(id);
    if (visiting.has(id)) return 0; // Guard against cycles if caller skipped validateGraph
    visiting.add(id);
    const stage = byId.get(id);
    let maxDep = -1;
    for (const dep of stage?.dependsOn || []) {
      if (byId.has(dep) && dep !== id) {
        maxDep = Math.max(maxDep, depth(dep));
      }
    }
    visiting.delete(id);
    const w = maxDep + 1;
    waveOf.set(id, w);
    return w;
  }

  const buckets = new Map();
  for (const s of stages) {
    const w = depth(s.id);
    if (!buckets.has(w)) buckets.set(w, []);
    buckets.get(w).push(s.id);
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, stageIds]) => ({ index, stageIds }));
}

export function buildDependentsMap(stages) {
  const map = {};
  for (const s of stages) map[s.id] = [];
  for (const s of stages) {
    for (const dep of s.dependsOn || []) {
      if (map[dep]) map[dep].push(s.id);
    }
  }
  return map;
}

/**
 * Compute completion, readyStages, blockedStages, and nextStage from stage definitions + verdicts.
 */
export function evaluateGraphState(stages, stageStates) {
  const byId = new Map(stages.map((s) => [s.id, s]));
  const completedStages = [];
  const failedStages = [];
  const readyStages = [];
  const blockedStages = [];
  const requiredStages = stages.filter((s) => !s.optional);

  const isSatisfied = (depId) => {
    const depDef = byId.get(depId);
    const st = stageStates[depId]?.status;
    if (st === "pass" || st === "skip" || st === "skipped" || st === "warn") return true;
    if (depDef?.optional && (st === "pending" || !st)) return false;
    return false;
  };

  for (const s of stages) {
    const st = stageStates[s.id]?.status || "pending";
    if (st === "pass" || st === "warn" || st === "skip" || st === "skipped") {
      completedStages.push(s.id);
      continue;
    }
    if (st === "fail" || st === "invalid") {
      failedStages.push(s.id);
      continue;
    }
    const unmet = (s.dependsOn || []).filter((dep) => byId.has(dep) && !isSatisfied(dep));
    if (unmet.length === 0) {
      readyStages.push(s.id);
    } else {
      blockedStages.push({ id: s.id, waitingFor: unmet });
    }
  }

  // Terminal completion rule:
  // If any stage is marked terminal and has passed/warned, pipeline is complete.
  // Otherwise complete when all required stages have passed/warned/skipped and none failed.
  const terminalStages = stages.filter((s) => s.terminal);
  const terminalComplete =
    terminalStages.length > 0 &&
    terminalStages.every((s) => ["pass", "warn"].includes(stageStates[s.id]?.status));
  const allRequiredComplete =
    requiredStages.length > 0 &&
    failedStages.length === 0 &&
    requiredStages.every((s) =>
      ["pass", "warn", "skip", "skipped"].includes(stageStates[s.id]?.status)
    );

  const isComplete = terminalComplete || allRequiredComplete;
  const nextStage = isComplete
    ? null
    : failedStages[0] || readyStages[0] || blockedStages[0]?.id || null;
  const blockedReason = nextStage ? stageStates[nextStage]?.reason || null : null;

  return {
    completedStages,
    failedStages,
    readyStages,
    blockedStages,
    isComplete,
    nextStage,
    blockedReason,
  };
}
