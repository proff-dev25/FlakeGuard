/**
 * FlakeGuard — rendering: version probe, ANSI tables (NO_COLOR respected),
 * Markdown + CSV exports for the flake report.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isActiveEntry, isExpiredEntry } from "./rules";
import type { FlakeSnapshot, Finding, HeatmapData, OwnerRollup, Policy, QuarantineEntry, Severity, TestScore, TestState } from "./types";

// PATH RULE: package root anchored to this module's URL — never process.cwd().
const ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url));

export function getVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT_DIR, "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function reportToJson(snapshot: FlakeSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

// ── terminal rendering (ANSI colors, NO_COLOR respected) ────────────────────

const R = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const CYAN = "\x1b[36m";
const VIOLET = "\x1b[35m";
const RED = "\x1b[31m";
const ORANGE = "\x1b[38;5;208m";
const AMBER = "\x1b[33m";
const GRAY = "\x1b[90m";

const SEV_COLORS: Record<Severity, string> = {
  critical: RED,
  high: ORANGE,
  medium: AMBER,
  low: GRAY,
  info: "\x1b[37m",
};

const STATE_COLORS: Record<TestState, string> = {
  quarantined: VIOLET,
  failing: RED,
  flaky: ORANGE,
  stable: GREEN,
};

function colorEnabled(): boolean {
  return !process.env.NO_COLOR;
}

function paint(code: string, s: string): string {
  return colorEnabled() ? `${code}${s}${R}` : s;
}

function sevPaint(sev: Severity, s: string): string {
  return paint(SEV_COLORS[sev], s);
}

export function statePaint(state: TestState, s: string): string {
  return paint(STATE_COLORS[state], s);
}

function visibleWidth(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function table(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => visibleWidth(r[i] ?? ""))));
  const line = (cells: string[]): string =>
    cells.map((c, i) => `${c}${" ".repeat(Math.max(0, widths[i] - visibleWidth(c)))}`).join("  ");
  const out = [line(headers), widths.map((w) => "-".repeat(w)).join("  ")];
  for (const r of rows) out.push(line(r));
  return out;
}

export function fmtRate(x: number): string {
  return x.toFixed(2);
}

// ── summary / tables ─────────────────────────────────────────────────────────

export function summaryLines(snapshot: FlakeSnapshot, storeDir?: string): string[] {
  const s = snapshot.stats;
  const sev = [
    sevPaint("critical", `critical ${s.bySeverity.critical}`),
    sevPaint("high", `high ${s.bySeverity.high}`),
    sevPaint("medium", `medium ${s.bySeverity.medium}`),
    sevPaint("low", `low ${s.bySeverity.low}`),
    sevPaint("info", `info ${s.bySeverity.info}`),
  ].join(paint(DIM, " · "));
  const states = [
    statePaint("flaky", `flaky ${s.flaky}`),
    statePaint("failing", `failing ${s.failing}`),
    statePaint("quarantined", `quarantined ${s.quarantined}`),
    statePaint("stable", `stable ${s.stable}`),
  ].join(paint(DIM, " · "));
  return [
    `${paint(BOLD, "FlakeGuard")} v${snapshot.meta.version} — flake report${storeDir ? paint(DIM, ` (store: ${storeDir})`) : ""}`,
    `runs ingested: ${s.runsIngested} · tests tracked: ${s.testsTracked} · worst score ${s.worstScore}`,
    `states: ${states}`,
    `findings: ${snapshot.findings.length} — ${sev}`,
  ];
}

/** The leaderboard: testKey, suite, runs, flips, score, state, owner. */
export function leaderboardTable(tests: TestScore[]): string[] {
  const rows = tests.map((t) => [
    truncate(t.testKey, 58),
    t.suite,
    String(t.runs),
    String(t.flips),
    t.score >= 60 ? sevPaint("critical", String(t.score)) : t.score >= 25 ? sevPaint("high", String(t.score)) : String(t.score),
    statePaint(t.state, t.state),
    t.owner ?? paint(GRAY, "(unmapped)"),
  ]);
  return table(["TEST", "SUITE", "RUNS", "FLIPS", "SCORE", "STATE", "OWNER"], rows);
}

