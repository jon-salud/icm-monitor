/**
 * Zero-config auto-discovery for ICM-enabled repository shapes:
 *  1. Multi-target linear/DAG (e.g. courses/<id>/.pipeline/, features/<id>/.pipeline/)
 *  2. Single-root linear/DAG (e.g. .pipeline/ or .icm/ at repo root)
 *  3. Live-status-only (live-status.json without static stage contracts)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseFrontmatter } from "./verdicts.mjs";

const IGNORED_TOP_DIRS = new Set([".git", "node_modules", "dist", "build", ".wrangler", "vendor", "__pycache__"]);
const STATE_DIR_CANDIDATES = [".pipeline", ".icm"];

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function discoverStagesFromDir(stagesDir) {
  if (!stagesDir || !existsSync(stagesDir)) return [];
  const dirs = safeReaddir(stagesDir)
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  return dirs.map((id) => {
    const ctxPath = join(stagesDir, id, "CONTEXT.md");
    let meta = {};
    if (existsSync(ctxPath)) {
      try {
        meta = parseFrontmatter(readFileSync(ctxPath, "utf8")) || {};
      } catch {
        meta = {};
      }
    }
    const rawDeps = meta.dependsOn ?? meta.depends_on;
    const dependsOn = Array.isArray(rawDeps)
      ? rawDeps
      : typeof rawDeps === "string" && rawDeps
      ? rawDeps.split(",").map((x) => x.trim()).filter(Boolean)
      : [];
    return {
      id,
      label: typeof meta.label === "string" && meta.label ? meta.label : id,
      dependsOn,
      gate: Boolean(meta.gate),
      optional: Boolean(meta.optional),
      terminal: Boolean(meta.terminal),
    };
  });
}

function globToRegex(pattern = "*") {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function discoverTargets(repoRoot, targetsConfig = {}) {
  const mode = targetsConfig.mode || "single";
  const stateDirName = targetsConfig.stateDir || ".pipeline";

  if (mode === "single") {
    const targetDir = join(repoRoot, targetsConfig.baseDir || ".");
    return [
      {
        id: "default",
        label: basename(repoRoot) || "default",
        targetDir,
        stateDir: join(targetDir, stateDirName),
      },
    ];
  }

  if (mode === "list") {
    const baseDir = join(repoRoot, targetsConfig.baseDir || ".");
    return (targetsConfig.items || []).map((id) => {
      const targetDir = join(baseDir, id);
      return {
        id,
        label: id,
        targetDir,
        stateDir: join(targetDir, stateDirName),
      };
    });
  }

  // mode === "glob"
  const baseDir = join(repoRoot, targetsConfig.baseDir || ".");
  if (!existsSync(baseDir)) return [];
  const matcher = globToRegex(targetsConfig.pattern || "*");
  return safeReaddir(baseDir)
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && matcher.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((id) => {
      const targetDir = join(baseDir, id);
      return {
        id,
        label: id,
        targetDir,
        stateDir: join(targetDir, stateDirName),
      };
    });
}

function inferStagesFromChecks(stateDir, checkPattern = "{stage}-check.md") {
  if (!existsSync(stateDir)) return [];
  const escaped = checkPattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace("\\{stage\\}", "(.+)");
  const re = new RegExp(`^${escaped}$`);
  return safeReaddir(stateDir)
    .filter((f) => f.isFile())
    .map((f) => {
      const m = f.name.match(re);
      return m ? m[1] : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((id) => ({ id, label: id, dependsOn: [] }));
}

function inferTopology(stages) {
  if (!stages.length) return "dynamic";
  return stages.some((s) => Array.isArray(s.dependsOn) && s.dependsOn.length > 0) ? "dag" : "linear";
}

function singularize(word) {
  if (/ies$/i.test(word)) return word.replace(/ies$/i, "y");
  if (/s$/i.test(word) && word.length > 2) return word.slice(0, -1);
  return word;
}

function capitalize(word) {
  return word ? word[0].toUpperCase() + word.slice(1) : word;
}

/**
 * Auto-discover an icm-monitor configuration for repoRoot when no config file is supplied.
 */
