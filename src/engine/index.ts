/**
 * FlakeGuard — engine orchestration.
 *
 * buildSnapshot()   runs + policy + ledger + codeowners → the full FlakeSnapshot
 * applyQuarantine() policy-driven auto-quarantine over a snapshot
 * ingestPaths()     ingest report files/dirs (dedupe by runId, auto-quarantine, persist)
 * ensureFixtureState() / restoreFixtureState()  fixture boot & reset
 *
 * Determinism: given the same store contents, every snapshot is identical —
 * scores, states, findings, ids and ordering. Wall-clock appears in
 * meta.generatedAt, ingestedAt and quarantine timestamps; the `demo` command
 * pins `now` to DEMO_AS_OF_ISO so golden quarantine expiry (F003) is calendar-stable.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DATA_DIR, DEMO_AS_OF_ISO, FIXTURE_DIR, ROOT_DIR, demoAsOfDate, demoAsOfMs } from "./paths";
import { collectReportFiles, detectAndParse, toRunRecords } from "./ingest";
import type { DetectedReport, ReportFormat } from "./ingest";
import { parseCodeowners, ownerForFile } from "./owners";
import { computeMetrics, newestRunMs, parseTimeMs } from "./score";
import { isActiveEntry, applyRules, isExpiredEntry } from "./rules";
import { buildHeatmap } from "./heatmap";
import { getVersion } from "./reporter";
import {
  appendRuns,
  ensureDataDir,
  loadCodeownersText,
  loadPolicy as loadPolicyFromStore,
  loadQuarantine,
  loadRuns,
  removeStoreFile,
  saveCodeownersText,
  savePolicy,
  saveQuarantine,
  saveState,
  storeIsEmpty,
} from "./store";
import type {
  FlakeSnapshot,
  Occurrence,
  OwnerRollup,
  Policy,
  QuarantineEntry,
  RunRecord,
  SnapshotStats,
  TestScore,
  TestState,
} from "./types";

export { DATA_DIR, DEMO_AS_OF_ISO, FIXTURE_DIR, ROOT_DIR, demoAsOfDate, demoAsOfMs };

// ── snapshot builder ─────────────────────────────────────────────────────────

export interface BuildSnapshotInput {
  runs: RunRecord[];
  policy: Policy;
  ledger: QuarantineEntry[];
  codeownersText: string | null;
  now: Date;
}

function stateFor(t: TestScore, quarantinedKeys: Set<string>, policy: Policy): TestState {
  if (quarantinedKeys.has(t.testKey)) return "quarantined";
  if (t.failRateW >= 0.9 && t.runs >= policy.minRuns) return "failing";
  if (t.score >= policy.flakeScoreThreshold) return "flaky";
  return "stable";
}

export function buildSnapshot(input: BuildSnapshotInput): FlakeSnapshot {
  const nowMs = input.now.getTime();
  const runs = input.runs;

  // Recency anchor: the newest run in the store (any status).
  const newestMs = newestRunMs(runs.map((r) => r.startedAt));

  const ownerRules = parseCodeowners(input.codeownersText);
  const ownersConfigured = ownerRules.length > 0;
  const ownerOf = (file: string): string | null => ownerForFile(ownerRules, file);

  // Group occurrences per testKey, chronological (runs sorted, tests sorted within a run).
  const sortedRuns = [...runs].sort(
    (a, b) =>
      parseTimeMs(a.startedAt) - parseTimeMs(b.startedAt) ||
      (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
  );
  const grouped = new Map<string, { file: string; name: string; occ: Occurrence[] }>();
  for (const run of sortedRuns) {
    const tests = [...run.tests].sort(
      (a, b) =>
        `${a.file} › ${a.name}` < `${b.file} › ${b.name}`
          ? -1
          : `${a.file} › ${a.name}` > `${b.file} › ${b.name}`
            ? 1
            : 0,
    );
    for (const t of tests) {
      const testKey = `${t.file} › ${t.name}`;
      const g = grouped.get(testKey) ?? { file: t.file, name: t.name, occ: [] };
      g.occ.push({
        runId: run.runId,
        startedAt: run.startedAt,
        suite: run.suite,
        status: t.status,
        durationMs: t.durationMs,
        retries: t.retries,
      });
      grouped.set(testKey, g);
    }
  }

  const tests: TestScore[] = [...grouped.entries()]
    .map(([testKey, g]) => {
      const m = computeMetrics(g.occ, newestMs);
      const last = g.occ[g.occ.length - 1];
      return {
        testKey,
        file: g.file,
        name: g.name,
        suite: last.suite,
        runs: m.runs,
        passed: m.passed,
        failed: m.failed,
        skipped: m.skipped,
        flips: m.flips,
        maxFailStreak: m.maxFailStreak,
        retriedRuns: m.retriedRuns,
        maxRetries: m.maxRetries,
        flipRate: m.flipRate,
        failRate: m.failRate,
        retryRate: m.retryRate,
        flipRateW: m.flipRateW,
        failRateW: m.failRateW,
        retryRateW: m.retryRateW,
        score: m.score,
        state: "stable" as TestState,
        owner: ownerOf(g.file),
        firstSeen: g.occ[0].startedAt,
        lastSeen: last.startedAt,
        occurrences: g.occ,
      };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.testKey < b.testKey ? -1 : a.testKey > b.testKey ? 1 : 0),
    );

  const quarantinedKeys = new Set(
    input.ledger.filter((e) => isActiveEntry(e, nowMs)).map((e) => e.testKey),
  );
  for (const t of tests) t.state = stateFor(t, quarantinedKeys, input.policy);

  const findings = applyRules(tests, {
    policy: input.policy,
    ledger: input.ledger,
    ownersConfigured,
    nowMs,
    ownerFor: ownerOf,
  });

  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const byCode: Record<string, number> = {};
  for (const f of findings) {
    bySeverity[f.severity] += 1;
    byCode[f.code] = (byCode[f.code] ?? 0) + 1;
  }

  const stats: SnapshotStats = {
    runsIngested: runs.length,
    testsTracked: tests.length,
    flaky: tests.filter((t) => t.state === "flaky").length,
    failing: tests.filter((t) => t.state === "failing").length,
    quarantined: tests.filter((t) => t.state === "quarantined").length,
    stable: tests.filter((t) => t.state === "stable").length,
    worstScore: tests.reduce((m, t) => Math.max(m, t.score), 0),
    bySeverity,
    byCode,
  };

  return {
    meta: {
      tool: "flakeguard",
      version: getVersion(),
      generatedAt: input.now.toISOString(),
      runsIngested: runs.length,
      codeownersLoaded: ownersConfigured,
    },
    policy: input.policy,
    tests,
    findings,
    stats,
    owners: buildOwnerRollup(tests),
    heatmap: buildHeatmap(tests),
  };
}

// ── owner rollup ─────────────────────────────────────────────────────────────

export function buildOwnerRollup(tests: TestScore[]): OwnerRollup[] {
  const map = new Map<string, TestScore[]>();
  for (const t of tests) {
    const key = t.owner ?? "(unmapped)";
    const arr = map.get(key) ?? [];
    arr.push(t);
    map.set(key, arr);
  }
  const rollups: OwnerRollup[] = [...map.entries()].map(([owner, list]) => {
    const worst = [...list].sort((a, b) => b.score - a.score || (a.testKey < b.testKey ? -1 : 1))[0];
    return {
      owner,
      tests: list.length,
      flaky: list.filter((t) => t.state === "flaky").length,
      failing: list.filter((t) => t.state === "failing").length,
      quarantined: list.filter((t) => t.state === "quarantined").length,
      worstScore: worst?.score ?? 0,
      worstTest: worst?.testKey ?? null,
    };
  });
  // "(unmapped)" first (it is the actionable one), then by owner name.
  return rollups.sort((a, b) => {
    const au = a.owner === "(unmapped)" ? 0 : 1;
    const bu = b.owner === "(unmapped)" ? 0 : 1;
    return au - bu || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0);
  });
}

// ── quarantine apply ─────────────────────────────────────────────────────────

export interface ApplyResult {
  ledger: QuarantineEntry[];
  applied: TestScore[];
}

/**
 * Policy-driven auto-quarantine: every test with score ≥ policy.autoQuarantineScore
 * gets an active ledger entry (expiresAt = now + policy.quarantineDays).
 * Tests that already have an active entry are skipped — apply is idempotent.
 */
