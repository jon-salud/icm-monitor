/**
 * Unified snapshot builder used by both the live SSE server and --export HTML archives.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { discoverTargets } from "./discover.mjs";
import { buildDependentsMap, computeWaves, evaluateGraphState } from "./graph.mjs";
import { readRunHistory, summarizeHistoryTrends } from "./history.mjs";
import { collectIssuesReport } from "./issues.mjs";
import { inferDynamicStages, reconcileLiveStatus } from "./reconcile.mjs";
import { readStageVerdicts } from "./verdicts.mjs";

const IGNORED_DIRS = new Set([".git", "node_modules", ".gradle", ".kotlin", "build", "dist", ".wrangler", "__pycache__", "history"]);

function findLatestFile(dir, baseDir, ignoreNames, best = null) {
  if (!existsSync(dir)) return best;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return best;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      best = findLatestFile(full, baseDir, ignoreNames, best);
    } else if (!ignoreNames.has(entry.name)) {
      try {
        const st = statSync(full);
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = { path: relative(baseDir, full), mtimeMs: st.mtimeMs, mtimeIso: new Date(st.mtimeMs).toISOString() };
        }
      } catch {}
    }
  }
  return best;
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readProposal(stateDir, pipeline, live) {
  const fromLive = live?.summary?.proposal || live?.proposal || live?.summary?.learnProposal || live?.learnProposal;
  if (fromLive && typeof fromLive === "object") return fromLive;
  const propFile = join(stateDir, pipeline.proposal?.file || "learn-proposal.md");
  if (!existsSync(propFile)) return null;
  try {
    const markdown = readFileSync(propFile, "utf8").trim();
    if (!markdown) return null;
    const prefix = pipeline.proposal?.promptPrefix || "";
    return {
      title: pipeline.proposal?.title || "Proposed Learnings",
      summary: `Review proposed items from ${pipeline.proposal?.file || "learn-proposal.md"}.`,
      items: [],
      markdown,
      learnPrompt: `${prefix}${markdown}`,
    };
  } catch {
    return null;
  }
}

export function buildPipelineList(config) {
  return config.pipelines.map((p) => {
    const targets = discoverTargets(config.repoRoot, p.targets);
    return {
      id: p.id,
      label: p.label,
      topology: p.topology,
      targetLabel: p.targetLabel,
      targets: targets.map((t) => ({ id: t.id, label: t.label })),
    };
  });
}

export function buildSnapshot(config, { pipelineId = "", targetId = "" } = {}) {
  const pipelinesMeta = buildPipelineList(config);
  const pipeline = config.pipelines.find((p) => p.id === pipelineId) || config.pipelines[0];
  const targets = discoverTargets(config.repoRoot, pipeline.targets);
  const target =
    targets.find((t) => t.id === targetId) ||
    targets[targets.length - 1] ||
    null;

  if (!target) {
    return {
      title: config.title,
      targetLabel: pipeline.targetLabel,
      pipelines: pipelinesMeta,
      selectedPipeline: pipeline.id,
      targets: [],
      selectedTarget: "",
      topology: pipeline.topology,
      stages: pipeline.stages,
      waves: computeWaves(pipeline.stages),
      dependents: buildDependentsMap(pipeline.stages),
      pipeline: null,
      live: null,
      checkDetails: {},
      issues: [],
      proposal: null,
      proposalConfig: pipeline.proposal,
      history: [],
      historyTrends: summarizeHistoryTrends([]),
      latestFile: null,
      serverTime: new Date().toISOString(),
    };
  }

  const livePath = join(target.stateDir, pipeline.liveStatusFile || "live-status.json");
  const rawLive = readJsonSafe(livePath);

  const effectiveStages = pipeline.stages.length > 0 ? pipeline.stages : inferDynamicStages(rawLive);
  const { stageStates, checkDetails } = readStageVerdicts(config.repoRoot, target.stateDir, effectiveStages, pipeline.checks);
  // In live-only/dynamic mode (no check files on disk), hydrate stage statuses from live.stageMetrics.
  if (pipeline.stages.length === 0 && rawLive && Array.isArray(rawLive.stageMetrics)) {
    for (const m of rawLive.stageMetrics) {
      if (m?.stage && m?.status && stageStates[m.stage]?.status === "pending") {
        stageStates[m.stage] = { ...stageStates[m.stage], status: m.status };
      }
    }
  }
  const graphState = evaluateGraphState(effectiveStages, stageStates);
  const live = reconcileLiveStatus({
    pipeline,
    stateDir: target.stateDir,
    stages: effectiveStages,
    stageStates,
    graphState,
    rawLive,
  });

  const issues = collectIssuesReport({
    stateDir: target.stateDir,
    targetId: target.id,
    stageStates,
    issuesConfig: pipeline.issues,
    live,
  });
  const proposal = readProposal(target.stateDir, pipeline, live);
  const history = readRunHistory(target.stateDir, { pipelineId: pipeline.id, targetId: target.id });
  const historyTrends = summarizeHistoryTrends(history);
  const ignoreNames = new Set([pipeline.liveStatusFile || "live-status.json", `${pipeline.liveStatusFile || "live-status.json"}.tmp`]);

  return {
    title: config.title,
    targetLabel: pipeline.targetLabel,
    pipelines: pipelinesMeta,
    selectedPipeline: pipeline.id,
    targets: targets.map((t) => ({ id: t.id, label: t.label })),
    selectedTarget: target.id,
    topology: pipeline.topology,
    stages: effectiveStages,
    waves: computeWaves(effectiveStages),
    dependents: buildDependentsMap(effectiveStages),
    pipeline: {
      targetId: target.id,
      pipelineId: pipeline.id,
      stateDir: relative(config.repoRoot, target.stateDir) || ".",
      stages: stageStates,
      ...graphState,
    },
    live,
    checkDetails,
    issues,
    proposal,
    proposalConfig: pipeline.proposal,
    history,
    historyTrends,
    latestFile: findLatestFile(target.targetDir, target.targetDir, ignoreNames),
    serverTime: new Date().toISOString(),
  };
}