export function autoDiscoverConfig(repoRoot) {
  const stagesDirRel = ["pipeline/stages", "stages", ".icm/stages"].find((rel) =>
    existsSync(join(repoRoot, rel))
  );
  const stages = stagesDirRel ? discoverStagesFromDir(join(repoRoot, stagesDirRel)) : [];

  // Probe 1: multi-target directories containing .pipeline/ or .icm/
  for (const entry of safeReaddir(repoRoot)) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_TOP_DIRS.has(entry.name)) continue;
    const base = join(repoRoot, entry.name);
    const children = safeReaddir(base).filter((c) => c.isDirectory() && !c.name.startsWith("."));
    for (const stateDirName of STATE_DIR_CANDIDATES) {
      const hasMatch = children.some((c) => existsSync(join(base, c.name, stateDirName)));
      if (hasMatch) {
        const topology = inferTopology(stages);
        const label = capitalize(singularize(entry.name));
        return {
          title: "ICM Pipeline Monitor",
          targetLabel: label,
          discovered: true,
          pipelines: [
            {
              id: "default",
              label: `${label} Pipeline`,
              targetLabel: label,
              topology,
              stagesDir: stagesDirRel || undefined,
              targets: {
                mode: "glob",
                baseDir: entry.name,
                pattern: "*",
                stateDir: stateDirName,
              },
              stages,
            },
          ],
        };
      }
    }
  }

  // Probe 2: single-root .pipeline/ or .icm/
  for (const stateDirName of STATE_DIR_CANDIDATES) {
    const stateDir = join(repoRoot, stateDirName);
    if (existsSync(stateDir)) {
      const effectiveStages = stages.length ? stages : inferStagesFromChecks(stateDir);
      return {
        title: "ICM Pipeline Monitor",
        targetLabel: "Target",
        discovered: true,
        pipelines: [
          {
            id: "default",
            label: basename(repoRoot) || "Default Pipeline",
            targetLabel: "Target",
            topology: inferTopology(effectiveStages),
            stagesDir: stagesDirRel || undefined,
            targets: {
              mode: "single",
              baseDir: ".",
              stateDir: stateDirName,
            },
            stages: effectiveStages,
          },
        ],
      };
    }
  }

  // Probe 3: canonical icm-architect pipeline (stages/<NN_name>/output/check.md)
  if (stagesDirRel && stages.length > 0) {
    const stagesAbs = join(repoRoot, stagesDirRel);
    const hasStageOutputDir = stages.some((s) => existsSync(join(stagesAbs, s.id, "output")));
    if (hasStageOutputDir) {
      return {
        title: "ICM Pipeline Monitor",
        targetLabel: "Target",
        discovered: true,
        pipelines: [
          {
            id: "default",
            label: basename(repoRoot) || "Default Pipeline",
            targetLabel: "Target",
            topology: inferTopology(stages),
            stagesDir: stagesDirRel,
            targets: {
              mode: "single",
              baseDir: ".",
              stateDir: stagesDirRel,
            },
            checks: {
              pattern: "{stage}/output/check.md",
              format: "prefix",
            },
            stages,
          },
        ],
      };
    }
  }

  // Probe 4: live-status-only at repo root
  if (existsSync(join(repoRoot, "live-status.json"))) {
    return {
      title: "ICM Pipeline Monitor",
      targetLabel: "Target",
      discovered: true,
      pipelines: [
        {
          id: "default",
          label: basename(repoRoot) || "Live Pipeline",
          targetLabel: "Target",
          topology: "dynamic",
          targets: {
            mode: "single",
            baseDir: ".",
            stateDir: ".",
          },
          stages: [],
          liveStatusFile: "live-status.json",
        },
      ],
    };
  }

  // Fallback empty dynamic pipeline
  return {
    title: "ICM Pipeline Monitor",
    targetLabel: "Target",
    discovered: true,
    pipelines: [
      {
        id: "default",
        label: basename(repoRoot) || "Default Pipeline",
        targetLabel: "Target",
        topology: inferTopology(stages),
        stagesDir: stagesDirRel || undefined,
        targets: {
          mode: "single",
          baseDir: ".",
          stateDir: ".pipeline",
        },
        stages,
      },
    ],
  };
}
