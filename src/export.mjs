/**
 * Standalone static HTML snapshot exporter (--export <file.html>).
 * Embeds the snapshot JSON directly into the single-file UI so archived CI reports work offline.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const uiPath = join(__dirname, "ui", "index.html");

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function renderStaticExportHtml(snapshot) {
  const template = readFileSync(uiPath, "utf8");
  const payload = `<script id="icm-static-snapshot" type="application/json">${safeJsonForScript(snapshot)}</script>`;
  if (template.includes("<!-- __ICM_STATIC_SNAPSHOT__ -->")) {
    return template.replace("<!-- __ICM_STATIC_SNAPSHOT__ -->", payload);
  }
  return template.replace("</head>", `${payload}\n  </head>`);
}

export function writeStaticExport(snapshot, outputPath) {
  const abs = resolve(outputPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, renderStaticExportHtml(snapshot), "utf8");
  return abs;
}
