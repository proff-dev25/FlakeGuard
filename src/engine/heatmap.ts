/**
 * FlakeGuard — suite × ISO-week flake heatmap.
 * Deterministic from the store: a cell (suite, week) counts the DISTINCT tests
 * with ≥1 occurrence in that suite+week whose current state is flaky, failing
 * or quarantined (the "problem tests").
 */
import type { HeatmapData, TestScore } from "./types";

/** ISO-8601 week key ("2026-W03"), computed with the Thursday rule. Unparseable → "". */
export function isoWeekKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = (date.getUTCDay() + 6) % 7; // Mon=0 … Sun=6
  date.setUTCDate(date.getUTCDate() - day + 3); // this week's Thursday
  const isoYear = date.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7;
  const week1Thursday = new Date(Date.UTC(isoYear, 0, 4 - jan4Day + 3));
  const week = 1 + Math.round((date.getTime() - week1Thursday.getTime()) / (7 * 86_400_000));
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

export function buildHeatmap(tests: TestScore[]): HeatmapData {
  const suites = [...new Set(tests.map((t) => t.suite))].sort();
  const weeks = new Set<string>();
  const cells = new Map<string, Set<string>>();

  for (const t of tests) {
    if (t.state !== "flaky" && t.state !== "failing" && t.state !== "quarantined") continue;
    for (const o of t.occurrences) {
      const week = isoWeekKey(o.startedAt);
      if (!week) continue;
      weeks.add(week);
      const key = `${t.suite}\u0000${week}`;
      const set = cells.get(key) ?? new Set<string>();
      set.add(t.testKey);
      cells.set(key, set);
    }
  }

  const weekList = [...weeks].sort();
  const grid = suites.map((suite) =>
    weekList.map((week) => cells.get(`${suite}\u0000${week}`)?.size ?? 0),
  );
  const max = grid.reduce((m, row) => Math.max(m, ...row), 0);

  return {
    suites,
    weeks: weekList,
    grid,
    max,
    note: "cell = distinct tests with state flaky / failing / quarantined that ran in this suite during this ISO week",
  };
}
