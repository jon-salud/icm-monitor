/**
 * Debounced recursive fs.watch helper with automatic polling fallback.
 *
 * Watches the deduplicated root directories for a monitor target (stateDir / targetDir),
 * ignores temp files and build/cache directories, coalesces bursts with a debounce timer,
 * and falls back cleanly to setInterval polling when recursive fs.watch is unavailable
 * or emits an error.
 */
import { existsSync, watch as fsWatch } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export const DEFAULT_DEBOUNCE_MS = 120;
export const DEFAULT_POLL_INTERVAL_MS = 1500;

export const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".gradle",
  ".kotlin",
  "build",
  "dist",
  ".wrangler",
  "__pycache__",
]);

export function shouldIgnoreWatchPath(filename, ignoredDirs = DEFAULT_IGNORED_DIRS) {
  if (!filename) return false;
  const normalized = String(filename).replaceAll("\\", "/");
  if (normalized.endsWith(".tmp")) return true;
  const parts = normalized.split("/");
  return parts.some((part) => part && ignoredDirs.has(part));
}

export function dedupeWatchRoots(dirs) {
  const unique = [...new Set((dirs || []).filter((d) => d && existsSync(d)).map((d) => resolve(d)))];
  unique.sort((a, b) => a.length - b.length);
  const roots = [];
  for (const dir of unique) {
    const covered = roots.some((root) => {
      const rel = relative(root, dir);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
    if (!covered) roots.push(dir);
  }
  return roots;
}

export function createTargetWatcher({
  dirs = [],
  onChange,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  ignoredDirs = DEFAULT_IGNORED_DIRS,
  useWatch = true,
  watchFn = fsWatch,
  onFallback = null,
} = {}) {
  let closed = false;
  let mode = "watch";
  let debounceTimer = null;
  let pollTimer = null;
  const watchers = [];

  const closeWatchers = () => {
    while (watchers.length > 0) {
      const w = watchers.pop();
      try {
        w.close?.();
      } catch {}
    }
  };

  const startPolling = (reason) => {
    if (closed || pollTimer) return;
    closeWatchers();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    mode = "poll";
    pollTimer = setInterval(() => {
      if (!closed) onChange();
    }, pollIntervalMs);
    onFallback?.(reason);
  };

  const scheduleChange = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!closed) onChange();
    }, debounceMs);
  };

  const roots = dedupeWatchRoots(dirs);

  if (!useWatch || roots.length === 0) {
    startPolling(!useWatch ? new Error("watch disabled") : new Error("no watchable directories"));
  } else {
    try {
      for (const root of roots) {
        const watcher = watchFn(root, { recursive: true }, (_eventType, filename) => {
          if (closed) return;
          if (shouldIgnoreWatchPath(filename, ignoredDirs)) return;
          scheduleChange();
        });
        watcher.on?.("error", (err) => startPolling(err));
        watchers.push(watcher);
      }
    } catch (err) {
      startPolling(err);
    }
  }

  return {
    get mode() {
      return mode;
    },
    get roots() {
      return mode === "watch" ? roots : [];
    },
    close() {
      if (closed) return;
      closed = true;
      closeWatchers();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },
  };
}
