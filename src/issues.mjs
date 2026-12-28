/**
 * Deduplicated extraction and HTML rendering for pipeline issues encountered and fixed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function trimWords(text, maxWords = 35) {
  const words = String(text ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length <= maxWords) return words.join(" ");
  return `${words.slice(0, maxWords).join(" ").replace(/[.,;:]+$/, "")}...`;
}

function normalizeKey(stage, target, summary) {
  const t = String(target || "").replace(/\s+/g, " ").trim().toLowerCase();
  const s = String(summary || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
  return `${stage}|${t}|${s}`;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function parseIssuesMarkdown(mdPath) {
  if (!existsSync(mdPath)) return [];
  const lines = readFileSync(mdPath, "utf8").split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    if (!line.startsWith("|") || /^\|\s*(?:Stage|---)/.test(line)) continue;
    const cols = line.split("|").slice(1, -1).map((c) => c.trim().replace(/^`|`$/g, ""));
    if (cols.length < 5) continue;
    const [stage, severity, target, summary, status] = cols;
    if (!stage || !summary) continue;
    items.push({
      stage,
      severity: severity || "error",
      target: target === "-" ? "" : target,
      summary: trimWords(summary, 35),
      status: status || "fixed",
    });
  }
  return items;
}

function scanLogFailure(logPath) {
  if (!existsSync(logPath)) return "";
  const lines = readFileSync(logPath, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const failLine = lines.find((l) => /^FAIL\b/i.test(l));
  if (!failLine) return "";
  const extra = lines.filter((l) => /conflict|error|failed|missing/i.test(l) && l !== failLine).slice(0, 2);
  return extra.length ? `${failLine} (${extra.join("; ")})` : failLine;
}

function collectFallbackDiskIssues({ stateDir, targetId, stageStates, issuesConfig, coveredStages }) {
  const out = [];
  const receiptsDir = join(stateDir, issuesConfig.receiptsDir || "receipts");
  const logsDir = join(stateDir, issuesConfig.logsDir || "logs");
  if (!existsSync(receiptsDir)) return out;

  let fixRe;
  try {
    fixRe = new RegExp(issuesConfig.fixReceiptPattern || "(?:^fixer-|-fix-|-retry-|integrator-)", "i");
  } catch {
    fixRe = /(?:^fixer-|-fix-|-retry-|integrator-)/i;
  }

  let stageDirs = [];
  try {
    stageDirs = readdirSync(receiptsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return out;
  }

  for (const stage of stageDirs) {
    if (coveredStages.has(stage)) continue;
    if (stageStates?.[stage]?.status !== "pass") continue;

    const dir = join(receiptsDir, stage);
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      continue;
    }

    const fixFiles = files.filter((f) => fixRe.test(f));
    if (!fixFiles.length) continue;

    const logFail = scanLogFailure(join(logsDir, `${stage}.log`));
    const notes = [];
    let target = targetId || "";
    for (const fn of fixFiles) {
      try {
        const rec = JSON.parse(readFileSync(join(dir, fn), "utf8"));
        if (rec?.note) notes.push(rec.note);
        if (rec?.path && !/tasks\/task-/i.test(rec.path)) target = rec.path;
      } catch {}
    }

    const combined = logFail && notes.length
      ? `${logFail} - Resolved: ${notes.join(" ")}`
      : notes.join(" ") || logFail;
    if (!combined) continue;

    out.push({
      stage,
      severity: "gate",
      target,
      summary: trimWords(combined, 35),
      status: "fixed",
    });
  }
  return out;
}

export function collectIssuesReport({ stateDir, targetId, stageStates = {}, issuesConfig = {}, live = null }) {
  const seen = new Set();
  const items = [];
  const coveredStages = new Set();

  const add = (entry) => {
    if (!entry || !entry.summary) return;
    const summary = trimWords(entry.summary, 35);
    const key = entry.key || normalizeKey(entry.stage || "", entry.target || "", summary);
    if (seen.has(key)) return;
    seen.add(key);
    if (entry.stage) coveredStages.add(entry.stage);
    items.push({
      stage: entry.stage || "pipeline",
      severity: entry.severity || "error",
      target: entry.target || "",
      summary,
      status: entry.status || "fixed",
    });
  };

  if (live && Array.isArray(live.issues)) {
    for (const item of live.issues) add(item);
  }

  const mdPath = join(stateDir, issuesConfig.reportFile || "issues-report.md");
  for (const item of parseIssuesMarkdown(mdPath)) add(item);

  for (const item of collectFallbackDiskIssues({ stateDir, targetId, stageStates, issuesConfig, coveredStages })) {
    add(item);
  }

  return items;
}

export function renderIssuesReportHtml({ title = "ICM Pipeline Monitor", pipelineId = "default", targetId = "default", issues = [] }) {
  const fixed = (issues || []).filter((i) => i.status === "fixed");
  const backHref = `/?pipeline=${encodeURIComponent(pipelineId)}&target=${encodeURIComponent(targetId)}`;
  const rows = fixed.length
    ? fixed.map((i) => `<tr>
        <td><code>${esc(i.stage)}</code></td>
        <td><span class="badge">${esc(i.severity)}</span></td>
        <td>${i.target ? `<code>${esc(i.target)}</code>` : `<span class="muted">-</span>`}</td>
        <td>${esc(i.summary)}</td>
        <td><span class="ok">fixed</span></td>
      </tr>`).join("")
    : `<tr><td colspan="5" class="muted">No encountered-and-fixed issues recorded for this run.</td></tr>`;

  return `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark light" />
    <title>Issues Fixed · ${esc(targetId)} · ${esc(title)}</title>
    <style>
      :root { color-scheme: dark; --bg: #0a0a0a; --surface: #121212; --surface-2: #181818; --border: #2a2a2a; --text: #ededeb; --muted: #9a9a95; --accent: #00ff41; --accent-soft: rgba(0, 255, 65, 0.14); --warn: #ffb020; --warn-soft: rgba(255, 176, 32, 0.14); --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace; --sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      :root[data-theme="light"] { color-scheme: light; --bg: #f4f4f0; --surface: #ffffff; --surface-2: #eaeae4; --border: #d0d0c7; --text: #161614; --muted: #5a5a54; --accent: #006a0d; --accent-soft: rgba(0, 106, 13, 0.1); --warn: #9a6000; --warn-soft: rgba(154, 96, 0, 0.1); }
      * { box-sizing: border-box; }
      body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); line-height: 1.45; }
      .shell { max-width: 1080px; margin: 0 auto; padding: 20px 24px 40px; }
      header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
      .brand { font-family: var(--mono); font-size: 15px; font-weight: 700; }
      .brand .prompt { color: var(--accent); }
      .controls { display: flex; gap: 8px; align-items: center; }
      a.btn, button { font-family: var(--mono); font-size: 12px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 3px; background: var(--surface); color: var(--text); text-decoration: none; cursor: pointer; }
      a.btn:hover, button:hover { border-color: var(--accent); }
      .meta { margin: 16px 0; font-family: var(--mono); font-size: 12px; color: var(--muted); }
      .panel { border: 1px solid var(--border); border-radius: 3px; background: var(--surface); overflow-x: auto; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; }
      th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
      th { font-family: var(--mono); font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; background: var(--surface-2); }
      code { font-family: var(--mono); font-size: 12px; }
      .badge { font-family: var(--mono); font-size: 11px; padding: 2px 6px; border: 1px solid var(--warn); color: var(--warn); background: var(--warn-soft); border-radius: 3px; white-space: nowrap; }
      .ok { font-family: var(--mono); font-size: 11px; color: var(--accent); background: var(--accent-soft); border: 1px solid var(--accent); padding: 2px 6px; border-radius: 3px; text-transform: uppercase; }
      .muted { color: var(--muted); }
    </style>
  </head>
  <body>
    <div class="shell">
      <header>
        <div class="brand"><span class="prompt">&gt;_</span> Issues Encountered &amp; Fixed · ${esc(targetId)}</div>
        <div class="controls">
          <a class="btn" href="${esc(backHref)}">&larr; Back to Live Monitor</a>
          <button id="theme-toggle" type="button">Light</button>
        </div>
      </header>
      <p class="meta">Pipeline: ${esc(pipelineId)} · Deduplicated summary of errors and review findings fixed during execution (${esc(fixed.length)} item${fixed.length === 1 ? "" : "s"}).</p>
      <div class="panel">
        <table>
          <thead><tr><th>Stage</th><th>Type</th><th>Target</th><th>Issue &amp; Resolution</th><th>Status</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
    <script>
      const btn = document.getElementById("theme-toggle");
      btn.addEventListener("click", () => {
        const root = document.documentElement;
        const next = root.dataset.theme === "dark" ? "light" : "dark";
        root.dataset.theme = next;
        btn.textContent = next === "dark" ? "Light" : "Dark";
      });
    </script>
  </body>
</html>`;
}
