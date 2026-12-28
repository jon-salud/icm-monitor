/**
 * Configuration loader, normalizer, and validator for icm-monitor.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { autoDiscoverConfig, discoverStagesFromDir } from "./discover.mjs";
import { normalizeStages, validateGraph } from "./graph.mjs";

const CONFIG_FILENAMES = ["icm-monitor.config.json", ".icm/monitor.config.json"];

const DEFAULT_CHECKS = {
  pattern: "{stage}-check.md",
  format: "prefix",
  passPattern: "^pass\\b",
  failPattern: "^fail\\b",
  warnPattern: "^warn\\b",
  skipPattern: "^skip(?:ped)?\\b",
};

const DEFAULT_ISSUES = {
  reportFile: "issues-report.md",
  receiptsDir: "receipts",
  logsDir: "logs",
  fixReceiptPattern: "(?:^fixer-|-fix-|-retry-|integrator-)",
};

const DEFAULT_PROPOSAL = {
  file: "learn-proposal.md",
  title: "Proposed Learnings",
  copyLabel: "Copy prompt",
  promptPrefix: "",
};

export function findConfigPath(repoRoot, explicitPath = null) {
  if (explicitPath) {
    const abs = resolve(explicitPath);
    return existsSync(abs) ? abs : null;
  }
  for (const name of CONFIG_FILENAMES) {
    const full = join(repoRoot, name);
    if (existsSync(full)) return full;
  }
  return null;
}

function normalizePipeline(repoRoot, raw, defaults = {}) {
  const topology = ["linear", "dag", "dynamic"].includes(raw.topology)
    ? raw.topology
    : "linear";

  let rawStages = Array.isArray(raw.stages) ? raw.stages : [];
  if (!rawStages.length && raw.stagesDir) {
    rawStages = discoverStagesFromDir(join(repoRoot, raw.stagesDir));
  }

  const stages = normalizeStages(rawStages, topology);
  const targets = {
    mode: raw.targets?.mode || "single",
    baseDir: raw.targets?.baseDir || ".",
    pattern: raw.targets?.pattern || "*",
    stateDir: raw.targets?.stateDir || ".pipeline",
    items: Array.isArray(raw.targets?.items) ? raw.targets.items : [],
  };

  return {
    id: raw.id || "default",
    label: raw.label || raw.id || "Default Pipeline",
    targetLabel: raw.targetLabel || defaults.targetLabel || "Target",
    topology,
    stagesDir: raw.stagesDir || null,
    targets,
    checks: { ...DEFAULT_CHECKS, ...(raw.checks || {}) },
    stages,
    liveStatusFile: raw.liveStatusFile || "live-status.json",
    issues: { ...DEFAULT_ISSUES, ...(raw.issues || {}) },
    proposal: { ...DEFAULT_PROPOSAL, ...(raw.proposal || {}) },
  };
}

export function loadConfig(repoRoot, explicitPath = null) {
  const absRoot = resolve(repoRoot);
  const configPath = findConfigPath(absRoot, explicitPath);
  if (explicitPath && !configPath) {
    throw new Error(`Config file not found: ${explicitPath}`);
  }

  const raw = configPath
    ? JSON.parse(readFileSync(configPath, "utf8"))
    : autoDiscoverConfig(absRoot);

  const title = raw.title || "ICM Pipeline Monitor";
  const targetLabel = raw.targetLabel || "Target";
  const rawPipelines = Array.isArray(raw.pipelines) && raw.pipelines.length
    ? raw.pipelines
    : [autoDiscoverConfig(absRoot).pipelines[0]];

  const pipelines = rawPipelines.map((p) => normalizePipeline(absRoot, p, { targetLabel }));

  return {
    repoRoot: absRoot,
    configPath,
    discovered: !configPath,
    title,
    targetLabel,
    pipelines,
  };
}

export function validateConfig(config) {
  const errors = [];
  if (!config || !Array.isArray(config.pipelines) || !config.pipelines.length) {
    return { ok: false, errors: ["At least one pipeline must be defined."] };
  }

  const seenIds = new Set();
  for (const pipe of config.pipelines) {
    if (!pipe.id) errors.push("Pipeline is missing required field 'id'.");
    else if (seenIds.has(pipe.id)) errors.push(`Duplicate pipeline id "${pipe.id}".`);
    seenIds.add(pipe.id);

    if (pipe.stages.length > 0) {
      const g = validateGraph(pipe.stages);
      for (const err of g.errors) errors.push(`[${pipe.id}] ${err}`);
    }
  }

  return { ok: errors.length === 0, errors };
}
