"""Zero-dependency issue tracking and concise Markdown report writer for icm-monitor."""
import os
import re


def trim_words(text, max_words=35):
    """Collapse whitespace and cap text to at most max_words words."""
    words = re.sub(r"\s+", " ", str(text or "")).strip().split(" ")
    words = [w for w in words if w]
    if len(words) <= max_words:
        return " ".join(words)
    return " ".join(words[:max_words]).rstrip(".,;:") + "..."


def normalize_key(stage, target, summary):
    """Build a stable deduplication key from stage, target, and summary prefix."""
    t = re.sub(r"\s+", " ", str(target or "")).strip().lower()
    s = re.sub(r"[^a-z0-9]+", " ", str(summary or "").lower()).strip()[:80]
    return f"{stage}|{t}|{s}"


def upsert_issue(issues, *, stage, summary, severity="error", target="", status="fixed", key=None, at=None):
    """Insert or update a deduplicated issue entry."""
    clean_summary = trim_words(summary, 35)
    if not clean_summary:
        return issues
    dedup_key = key or normalize_key(stage, target, clean_summary)
    for item in issues:
        if item.get("key") == dedup_key:
            item["summary"] = clean_summary
            item["severity"] = severity or item.get("severity", "error")
            if target:
                item["target"] = target
            item["status"] = status
            if at:
                item["updatedAt"] = at
            return issues
    entry = {
        "key": dedup_key,
        "stage": stage,
        "severity": severity,
        "target": target or "",
        "summary": clean_summary,
        "status": status,
    }
    if at:
        entry["at"] = at
        entry["updatedAt"] = at
    issues.append(entry)
    return issues


def resolve_stage_issues(issues, stage, at=None):
    """Mark any open issues in the given stage as fixed."""
    for item in issues:
        if item.get("stage") == stage and item.get("status") != "fixed":
            item["status"] = "fixed"
            if at:
                item["updatedAt"] = at
    return issues


def write_issues_report(report_path, target_id, issues):
    """Write issues-report.md from deduplicated fixed issues."""
    fixed = [i for i in issues if i.get("status") == "fixed"]
    if not fixed:
        return None
    lines = [
        f"# Issues Encountered & Fixed: {target_id}",
        "",
        f"Total Fixed: {len(fixed)}",
        "",
        "| Stage | Type | Target | Summary | Status |",
        "|---|---|---|---|---|",
    ]
    for item in fixed:
        stage = str(item.get("stage") or "").replace("|", "/")
        sev = str(item.get("severity") or "error").replace("|", "/")
        target = str(item.get("target") or "-").replace("|", "/")
        summary = trim_words(item.get("summary") or "", 35).replace("|", "/")
        lines.append(f"| `{stage}` | {sev} | `{target}` | {summary} | fixed |")
    parent = os.path.dirname(report_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(report_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    return report_path
