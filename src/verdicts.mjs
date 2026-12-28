/**
 * Pluggable check-verdict parsers for ICM stage verdict files.
 * Supports:
 *  - prefix (default): first non-empty line matches pass/fail/warn/skip regex
 *  - frontmatter: YAML frontmatter containing status: and optional reason:
 *  - json: JSON object containing { status, reason? }
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const DEFAULT_CHECKS = {
  pattern: "{stage}-check.md",
  format: "prefix",
  passPattern: "^pass\\b",
  failPattern: "^fail\\b",
  warnPattern: "^warn\\b",
  skipPattern: "^skip(?:ped)?\\b",
};

function compileRegex(pattern, fallback) {
  try {
    return new RegExp(pattern || fallback, "i");
  } catch {
    return new RegExp(fallback, "i");
  }
}

export function parseFrontmatter(raw) {
  const match = String(raw || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const data = {};
  const lines = match[1].split(/\r?\n/);
  let currentKey = null;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listItem = line.match(/^\s*-\s+(.+)$/);
    if (listItem && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(listItem[1].trim().replace(/^["']|["']$/g, ""));
      continue;
    }
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    currentKey = key;
    const val = rawVal.trim();
    if (!val) {
      data[key] = "";
    } else if (val.startsWith("[") && val.endsWith("]")) {
      data[key] = val
        .slice(1, -1)
        .split(",")
        .map((x) => x.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else if (val === "true") {
      data[key] = true;
    } else if (val === "false") {
      data[key] = false;
    } else {
      data[key] = val.replace(/^["']|["']$/g, "");
    }
  }
  return data;
}

export function parseVerdictText(raw, checksConfig = {}) {
  const cfg = { ...DEFAULT_CHECKS, ...checksConfig };
  const text = String(raw ?? "");

  if (cfg.format === "json") {
    try {
      const obj = JSON.parse(text);
      const st = String(obj.status || "").trim().toLowerCase();
      if (["pass", "passed", "ok"].includes(st)) return { status: "pass", reason: obj.reason || null };
      if (["fail", "failed", "error"].includes(st)) return { status: "fail", reason: obj.reason || "failed check" };
      if (["warn", "warning"].includes(st)) return { status: "warn", reason: obj.reason || null };
      if (["skip", "skipped"].includes(st)) return { status: "skip", reason: obj.reason || null };
      return { status: "invalid", reason: `Unrecognized JSON verdict status: "${st}"` };
    } catch (err) {
      return { status: "invalid", reason: `Invalid JSON verdict: ${err.message}` };
    }
  }

  if (cfg.format === "frontmatter") {
    const fm = parseFrontmatter(text);
    if (fm && fm.status) {
      const st = String(fm.status).trim().toLowerCase();
      if (["pass", "passed", "ok"].includes(st)) return { status: "pass", reason: fm.reason || null };
      if (["fail", "failed", "error"].includes(st)) return { status: "fail", reason: fm.reason || "failed check" };
      if (["warn", "warning"].includes(st)) return { status: "warn", reason: fm.reason || null };
      if (["skip", "skipped"].includes(st)) return { status: "skip", reason: fm.reason || null };
      return { status: "invalid", reason: `Unrecognized frontmatter status: "${st}"` };
    }
    // Fallback to prefix parsing if frontmatter omits status
  }

  const passRe = compileRegex(cfg.passPattern, DEFAULT_CHECKS.passPattern);
  const failRe = compileRegex(cfg.failPattern, DEFAULT_CHECKS.failPattern);
  const warnRe = compileRegex(cfg.warnPattern, DEFAULT_CHECKS.warnPattern);
  const skipRe = compileRegex(cfg.skipPattern, DEFAULT_CHECKS.skipPattern);

  const firstRaw = (text.split(/\r?\n/).find((line) => line.trim()) || "").trim();
  if (!firstRaw) {
    return { status: "invalid", reason: "Check file is empty" };
  }
  if (passRe.test(firstRaw)) {
    return { status: "pass", reason: null };
  }
  if (failRe.test(firstRaw)) {
    const reason = firstRaw.replace(failRe, "").replace(/^[:\s-]+/, "").trim() || "failed check";
    return { status: "fail", reason };
  }
  if (warnRe.test(firstRaw)) {
    const reason = firstRaw.replace(warnRe, "").replace(/^[:\s-]+/, "").trim() || null;
    return { status: "warn", reason };
  }
  if (skipRe.test(firstRaw)) {
    const reason = firstRaw.replace(skipRe, "").replace(/^[:\s-]+/, "").trim() || null;
    return { status: "skip", reason };
  }
  return { status: "invalid", reason: `Unrecognized first line in check file: "${firstRaw.slice(0, 60)}"` };
}

export function resolveCheckFilePath(stateDir, stageId, checksConfig = {}) {
  const pattern = checksConfig.pattern || DEFAULT_CHECKS.pattern;
  return join(stateDir, pattern.replaceAll("{stage}", stageId));
}

export function readStageVerdicts(repoRoot, stateDir, stages, checksConfig = {}) {
  const stageStates = {};
  const checkDetails = {};

  for (const stage of stages) {
    const checkPath = resolveCheckFilePath(stateDir, stage.id, checksConfig);
    const relPath = relative(repoRoot, checkPath);
    if (!existsSync(checkPath)) {
      stageStates[stage.id] = { status: "pending", reason: null, checkFile: relPath };
      continue;
    }
    try {
      const raw = readFileSync(checkPath, "utf8");
      const parsed = parseVerdictText(raw, checksConfig);
      stageStates[stage.id] = { ...parsed, checkFile: relPath };
      checkDetails[stage.id] = raw.split(/\r?\n/).slice(0, 20).join("\n").trim();
    } catch (err) {
      stageStates[stage.id] = { status: "invalid", reason: `Read error: ${err.message}`, checkFile: relPath };
    }
  }

  return { stageStates, checkDetails };
}
