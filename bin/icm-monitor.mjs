#!/usr/bin/env node
/**
 * icm-monitor CLI:
 *   icm-monitor [start] [--root <dir>] [--port 4173] [--host 127.0.0.1] [--pipeline <id>] [--target <id>] [--config <path>] [--no-open]
 *   icm-monitor --export <file.html> [--root <dir>] [--pipeline <id>] [--target <id>] [--config <path>]
 *   icm-monitor init [--root <dir>] [--out icm-monitor.config.json]
 *   icm-monitor validate [--root <dir>] [--config <path>] [--json]
 *   icm-monitor emit <action> --file <live-status.json> [--stage <id>] [--worker <name>] [--status <s>] [--message <msg>] [--severity <sev>] [--target <t>]
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadConfig, validateConfig } from "../src/config.mjs";
import { autoDiscoverConfig } from "../src/discover.mjs";
import { emitEvent } from "../src/emit.mjs";
import { writeStaticExport } from "../src/export.mjs";
import { archiveRunSnapshot } from "../src/history.mjs";
import { createMonitorServer } from "../src/server.mjs";
import { buildSnapshot } from "../src/snapshot.mjs";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    const child = spawn(cmd, [url], { stdio: "ignore", detached: true });
    child.unref();
  } catch {}
}

function printHelp() {
  console.log(`icm-monitor - Zero-dependency live monitor for ICM-enabled repositories

Usage:
  icm-monitor [start] [--root <dir>] [--port 4173] [--pipeline <id>] [--target <id>] [--config <path>] [--no-open]
  icm-monitor --export <file.html> [--root <dir>] [--pipeline <id>] [--target <id>] [--config <path>]
  icm-monitor init [--root <dir>] [--out icm-monitor.config.json]
  icm-monitor validate [--root <dir>] [--config <path>] [--json]
  icm-monitor emit <stage-start|stage-end|worker-start|worker-done|issue|event|finish> --file <path> [options]
  icm-monitor archive --file <live-status.json> [--pipeline <id>] [--target <id>]`);
}

const args = parseArgs(process.argv.slice(2));
if (args.help || args.h) {
  printHelp();
  process.exit(0);
}

const root = resolve(String(args.root || process.cwd()));
const cmd = args._[0] || "start";

if (cmd === "init") {
  const discovered = autoDiscoverConfig(root);
  const { discovered: _, ...clean } = discovered;
  const outPath = resolve(root, String(args.out || "icm-monitor.config.json"));
  const body = { $schema: "https://raw.githubusercontent.com/jon-salud/icm-monitor/main/schemas/icm-monitor.config.schema.json", ...clean };
  writeFileSync(outPath, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  console.log(`Wrote ${outPath} (${clean.pipelines[0]?.topology || "linear"} topology, ${clean.pipelines[0]?.stages?.length || 0} stages)`);
  process.exit(0);
}

if (cmd === "validate") {
  try {
    const cfg = loadConfig(root, typeof args.config === "string" ? args.config : null);
    const result = validateConfig(cfg);
    if (args.json) {
      console.log(JSON.stringify({ ...result, configPath: cfg.configPath, discovered: cfg.discovered, pipelines: cfg.pipelines.map((p) => ({ id: p.id, topology: p.topology, stages: p.stages.length })) }, null, 2));
    } else if (result.ok) {
      console.log(`PASS icm-monitor (${cfg.pipelines.length} pipeline(s), ${cfg.discovered ? "auto-discovered" : cfg.configPath})`);
    } else {
      console.error(`FAIL icm-monitor (${result.errors.length} error(s))`);
      for (const e of result.errors) console.error(`  - ${e}`);
    }
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(`FAIL icm-monitor: ${err.message}`);
    process.exit(1);
  }
}

if (cmd === "emit") {
  const action = args._[1];
  if (!action || !args.file) {
    console.error("Usage: icm-monitor emit <action> --file <live-status.json> [--stage <id>] [--worker <name>] [--status <s>] [--message <msg>]");
    process.exit(2);
  }
  try {
    const out = emitEvent({
      file: String(args.file),
      action,
      stage: typeof args.stage === "string" ? args.stage : "",
      worker: typeof args.worker === "string" ? args.worker : "",
      status: typeof args.status === "string" ? args.status : "",
      message: typeof args.message === "string" ? args.message : "",
      severity: typeof args.severity === "string" ? args.severity : "error",
      target: typeof args.target === "string" ? args.target : "",
      pipelineId: typeof args.pipeline === "string" ? args.pipeline : "default",
      targetId: typeof args.target === "string" ? args.target : "default",
      tokens: args.tokens ?? null,
      inputTokens: args["input-tokens"] ?? null,
      outputTokens: args["output-tokens"] ?? null,
      cacheReadTokens: args["cache-read-tokens"] ?? null,
      reviewTokens: args["review-tokens"] ?? null,
      maxTokens: args["max-tokens"] ?? null,
    });
    console.log(`OK ${action} -> ${out.path}`);
    process.exit(0);
  } catch (err) {
    console.error(`ERROR emit: ${err.message}`);
    process.exit(1);
  }
}

if (cmd === "archive") {
  if (!args.file) {
    console.error("Usage: icm-monitor archive --file <live-status.json> [--pipeline <id>] [--target <id>]");
    process.exit(2);
  }
  const abs = resolve(String(args.file));
  if (!existsSync(abs)) {
    console.error(`ERROR archive: file not found: ${abs}`);
    process.exit(1);
  }
  try {
    const raw = JSON.parse(readFileSync(abs, "utf8"));
    const out = archiveRunSnapshot(dirname(abs), raw, {
      pipelineId: typeof args.pipeline === "string" ? args.pipeline : "",
      targetId: typeof args.target === "string" ? args.target : "",
    });
    console.log(`OK archived -> ${out.path}`);
    process.exit(0);
  } catch (err) {
    console.error(`ERROR archive: ${err.message}`);
    process.exit(1);
  }
}

if (typeof args.export === "string") {
  const cfg = loadConfig(root, typeof args.config === "string" ? args.config : null);
  const snap = buildSnapshot(cfg, {
    pipelineId: typeof args.pipeline === "string" ? args.pipeline : "",
    targetId: typeof args.target === "string" ? args.target : typeof args.slug === "string" ? args.slug : "",
  });
  const out = writeStaticExport(snap, args.export);
  console.log(`Exported static snapshot to ${out}`);
  process.exit(0);
}

const port = Number(args.port) || 4173;
const host = typeof args.host === "string" ? args.host : "127.0.0.1";
const defaultPipeline = typeof args.pipeline === "string" ? args.pipeline : "";
const defaultTarget = typeof args.target === "string" ? args.target : typeof args.slug === "string" ? args.slug : "";
const configPath = typeof args.config === "string" ? args.config : null;

const server = createMonitorServer({ repoRoot: root, configPath, defaultPipeline, defaultTarget, port, host });
server.listen(port, host, () => {
  const params = new URLSearchParams();
  if (defaultPipeline) params.set("pipeline", defaultPipeline);
  if (defaultTarget) params.set("target", defaultTarget);
  const qs = params.toString() ? `/?${params.toString()}` : "/";
  const url = `http://${host}:${port}${qs}`;
  console.log(`icm-monitor running at ${url}`);
  console.log(`Watching ${root} (Press Ctrl+C to stop.)`);
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.warn("WARNING: Bound to non-loopback host. Do not expose icm-monitor directly to the public internet.");
  }
  if (!args["no-open"] && process.env.ICM_NO_OPEN !== "1" && process.env.AGY_NO_OPEN_DASHBOARD !== "1") {
    openBrowser(url);
  }
});
