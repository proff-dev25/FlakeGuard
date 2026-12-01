/**
 * FlakeGuard — v0.2 trends: the flake radar's time dimension.
 *
 * buildTrends() turns the raw run store + the current scored snapshot into:
 *   • TrendWeek[]      — per-ISO-week buckets (last 8 calendar weeks up to `now`,
 *                        zero-filled so the UI bars are honest)
 *   • OffenderTrend[]  — the top 6 offenders by current score, with a weekly
 *                        runs/fails/flips series across the same weeks
 *   • Regression[]     — score regressions: recent 14 days vs the prior 14 days
 *   • WasteEstimate    — how much CI time flake burned, from ingested durations
 *
 * Pure & deterministic: same (runs, tests, now) ⇒ same output. The scoring model
 * is reused untouched (computeMetrics from ./score) and the ISO-week keys come
 * straight from ./heatmap's exported isoWeekKey helper — no re-implementation.
 */
import { isoWeekKey } from "./heatmap";
import { getVersion } from "./reporter";
import { computeMetrics, parseTimeMs } from "./score";
import type { Occurrence, RunRecord, TestScore } from "./types";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const WINDOW_WEEKS = 8;
const REGRESSION_WINDOW_DAYS = 14;
const OFFENDER_LIMIT = 6;
/** A regression must land at ≥ this recent score … */
const REGRESSION_MIN_SCORE = 25;
/** … after jumping at least this much above the prior-window score. */
const REGRESSION_MIN_DELTA = 10;
/** Minimum counted (passed/failed) occurrences per window before a compare is trusted. */
const REGRESSION_MIN_RUNS = 3;

export interface TrendWeek {
  week: string;
  runs: number;
  failures: number;
  problemTests: number;
  newProblemTests: number;
  resolvedProblemTests: number;
}

export interface OffenderTrend {
  testKey: string;
  owner: string | null;
  score: number;
  state: string;
  series: Array<{ week: string; runs: number; fails: number; flips: number }>;
}

export interface Regression {
  testKey: string;
  owner: string | null;
  priorScore: number;
  recentScore: number;
  delta: number;
  runsRecent: number;
  runsPrior: number;
}

export interface WasteEstimate {
  retriedWasteMs: number;
  failedWasteMs: number;
  totalMs: number;
  human: string;
  note: string;
}

export interface TrendsResult {
  meta: { tool: "flakeguard"; version: string; generatedAt: string; runsIngested: number };
  weeks: TrendWeek[];
  topOffenders: OffenderTrend[];
  regressions: Regression[];
  waste: WasteEstimate;
  note: string;
}