export function applyQuarantine(
  snapshot: FlakeSnapshot,
  ledger: QuarantineEntry[],
  now: Date,
): ApplyResult {
  const policy = snapshot.policy;
  const next = [...ledger];
  const activeKeys = new Set(
    ledger.filter((e) => isActiveEntry(e, now.getTime())).map((e) => e.testKey),
  );
  const applied: TestScore[] = [];
  for (const t of snapshot.tests) {
    if (t.score < policy.autoQuarantineScore) continue;
    if (activeKeys.has(t.testKey)) continue;
    next.push({
      testKey: t.testKey,
      reason: `auto: score ${t.score} ≥ autoQuarantineScore ${policy.autoQuarantineScore}`,
      score: t.score,
      rule: "auto-quarantine",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + policy.quarantineDays * 86_400_000).toISOString(),
      active: true,
    });
    activeKeys.add(t.testKey);
    applied.push(t);
  }
  return { ledger: next, applied };
}

// ── combined load ────────────────────────────────────────────────────────────

export interface StoreContents {
  runs: RunRecord[];
  policy: Policy;
  ledger: QuarantineEntry[];
  codeownersText: string | null;
}

export function loadAll(dataDir: string): StoreContents {
  return {
    runs: loadRuns(dataDir),
    policy: loadPolicyFromStore(dataDir),
    ledger: loadQuarantine(dataDir),
    codeownersText: loadCodeownersText(dataDir),
  };
}

