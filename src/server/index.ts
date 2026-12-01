import express from "express";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { detectAndParse, toRunRecords } from "../engine/ingest";
import { appendRuns, loadQuarantine, loadRuns, savePolicy, saveQuarantine, saveState } from "../engine/store";
import {
  DATA_DIR,
  FIXTURE_DIR,
  applyQuarantine,
  buildCurrentSnapshot,
  buildTrends,
  ensureFixtureState,
  ingestPaths,
  restoreFixtureState,
  resolveIngestTarget,
} from "../engine/index";
import { getVersion, reportToJson, snapshotToCsv, snapshotToMarkdown } from "../engine/reporter";
import { validatePolicyFields } from "../engine/policy";
import { isExpiredEntry, isActiveEntry } from "../engine/rules";
import { renderMarkdown } from "../md";
import type { FlakeSnapshot, Policy } from "../engine/types";

// ── PATH RULE ────────────────────────────────────────────────────────────────
// Every filesystem path anchors to this module's URL — NEVER process.cwd() —
// so the server runs from any cwd.
const HERE = fileURLToPath(new URL(".", import.meta.url)); // .../flakeguard/src/server/
const ROOT = resolve(HERE, "..", ".."); // .../flakeguard/
const UI_DIR = join(ROOT, "src", "ui");
const DOCS_MD = join(ROOT, "docs", "DOCS.md");

const PORT = Number(process.env.PORT) || 3109;
const BOOT_MS = Date.now();

// ── INGEST HISTORY (in-memory ring buffer, newest first) ─────────────────────
// Pro feature: every ingest (boot seed, user ingest, paste or fixture reset)
// is recorded so the UI can list and revisit recent snapshots.
interface HistoryEntry {
  id: number;
  at: string;
  source: string;
  runs: number;
  tests: number;
  summary: string;
  snapshot: FlakeSnapshot;
}
const HISTORY_LIMIT = 8;
const history: HistoryEntry[] = [];
let historySeq = 0;

function recordHistory(snapshot: FlakeSnapshot, source: string, runsAdded = 0): void {
  history.unshift({
    id: ++historySeq,
    at: snapshot.meta.generatedAt,
    source,
    runs: runsAdded,
    tests: snapshot.stats.testsTracked,
    summary: `${snapshot.stats.runsIngested} runs · ${snapshot.stats.testsTracked} tests · ${snapshot.findings.length} findings · worst ${snapshot.stats.worstScore}`,
    snapshot,
  });
  if (history.length > HISTORY_LIMIT) history.pop();
}

function currentSnapshot(): FlakeSnapshot {
  return buildCurrentSnapshot(DATA_DIR, new Date());
}

// Boot — seed the bundled fixture when the store is empty; never crash on failure.
let bootSource = "boot (existing store)";
try {
  const { seeded } = ensureFixtureState(DATA_DIR, FIXTURE_DIR);
  if (seeded) bootSource = "boot (fixture seed)";
  recordHistory(currentSnapshot(), bootSource);
} catch (err) {
  console.error("[flakeguard] boot seed failed:", err);
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
app.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const h =
  (fn: express.RequestHandler): express.RequestHandler =>
  (req, res, next) => {
    // Promise.resolve().then(...) also catches synchronous throws from fn.
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) res.status(500).json({ error: message });
        else next(err);
      });
  };

app.get(
  "/api/health",
  h((_req, res) => {
    const snapshot = currentSnapshot();
    const ledger = loadQuarantine(DATA_DIR);
    res.json({
      ok: true,
      name: "flakeguard",
      version: getVersion(),
      uptimeSec: Math.round((Date.now() - BOOT_MS) / 1000),
      runsIngested: snapshot.stats.runsIngested,
      testsTracked: snapshot.stats.testsTracked,
      activeQuarantines: ledger.filter((e) => isActiveEntry(e, Date.now())).length,
      flaky: snapshot.stats.flaky,
      worstScore: snapshot.stats.worstScore,
    });
  }),
);

app.get(
  "/api/report",
  h((_req, res) => {
    res.json(currentSnapshot());
  }),
);