/** ISO week keys for the last `n` calendar weeks ending at `now` (Thursday rule via isoWeekKey). */
function lastWeekKeys(now: Date, n: number): string[] {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const keys: string[] = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const key = isoWeekKey(new Date(day.getTime() - i * WEEK_MS).toISOString());
    if (key !== "" && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Chronological run order (same comparator as the snapshot builder). */
function chronologicalRuns(runs: RunRecord[]): RunRecord[] {
  return [...runs].sort(
    (a, b) =>
      parseTimeMs(a.startedAt) - parseTimeMs(b.startedAt) ||
      (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
  );
}

/** Tiny ms formatter, e.g. 252000 → "≈ 4m 12s". */
export function formatMs(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return `≈ ${parts.join(" ")}`;
}

/** ▁▂▃▄▅▆▇█ sparkline over a numeric series (0 maps to the lowest block). */
export function sparkline(values: number[]): string {
  const BLOCKS = "▁▂▃▄▅▆▇█";
  const max = values.reduce((m, v) => Math.max(m, v), 0);
  return values
    .map((v) => BLOCKS[max > 0 ? Math.round((v / max) * (BLOCKS.length - 1)) : 0])
    .join("");
}

/**
 * Build the full trends result. Bucketing choice (documented in `note`):
 * the last 8 ISO weeks up to `now`, zero-filled; new/resolved problem tests
 * compare each week with the adjacent previous week.
 */
export function buildTrends(runs: RunRecord[], tests: TestScore[], now: Date): TrendsResult {
  const nowMs = now.getTime();
  const sorted = chronologicalRuns(runs);

  // ── weekly buckets ────────────────────────────────────────────────────────
  // one extra key before the window so the first week's new/resolved compare
  // against the real previous calendar week, not a virtual empty one.
  const allKeys = lastWeekKeys(now, WINDOW_WEEKS + 1);
  const weekKeys = allKeys.slice(1);
  const weekOf = new Map<string, { runs: number; failures: number }>();
  const problems = new Map<string, Set<string>>(); // week → distinct testKeys with ≥1 failed occurrence

  for (const run of sorted) {
    const week = isoWeekKey(run.startedAt);
    if (week === "") continue;
    const bucket = weekOf.get(week) ?? { runs: 0, failures: 0 };
    bucket.runs += 1;
    for (const t of run.tests) {
      if (t.status !== "failed") continue;
      bucket.failures += 1;
      const set = problems.get(week) ?? new Set<string>();
      set.add(`${t.file} › ${t.name}`);
      problems.set(week, set);
    }
    weekOf.set(week, bucket);
  }

  const weeks: TrendWeek[] = weekKeys.map((week, i) => {
    const prevWeek = i === 0 ? allKeys[0] : weekKeys[i - 1];
    const cur = problems.get(week) ?? new Set<string>();
    const prev = problems.get(prevWeek) ?? new Set<string>();
    let newProblemTests = 0;
    for (const k of cur) if (!prev.has(k)) newProblemTests += 1;
    let resolvedProblemTests = 0;
    for (const k of prev) if (!cur.has(k)) resolvedProblemTests += 1;
    const bucket = weekOf.get(week);
    return {
      week,
      runs: bucket?.runs ?? 0,
      failures: bucket?.failures ?? 0,
      problemTests: cur.size,
      newProblemTests,
      resolvedProblemTests,
    };
  });

  // ── top offenders (by current score) with weekly series ──────────────────
  const topOffenders: OffenderTrend[] = [...tests]
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.testKey < b.testKey ? -1 : a.testKey > b.testKey ? 1 : 0),
    )
    .slice(0, OFFENDER_LIMIT)
    .map((t) => {
      const byWeek = new Map<string, { runs: number; fails: number; flips: number; last: string | null }>();
      const occ = t.occurrences
        .map((o) => ({ o, ms: parseTimeMs(o.startedAt) }))
        .sort((a, b) => a.ms - b.ms || (a.o.runId < b.o.runId ? -1 : a.o.runId > b.o.runId ? 1 : 0));
      for (const { o } of occ) {
        if (o.status === "skipped") continue; // counted occurrences only, like the scorer
        const week = isoWeekKey(o.startedAt);
        if (!weekKeys.includes(week)) continue;
        const cell = byWeek.get(week) ?? { runs: 0, fails: 0, flips: 0, last: null };
        if (cell.last !== null && o.status !== cell.last) cell.flips += 1;
        cell.last = o.status;
        cell.runs += 1;
        if (o.status === "failed") cell.fails += 1;
        byWeek.set(week, cell);
      }
      return {
        testKey: t.testKey,
        owner: t.owner,
        score: t.score,
        state: t.state,
        series: weekKeys.map((week) => {
          const cell = byWeek.get(week);
          return { week, runs: cell?.runs ?? 0, fails: cell?.fails ?? 0, flips: cell?.flips ?? 0 };
        }),
      };
    });

  // ── regressions: recent 14d vs prior 14d ─────────────────────────────────
  const recentStartMs = nowMs - REGRESSION_WINDOW_DAYS * DAY_MS;
  const priorStartMs = nowMs - 2 * REGRESSION_WINDOW_DAYS * DAY_MS;
  const regressions: Regression[] = [];
  for (const t of tests) {
    const withMs = t.occurrences.map((o) => ({ o, ms: parseTimeMs(o.startedAt) }));
    const recent = withMs
      .filter((x) => x.ms >= recentStartMs && x.ms <= nowMs && x.o.status !== ("skipped" as Occurrence["status"]))
      .map((x) => x.o);
    const prior = withMs
      .filter((x) => x.ms >= priorStartMs && x.ms < recentStartMs && x.o.status !== ("skipped" as Occurrence["status"]))
      .map((x) => x.o);
    if (recent.length < REGRESSION_MIN_RUNS || prior.length < REGRESSION_MIN_RUNS) continue;
    const priorScore = computeMetrics(prior, recentStartMs).score; // anchor = prior window end
    const recentScore = computeMetrics(recent, nowMs).score; // anchor = recent window end (now)
    const delta = recentScore - priorScore;
    if (recentScore >= REGRESSION_MIN_SCORE && delta >= REGRESSION_MIN_DELTA) {
      regressions.push({
        testKey: t.testKey,
        owner: t.owner,
        priorScore,
        recentScore,
        delta,
        runsRecent: recent.length,
        runsPrior: prior.length,
      });
    }
  }
  regressions.sort(
    (a, b) =>
      b.delta - a.delta ||
      (a.testKey < b.testKey ? -1 : a.testKey > b.testKey ? 1 : 0),
  );

  // ── waste estimate over ALL occurrences ──────────────────────────────────
  let retriedWasteMs = 0;
  let failedWasteMs = 0;
  for (const run of sorted) {
    for (const t of run.tests) {
      retriedWasteMs += Math.max(0, t.retries) * Math.max(0, t.durationMs);
      if (t.status === "failed") failedWasteMs += Math.max(0, t.durationMs);
    }
  }
  const waste: WasteEstimate = {
    retriedWasteMs,
    failedWasteMs,
    totalMs: retriedWasteMs + failedWasteMs,
    human: formatMs(retriedWasteMs + failedWasteMs),
    note: "estimate from ingested durations — flake cost is often larger: parallel jobs, pipeline restarts",
  };

  return {
    meta: {
      tool: "flakeguard",
      version: getVersion(),
      generatedAt: now.toISOString(),
      runsIngested: runs.length,
    },
    weeks,
    topOffenders,
    regressions,
    waste,
    note:
      `weeks = the last ${WINDOW_WEEKS} ISO weeks up to now, zero-filled (weeks with no runs show 0 so the bars stay honest); ` +
      "new/resolved problem tests compare each week with the adjacent previous week (a week with no runs counts as zero problem tests); " +
      `regressions = recent ${REGRESSION_WINDOW_DAYS}d vs prior ${REGRESSION_WINDOW_DAYS}d score (computeMetrics anchored at each window's end, ≥${REGRESSION_MIN_RUNS} counted runs per window)`,
  };
}
