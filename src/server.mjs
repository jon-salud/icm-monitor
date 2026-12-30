/**
 * Zero-dependency HTTP + SSE server for icm-monitor.
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverTargets } from "./discover.mjs";
import { loadConfig } from "./config.mjs";
import { summarizeHistoryTrends } from "./history.mjs";
import { renderIssuesReportHtml } from "./issues.mjs";
import { buildPipelineList, buildSnapshot } from "./snapshot.mjs";
import { createTargetWatcher, DEFAULT_DEBOUNCE_MS, DEFAULT_POLL_INTERVAL_MS } from "./watch.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiPath = join(__dirname, "ui", "index.html");
const VERSION = "1.0.0";

function resolveWatchDirs(cfg, { pipelineId, targetId }) {
  const pipeline = cfg.pipelines.find((p) => p.id === pipelineId) || cfg.pipelines[0];
  if (!pipeline) return [];
  const targets = discoverTargets(cfg.repoRoot, pipeline.targets);
  const target = targets.find((t) => t.id === targetId) || targets[targets.length - 1] || null;
  if (!target) return [];
  return [target.stateDir, target.targetDir].filter(Boolean);
}

export function createMonitorServer({
  repoRoot,
  configPath = null,
  defaultPipeline = "",
  defaultTarget = "",
  port = 4173,
  host = "127.0.0.1",
  useWatch = true,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  watchFn = undefined,
} = {}) {
  const getConfig = () => loadConfig(repoRoot, configPath);

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${host}:${port}`);

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const html = readFileSync(uiPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (url.pathname === "/issues") {
      const cfg = getConfig();
      const snap = buildSnapshot(cfg, {
        pipelineId: url.searchParams.get("pipeline") || defaultPipeline,
        targetId: url.searchParams.get("target") || url.searchParams.get("slug") || defaultTarget,
      });
      const html = renderIssuesReportHtml({
        title: cfg.title,
        pipelineId: snap.selectedPipeline,
        targetId: snap.selectedTarget || "default",
        issues: snap.issues || [],
      });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (url.pathname === "/api/health") {
      const cfg = getConfig();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          service: "icm-monitor",
          version: VERSION,
          repoRoot: cfg.repoRoot,
          configPath: cfg.configPath,
          discovered: cfg.discovered,
          pipelines: cfg.pipelines.map((p) => p.id),
        })
      );
      return;
    }

    if (url.pathname === "/api/pipelines") {
      const cfg = getConfig();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ title: cfg.title, pipelines: buildPipelineList(cfg) }));
      return;
    }

    if (url.pathname === "/api/history") {
      const cfg = getConfig();
      const snap = buildSnapshot(cfg, {
        pipelineId: url.searchParams.get("pipeline") || defaultPipeline,
        targetId: url.searchParams.get("target") || url.searchParams.get("slug") || defaultTarget,
      });
      const limit = Number(url.searchParams.get("limit")) || 20;
      const runs = (snap.history || []).slice(0, limit);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          pipelineId: snap.selectedPipeline,
          targetId: snap.selectedTarget || "default",
          runs,
          trends: summarizeHistoryTrends(runs),
        })
      );
      return;
    }

    if (url.pathname === "/api/state") {
      const cfg = getConfig();
      const snap = buildSnapshot(cfg, {
        pipelineId: url.searchParams.get("pipeline") || defaultPipeline,
        targetId: url.searchParams.get("target") || url.searchParams.get("slug") || defaultTarget,
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(snap));
      return;
    }

    if (url.pathname === "/api/events") {
      const pipelineId = url.searchParams.get("pipeline") || defaultPipeline;
      const targetId = url.searchParams.get("target") || url.searchParams.get("slug") || defaultTarget;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      let lastHash = "";
      const sendState = () => {
        try {
          const cfg = getConfig();
          const snap = buildSnapshot(cfg, { pipelineId, targetId });
          const { serverTime, ...hashable } = snap;
          const hash = JSON.stringify(hashable);
          if (hash !== lastHash) {
            lastHash = hash;
            res.write(`data: ${JSON.stringify(snap)}\n\n`);
          }
        } catch (err) {
          res.write(`event: monitor-error\ndata: ${JSON.stringify({ message: err.message })}\n\n`);
        }
      };

      let watchDirs = [];
      try {
        watchDirs = resolveWatchDirs(getConfig(), { pipelineId, targetId });
      } catch {}

      const watcher = createTargetWatcher({
        dirs: watchDirs,
        onChange: sendState,
        debounceMs,
        pollIntervalMs,
        useWatch,
        ...(watchFn ? { watchFn } : {}),
      });
      sendState();
      const pingTimer = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), 10000);

      req.on("close", () => {
        watcher.close();
        clearInterval(pingTimer);
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  return server;
}