export function buildCurrentSnapshot(dataDir: string, now: Date = new Date()): FlakeSnapshot {
  const { runs, policy, ledger, codeownersText } = loadAll(dataDir);
  return buildSnapshot({ runs, policy, ledger, codeownersText, now });
}

// ── ingest pipeline ──────────────────────────────────────────────────────────

export interface IngestFileResult {
  file: string;
  format: ReportFormat | "error";
  added: number;
  duplicates: number;
  tests: number;
  runs: number;
  error?: string;
}

export interface IngestOutcome {
  results: IngestFileResult[];
  added: number;
  duplicates: number;
  autoQuarantined: number;
  snapshot: FlakeSnapshot;
}

export interface IngestOptions {
  /** override the derived suite name (paste path) */
  suite?: string;
  /** run the policy-driven auto-quarantine after ingest (default true) */
  autoQuarantine?: boolean;
  /** label for pasted reports (no backing file) */
  sourceLabel?: string;
}

/**
 * Ingest report files or directories: detect → parse → dedupe by runId →
 * append → auto-quarantine → persist the derived state.json.
 */
export function ingestPaths(dataDir: string, targets: string[], opts: IngestOptions = {}): IngestOutcome {
  const ingestedAt = new Date().toISOString();
  const results: IngestFileResult[] = [];
  const pending: RunRecord[] = [];

  for (const target of targets) {
    const files = collectReportFiles(target); // handles both files and dirs
    if (files.length === 0) {
      results.push({ file: target, format: "error", added: 0, duplicates: 0, tests: 0, runs: 0, error: "no report files found" });
      continue;
    }
    for (const f of files) {
      try {
        const text = readFileSync(f.abs, "utf8");
        const parsed = detectAndParse(text, { suite: opts.suite });
        const sourceFile = opts.sourceLabel ?? f.abs;
        const records = toRunRecords(parsed, sourceFile, ingestedAt);
        pending.push(...records);
        results.push({
          file: f.rel,
          format: parsed.format,
          added: records.length,
          duplicates: 0,
          runs: records.length,
          tests: records.reduce((n, r) => n + r.tests.length, 0),
        });
      } catch (err) {
        results.push({
          file: f.rel,
          format: "error",
          added: 0,
          duplicates: 0,
          runs: 0,
          tests: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const append = appendRuns(dataDir, pending);
  // per-file added/duplicates attribution: whole-batch dedupe keeps it simple —
  // report the batch totals on the summary and keep per-file "seen" counts.
  const snapshotNoQ = buildCurrentSnapshotAfter(dataDir);
  let autoQuarantined = 0;
  let snapshot = snapshotNoQ;
  if (opts.autoQuarantine !== false) {
    const ledger = loadQuarantine(dataDir);
    const { ledger: next, applied } = applyQuarantine(snapshot, ledger, new Date());
    if (applied.length > 0) {
      saveQuarantine(dataDir, next);
      snapshot = buildCurrentSnapshotAfter(dataDir);
    }
    autoQuarantined = applied.length;
  }
  saveState(dataDir, snapshot);

  return {
    results,
    added: append.added,
    duplicates: append.duplicates,
    autoQuarantined,
    snapshot,
  };
}

function buildCurrentSnapshotAfter(dataDir: string): FlakeSnapshot {
  return buildCurrentSnapshot(dataDir, new Date());
}

// ── fixture boot / reset ─────────────────────────────────────────────────────

export interface FixtureSeed {
  comment?: string;
  entries?: QuarantineEntry[];
}

/**
 * Seed the fixture's quarantine ledger + CODEOWNERS into a store.
 * Used by the demo (isolated temp store) and by fixture boot/reset.
 */
export function seedFixtureExtras(dataDir: string, fixtureDir: string = FIXTURE_DIR): void {
  const cowPath = join(fixtureDir, "CODEOWNERS");
  if (existsSync(cowPath)) saveCodeownersText(dataDir, readFileSync(cowPath, "utf8"));
  const seedPath = join(fixtureDir, "quarantine.seed.json");
  if (existsSync(seedPath)) {
    try {
      const seed = JSON.parse(readFileSync(seedPath, "utf8")) as FixtureSeed;
      if (Array.isArray(seed.entries)) saveQuarantine(dataDir, seed.entries);
    } catch {
      // a broken seed file must not crash the boot
    }
  }
}

/**
 * Full fixture-only state: wipe the store, seed policy + codeowners + ledger
 * from the bundled fixture, ingest the fixture runs, auto-quarantine, persist.
 * Used by POST /api/reset (and by ensureFixtureState on an empty store).
 */
export function restoreFixtureState(dataDir: string = DATA_DIR, fixtureDir: string = FIXTURE_DIR): FlakeSnapshot {
  ensureDataDir(dataDir);
  removeStoreFile(dataDir, "runsFile");
  removeStoreFile(dataDir, "policyFile");
  removeStoreFile(dataDir, "quarantineFile");
  removeStoreFile(dataDir, "stateFile");
  removeStoreFile(dataDir, "codeownersFile");
  savePolicy(dataDir, loadPolicyFromStore(dataDir)); // write the defaults
  seedFixtureExtras(dataDir, fixtureDir);
  const runsDir = join(fixtureDir, "runs");
  if (existsSync(runsDir)) {
    ingestPaths(dataDir, [runsDir], { autoQuarantine: false });
  }
  const { runs, policy, ledger, codeownersText } = loadAll(dataDir);
  let snapshot = buildSnapshot({ runs, policy, ledger, codeownersText, now: new Date() });
  const { ledger: next, applied } = applyQuarantine(snapshot, ledger, new Date());
  if (applied.length > 0) {
    saveQuarantine(dataDir, next);
    snapshot = buildCurrentSnapshotAfter(dataDir);
  }
  saveState(dataDir, snapshot);
  return snapshot;
}

/** Boot helper: seed fixture-only state when (and only when) the store is empty. */
export function ensureFixtureState(dataDir: string = DATA_DIR, fixtureDir: string = FIXTURE_DIR): { seeded: boolean } {
  if (!storeIsEmpty(dataDir)) return { seeded: false };
  restoreFixtureState(dataDir, fixtureDir);
  return { seeded: true };
}

// Re-exports for CLI/server convenience.
export { detectAndParse, collectReportFiles };
export type { DetectedReport };

// v0.2 trends — weekly buckets, top-offender series, regressions, waste estimate.
export { buildTrends, formatMs, sparkline } from "./trends";
export type { OffenderTrend, Regression, TrendsResult, TrendWeek, WasteEstimate } from "./trends";

/** Resolve a user-supplied ingest path: relative → package root. Must exist. */
export function resolveIngestTarget(input: string): string {
  const raw = input.trim();
  const abs = resolve(raw.startsWith("/") ? raw : join(ROOT_DIR, raw));
  if (!existsSync(abs)) throw new Error(`ingest target does not exist: ${input} (resolved ${abs})`);
  return abs;
}