app.post(
  "/api/ingest",
  h((req, res) => {
    const body = (req.body ?? {}) as { path?: unknown; json?: unknown; suite?: unknown };
    const suite = typeof body.suite === "string" && body.suite.trim() !== "" ? body.suite.trim() : undefined;
    try {
      if (typeof body.path === "string" && body.path.trim() !== "") {
        const target = resolveIngestTarget(body.path);
        const outcome = ingestPaths(DATA_DIR, [target], { suite });
        recordHistory(outcome.snapshot, target, outcome.added);
        res.json({ added: outcome.added, duplicates: outcome.duplicates, autoQuarantined: outcome.autoQuarantined, results: outcome.results, snapshot: outcome.snapshot });
        return;
      }
      if (typeof body.json === "string" && body.json.trim() !== "") {
        const label = `paste:${body.json.length}b`;
        const outcome = ingestRawText(body.json, suite, label);
        recordHistory(outcome.snapshot, label, outcome.added);
        res.json({ added: outcome.added, duplicates: outcome.duplicates, autoQuarantined: outcome.autoQuarantined, results: outcome.results, snapshot: outcome.snapshot });
        return;
      }
      res.status(400).json({ error: 'missing body — send {"path": "<report file or dir>"} or {"json": "<raw report text>", "suite?": "web"}' });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

/** Ingest a pasted report (no backing file): parse → dedupe → auto-quarantine → persist. */
function ingestRawText(text: string, suite: string | undefined, label: string) {
  const parsed = detectAndParse(text, { suite });
  const records = toRunRecords(parsed, label, new Date().toISOString());
  const append = appendRuns(DATA_DIR, records);
  // Auto-quarantine at ingest time (documented in DOCS.md).
  const ledger = loadQuarantine(DATA_DIR);
  const { ledger: next, applied } = applyQuarantine(currentSnapshot(), ledger, new Date());
  if (applied.length > 0) saveQuarantine(DATA_DIR, next);
  const snapshot = currentSnapshot();
  saveState(DATA_DIR, snapshot);
  const results = [
    {
      file: label,
      format: parsed.format,
      added: append.added,
      duplicates: append.duplicates,
      runs: records.length,
      tests: records.reduce((n, r) => n + r.tests.length, 0),
    },
  ];
  return { added: append.added, duplicates: append.duplicates, autoQuarantined: applied.length, results, snapshot };
}

app.post(
  "/api/reset",
  h((_req, res) => {
    const snapshot = restoreFixtureState(DATA_DIR, FIXTURE_DIR);
    recordHistory(snapshot, "fixture restore (POST /api/reset)");
    res.json({ reset: true, snapshot });
  }),
);

app.get(
  "/api/tests",
  h((_req, res) => {
    const snapshot = currentSnapshot();
    res.json({ generatedAt: snapshot.meta.generatedAt, policy: snapshot.policy, count: snapshot.tests.length, tests: snapshot.tests });
  }),
);

app.get(
  "/api/heatmap",
  h((_req, res) => {
    res.json(currentSnapshot().heatmap);
  }),
);

app.get(
  "/api/quarantine",
  h((_req, res) => {
    const ledger = loadQuarantine(DATA_DIR);
    const nowMs = Date.now();
    res.json({
      entries: ledger,
      active: ledger.filter((e) => isActiveEntry(e, nowMs)),
      expired: ledger.filter((e) => isExpiredEntry(e, nowMs)),
      activeCount: ledger.filter((e) => isActiveEntry(e, nowMs)).length,
      expiredCount: ledger.filter((e) => isExpiredEntry(e, nowMs)).length,
    });
  }),
);

app.post(
  "/api/quarantine/apply",
  h((_req, res) => {
    const snapshot = currentSnapshot();
    const ledger = loadQuarantine(DATA_DIR);
    const { ledger: next, applied } = applyQuarantine(snapshot, ledger, new Date());
    if (applied.length > 0) saveQuarantine(DATA_DIR, next);
    const fresh = currentSnapshot();
    saveState(DATA_DIR, fresh);
    res.json({ applied: applied.map((t) => ({ testKey: t.testKey, score: t.score })), snapshot: fresh });
  }),
);

app.get(
  "/api/owners",
  h((_req, res) => {
    res.json({ owners: currentSnapshot().owners });
  }),
);

app.get(
  "/api/policy",
  h((_req, res) => {
    res.json({ policy: currentSnapshot().policy });
  }),
);

app.post(
  "/api/policy",
  h((req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = currentSnapshot().policy;
    try {
      const next: Policy = validatePolicyFields(body, current);
      savePolicy(DATA_DIR, next);
      const snapshot = currentSnapshot();
      saveState(DATA_DIR, snapshot);
      res.json({ policy: next, snapshot });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

// Ingest history — newest first; includes the full stored snapshots for one-click revisit.
app.get(
  "/api/history",
  h((_req, res) => {
    res.json({
      entries: history.map((e) => ({ id: e.id, at: e.at, source: e.source, runs: e.runs, tests: e.tests, summary: e.summary, snapshot: e.snapshot })),
    });
  }),
);

// Report export — download the current snapshot as JSON, Markdown or CSV.
app.get(
  "/api/export",
  h((req, res) => {
    const snapshot = currentSnapshot();
    const format = req.query.format === "md" ? "md" : req.query.format === "csv" ? "csv" : "json";
    if (format === "md") {
      res.set("Content-Type", "text/markdown; charset=utf-8");
      res.set("Content-Disposition", 'attachment; filename="flakeguard-report.md"');
      res.send(snapshotToMarkdown(snapshot, loadQuarantine(DATA_DIR)));
      return;
    }
    if (format === "csv") {
      res.set("Content-Type", "text/csv; charset=utf-8");
      res.set("Content-Disposition", 'attachment; filename="flakeguard-tests.csv"');
      res.send(snapshotToCsv(snapshot));
      return;
    }
    res.set("Content-Type", "application/json; charset=utf-8");
    res.set("Content-Disposition", 'attachment; filename="flakeguard-snapshot.json"');
    res.send(reportToJson(snapshot));
  }),
);

app.get(
  "/api/docs",
  h((_req, res) => {
    const markdown = readFileSync(DOCS_MD, "utf8");
    res.json({ markdown, html: renderMarkdown(markdown) });
  }),
);

// v0.2 — weekly flake trends: buckets, top offenders, regressions, waste.
// Read-only — like every read endpoint it does NOT record ingest history.
app.get(
  "/api/trends",
  h((_req, res) => {
    const snapshot = currentSnapshot();
    const runs = loadRuns(DATA_DIR);
    res.json(buildTrends(runs, snapshot.tests, new Date()));
  }),
);

// v0.2 — CI gate over HTTP: mirrors `flakeguard gate --max-score N` exactly
// (default 50, 0–100 validated). Read-only — no history recorded.
app.get(
  "/api/gate",
  h((req, res) => {
    const raw = req.query["max-score"];
    const rawStr = raw === undefined ? "50" : Array.isArray(raw) ? String(raw[0]) : String(raw);
    const n = Number(rawStr);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      res.status(400).json({
        error: `invalid max-score "${rawStr}" — use a number between 0 and 100, e.g. /api/gate?max-score=50 (same as CLI: flakeguard gate --max-score 50)`,
      });
      return;
    }
    const snapshot = currentSnapshot();
    const ledger = loadQuarantine(DATA_DIR);
    const nowMs = Date.now();
    const failing = snapshot.tests.filter((t) => t.state !== "quarantined" && t.score > n);
    const expired = ledger.filter((e) => isExpiredEntry(e, nowMs));
    res.json({
      ok: failing.length === 0 && expired.length === 0,
      maxScore: n,
      checkedAt: new Date().toISOString(),
      failing: failing.map((t) => ({ testKey: t.testKey, score: t.score, state: t.state, owner: t.owner })),
      expiredQuarantines: expired.map((e) => ({ testKey: e.testKey, expiresAt: e.expiresAt })),
    });
  }),
);

function sendIndex(res: express.Response): void {
  let html = readFileSync(join(UI_DIR, "index.html"), "utf8");
  html = html.split("__XT_PORT__").join(String(PORT));
  if (html.includes("__XT_PORT__")) {
    // Template bug guard: placeholders must be replaced exactly once.
    res.status(500).json({ error: "UI template still contains __XT_PORT__ after replacement — template bug" });
    return;
  }
  res.type("html").send(html);
}

app.get("/", h((_req, res) => sendIndex(res)));
app.get("/index.html", h((_req, res) => sendIndex(res)));

app.use(express.static(UI_DIR));

app.use("/api", (_req, res) => {
  res.status(404).json({
    error: "not found",
    hint: "try /api/health, /api/report, /api/tests, /api/heatmap, /api/quarantine, POST /api/quarantine/apply, /api/owners, /api/policy, POST /api/ingest, POST /api/reset, /api/history, /api/export?format=json|md|csv, /api/trends, /api/gate?max-score=N, /api/docs",
  });
});

app.listen(PORT, () => {
  console.log(`[flakeguard] UI + API listening on http://localhost:${PORT}`);
});
