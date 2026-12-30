/**
 * Zero-dependency HTTP + SSE server for icm-monitor.
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { summarizeHistoryTrends } from "./history.mjs";
import { renderIssuesReportHtml } from "./issues.mjs";
import { buildPipelineList, buildSnapshot } from "./snapshot.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiPath = join(__dirname, "ui", "index.html");
const VERSION = "1.0.0";

export function createMonitorServer({
  repoRoot,
  configPath = null,
  defaultPipeline = "",
  defaultTarget = "",
  port = 4173,
  host = "127.0.0.1",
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

      sendState();
      const pollTimer = setInterval(sendState, 1500);
      const pingTimer = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), 10000);

      req.on("close", () => {
        clearInterval(pollTimer);
        clearInterval(pingTimer);
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  return server;
}
