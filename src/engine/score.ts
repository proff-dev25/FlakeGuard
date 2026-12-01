/**
 * FlakeGuard — the deterministic scoring model.
 *
 * Per test, over its runs sorted by startedAt (only passed/failed count;
 * skipped is ignored):
 *
 *   flipRate  = pass↔fail transitions / (runCount - 1)
 *   failRate  = failed / (passed + failed)
 *   retryRate = runs with retries > 0 / runCount
 *
 * Recency weight per run (half-life 14 days, age measured against the NEWEST
 * run in the store — not the wall clock — so scores are stable for a given
 * store):
 *
 *   w = 0.5 ** (ageDays / 14)
 *
 * Weighted variants recompute the same rates with those weights:
 *
 *   flipRateW  = Σ w(later run of flipping pairs)   / Σ w(later run of all pairs)
 *   failRateW  = Σ w(failed runs)                   / Σ w(counted runs)
 *   retryRateW = Σ w(retried runs)                  / Σ w(counted runs)
 *
 *   score 0–100 = round(100 × (0.5×flipRateW + 0.3×failRateW + 0.2×retryRateW))
 *
 * Everything is a pure function of the occurrences — same input ⇒ same score.
 */
import type { Occurrence, TestStatus } from "./types";

export const HALF_LIFE_DAYS = 14;
const DAY_MS = 86_400_000;

/** Recency weight of a run `ageDays` old (clamped at 0 — future ages don't boost). */
export function recencyWeight(ageDays: number): number {
  return Math.pow(0.5, Math.max(0, ageDays) / HALF_LIFE_DAYS);
}

/** Parse an ISO timestamp; unparseable → 0 (sorts as the oldest run). */
export function parseTimeMs(iso: string): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

export interface TestMetrics {
  runs: number;
  passed: number;
  failed: number;
  skipped: number;
  flips: number;
  maxFailStreak: number;
  retriedRuns: number;
  maxRetries: number;
  flipRate: number;
  failRate: number;
  retryRate: number;
  flipRateW: number;
  failRateW: number;
  retryRateW: number;
  score: number;
}

interface TimedOccurrence extends Occurrence {
  t: number;
}

function chronological(occurrences: Occurrence[]): TimedOccurrence[] {
  return occurrences
    .map((o) => ({ ...o, t: parseTimeMs(o.startedAt) }))
    .sort(
      (a, b) =>
        a.t - b.t ||
        (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
    );
}

/**
 * Compute every metric + the 0-100 score for one test.
 * `newestMs` is the newest run timestamp in the whole store (null → all runs
 * weigh equally, i.e. the weighted rates equal the raw rates).
 */
export function computeMetrics(occurrences: Occurrence[], newestMs: number | null): TestMetrics {
  const eligible = chronological(occurrences).filter((o) => o.status !== ("skipped" as TestStatus));
  const runs = eligible.length;
  const skipped = occurrences.length - runs;

  let passed = 0;
  let failed = 0;
  let flips = 0;
  let maxFailStreak = 0;
  let curFailStreak = 0;
  let retriedRuns = 0;
  let maxRetries = 0;

  for (const o of eligible) {
    if (o.status === "failed") {
      failed += 1;
      curFailStreak += 1;
      if (curFailStreak > maxFailStreak) maxFailStreak = curFailStreak;
    } else {
      // passed — a pass always breaks a failure streak
      passed += 1;
      curFailStreak = 0;
    }
    if (o.retries > 0) retriedRuns += 1;
    if (o.retries > maxRetries) maxRetries = o.retries;
  }
  for (let i = 1; i < eligible.length; i += 1) {
    if (eligible[i].status !== eligible[i - 1].status) flips += 1;
  }

  const flipRate = runs >= 2 ? flips / (runs - 1) : 0;
  const failRate = passed + failed > 0 ? failed / (passed + failed) : 0;
  const retryRate = runs > 0 ? retriedRuns / runs : 0;

  const wOf = (o: TimedOccurrence): number =>
    newestMs === null ? 1 : recencyWeight((newestMs - o.t) / DAY_MS);

  let wAll = 0;
  let wFail = 0;
  let wRetry = 0;
  let wTrans = 0;
  let wFlip = 0;

  for (const o of eligible) {
    const w = wOf(o);
    wAll += w;
    if (o.status === "failed") wFail += w;
    if (o.retries > 0) wRetry += w;
  }
  for (let i = 1; i < eligible.length; i += 1) {
    const w = wOf(eligible[i]);
    wTrans += w;
    if (eligible[i].status !== eligible[i - 1].status) wFlip += w;
  }

  const flipRateW = wTrans > 0 ? wFlip / wTrans : 0;
  const failRateW = wAll > 0 ? wFail / wAll : 0;
  const retryRateW = wAll > 0 ? wRetry / wAll : 0;

  const score = Math.round(100 * (0.5 * flipRateW + 0.3 * failRateW + 0.2 * retryRateW));

  return {
    runs,
    passed,
    failed,
    skipped,
    flips,
    maxFailStreak,
    retriedRuns,
    maxRetries,
    flipRate,
    failRate,
    retryRate,
    flipRateW,
    failRateW,
    retryRateW,
    score,
  };
}

/** The newest run timestamp across the whole store (recency anchor), or null. */
export function newestRunMs(startedAtList: string[]): number | null {
  let max: number | null = null;
  for (const iso of startedAtList) {
    const t = parseTimeMs(iso);
    if (t > 0 && (max === null || t > max)) max = t;
  }
  return max;
}