export function findingsTable(findings: Finding[]): string[] {
  const rows = findings.map((f) => [
    sevPaint(f.severity, f.code),
    sevPaint(f.severity, f.severity),
    truncate(f.test ?? "—", 52),
    truncate(f.detail, 76),
  ]);
  return table(["CODE", "SEVERITY", "TEST", "DETAIL"], rows);
}

export function quarantineTable(entries: QuarantineEntry[], nowMs: number): string[] {
  const rows = entries.map((e) => {
    const status = isActiveEntry(e, nowMs)
      ? paint(VIOLET, "active")
      : isExpiredEntry(e, nowMs)
        ? paint(RED, "expired")
        : paint(GRAY, "lifted");
    return [
      truncate(e.testKey, 52),
      e.rule,
      String(e.score),
      e.createdAt.slice(0, 10),
      e.expiresAt.slice(0, 10),
      status,
    ];
  });
  return table(["TEST", "RULE", "SCORE", "CREATED", "EXPIRES", "STATUS"], rows);
}

export function ownersTable(rollups: OwnerRollup[]): string[] {
  const rows = rollups.map((o) => [
    o.owner === "(unmapped)" ? paint(ORANGE, o.owner) : o.owner,
    String(o.tests),
    String(o.flaky),
    String(o.failing),
    String(o.quarantined),
    String(o.worstScore),
    truncate(o.worstTest ?? "—", 48),
  ]);
  return table(["OWNER", "TESTS", "FLAKY", "FAILING", "QUARANTINED", "WORST", "WORST TEST"], rows);
}

export function heatmapText(h: HeatmapData): string[] {
  if (h.weeks.length === 0 || h.suites.length === 0) {
    return ["  (no problem tests in the store — the grid is empty)"];
  }
  const headers = ["SUITE", ...h.weeks];
  const rows = h.suites.map((suite, i) => [
    suite,
    ...h.grid[i].map((n) => {
      if (n <= 0) return paint(DIM, "·");
      const ratio = h.max > 0 ? n / h.max : 0;
      return ratio >= 0.67 ? paint(RED, String(n)) : ratio >= 0.34 ? paint(ORANGE, String(n)) : paint(VIOLET, String(n));
    }),
  ]);
  return table(headers, rows);
}

export function policyLines(policy: Policy): string[] {
  const spec: Array<[keyof Policy, string]> = [
    ["flakeScoreThreshold", "score ≥ this marks a test flaky"],
    ["minRuns", "minimum counted runs before evidence is trusted"],
    ["autoQuarantineScore", "score ≥ this auto-quarantines (ingest + apply)"],
    ["quarantineDays", "quarantine lifetime in days"],
    ["retryBudget", "retries tolerated per run before F004"],
    ["maxFailingRuns", "longest failure streak tolerated before F002"],
  ];
  return spec.map(([key, hint]) => `  ${paint(CYAN, key)}: ${paint(BOLD, String(policy[key]))}${paint(DIM, `  — ${hint}`)}`);
}

// ── markdown export (GET /api/export?format=md) ──────────────────────────────

function mdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function snapshotToMarkdown(snapshot: FlakeSnapshot, ledger: QuarantineEntry[] = []): string {
  const s = snapshot.stats;
  const L: string[] = [];

  L.push("# FlakeGuard flake report");
  L.push("");
  L.push(
    `Generated by FlakeGuard v${snapshot.meta.version} at ${snapshot.meta.generatedAt} · ` +
      `${s.runsIngested} runs ingested · ${s.testsTracked} tests tracked · ${snapshot.findings.length} findings · worst score ${s.worstScore}`,
  );
  L.push("");
  L.push("## Summary");
  L.push("");
  L.push("| State | Tests |");
  L.push("| --- | --- |");
  L.push(`| flaky | ${s.flaky} |`);
  L.push(`| failing | ${s.failing} |`);
  L.push(`| quarantined | ${s.quarantined} |`);
  L.push(`| stable | ${s.stable} |`);
  L.push("");
  L.push("| Severity | Findings |");
  L.push("| --- | --- |");
  L.push(`| critical | ${s.bySeverity.critical} |`);
  L.push(`| high | ${s.bySeverity.high} |`);
  L.push(`| medium | ${s.bySeverity.medium} |`);
  L.push(`| low | ${s.bySeverity.low} |`);
  L.push(`| info | ${s.bySeverity.info} |`);
  L.push("");

  L.push("## Leaderboard");
  L.push("");
  L.push("| TEST | SUITE | RUNS | FLIPS | SCORE | STATE | OWNER |");
  L.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const t of snapshot.tests) {
    L.push(
      `| ${mdCell(t.testKey)} | ${t.suite} | ${t.runs} | ${t.flips} | ${t.score} | ${t.state} | ${mdCell(t.owner ?? "(unmapped)")} |`,
    );
  }
  L.push("");

  if (snapshot.findings.length > 0) {
    L.push("## Findings");
    L.push("");
    L.push("| CODE | SEVERITY | TEST | EVIDENCE | FIX |");
    L.push("| --- | --- | --- | --- | --- |");
    for (const f of snapshot.findings) {
      L.push(`| ${mdCell(f.code)} | ${f.severity} | ${mdCell(f.test ?? "—")} | ${mdCell(f.evidence)} | ${mdCell(f.fix)} |`);
    }
    L.push("");
  }

  L.push("## Quarantine board");
  L.push("");
  if (ledger.length === 0) {
    L.push("_The quarantine ledger is empty._");
    L.push("");
  } else {
    L.push("| TEST | RULE | SCORE | CREATED | EXPIRES | STATUS |");
    L.push("| --- | --- | --- | --- | --- | --- |");
    const nowMs = Date.now();
    for (const e of ledger) {
      const status = isActiveEntry(e, nowMs) ? "active" : isExpiredEntry(e, nowMs) ? "expired" : "lifted";
      L.push(
        `| ${mdCell(e.testKey)} | ${mdCell(e.rule)} | ${e.score} | ${e.createdAt.slice(0, 10)} | ${e.expiresAt.slice(0, 10)} | ${status} |`,
      );
    }
    L.push("");
  }
  return L.join("\n");
}

// ── csv export (per-test rows, RFC-style escaping) ───────────────────────────

function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function snapshotToCsv(snapshot: FlakeSnapshot): string {
  const header = [
    "test_key",
    "file",
    "name",
    "suite",
    "runs",
    "passed",
    "failed",
    "skipped",
    "flips",
    "max_fail_streak",
    "retried_runs",
    "max_retries",
    "flip_rate",
    "fail_rate",
    "retry_rate",
    "flip_rate_w",
    "fail_rate_w",
    "retry_rate_w",
    "score",
    "state",
    "owner",
    "first_seen",
    "last_seen",
  ];
  const lines = [header.join(",")];
  for (const t of snapshot.tests) {
    lines.push(
      [
        csvCell(t.testKey),
        csvCell(t.file),
        csvCell(t.name),
        csvCell(t.suite),
        String(t.runs),
        String(t.passed),
        String(t.failed),
        String(t.skipped),
        String(t.flips),
        String(t.maxFailStreak),
        String(t.retriedRuns),
        String(t.maxRetries),
        fmtRate(t.flipRate),
        fmtRate(t.failRate),
        fmtRate(t.retryRate),
        fmtRate(t.flipRateW),
        fmtRate(t.failRateW),
        fmtRate(t.retryRateW),
        String(t.score),
        t.state,
        csvCell(t.owner ?? ""),
        t.firstSeen,
        t.lastSeen,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
