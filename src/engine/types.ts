/**
 * FlakeGuard — shared types for the flake-scoring engine.
 * Everything the ingest adapters, scorer, rules, reporter, CLI and server
 * exchange lives here. The engine is pure & deterministic: the same store
 * contents ⇒ the same scores, states, findings and ordering.
 */

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export const SEVERITY_ORDER: readonly Severity[] = ["critical", "high", "medium", "low", "info"] as const;

/** Lower rank = worse severity. Deterministic ordering helper. */
export function severityRank(sev: Severity): number {
  return SEVERITY_ORDER.indexOf(sev);
}

export function isSeverity(v: string): v is Severity {
  return (SEVERITY_ORDER as readonly string[]).includes(v);
}

/** Normalized per-test result inside an ingested run. */
export type TestStatus = "passed" | "failed" | "skipped";

/** Verdict for one test. Precedence: quarantined > failing > flaky > stable. */
export type TestState = "quarantined" | "failing" | "flaky" | "stable";

export const TEST_STATES: readonly TestState[] = ["quarantined", "failing", "flaky", "stable"] as const;

/** Guardrail policy — drives scoring verdicts, auto-quarantine and rules. */
export interface Policy {
  /** score ≥ threshold ⇒ state "flaky" */
  flakeScoreThreshold: number;
  /** minimum counted (passed/failed) runs before flip/fail evidence is trusted */
  minRuns: number;
  /** score ≥ autoQuarantineScore ⇒ auto-quarantined at ingest / `quarantine apply` */
  autoQuarantineScore: number;
  /** quarantine lifetime in days */
  quarantineDays: number;
  /** per-run retries tolerated before F004 fires */
  retryBudget: number;
  /** longest tolerated consecutive-failure streak before F002 fires */
  maxFailingRuns: number;
}

export interface TestResult {
  file: string;
  name: string;
  status: TestStatus;
  durationMs: number;
  retries: number;
}

/** One ingested CI run — one line in data/runs.jsonl. */
export interface RunRecord {
  runId: string;
  startedAt: string;
  suite: string;
  ingestedAt: string;
  sourceFile: string;
  tests: TestResult[];
}

/** A test's outcome inside one run (kept chronological per test). */
export interface Occurrence {
  runId: string;
  startedAt: string;
  suite: string;
  status: TestStatus;
  durationMs: number;
  retries: number;
}

/** The fully scored identity card of one test. */
export interface TestScore {
  /** "<file> › <name>" — the stable test identity */
  testKey: string;
  file: string;
  name: string;
  suite: string;
  /** counted runs (passed/failed only — skipped is ignored) */
  runs: number;
  passed: number;
  failed: number;
  skipped: number;
  /** pass↔fail transitions among consecutive counted runs */
  flips: number;
  /** longest streak of consecutive failed runs */
  maxFailStreak: number;
  /** retriedRuns / runs */
  retriedRuns: number;
  flipRate: number;
  failRate: number;
  retryRate: number;
  /** the same three rates recomputed with the 14-day half-life recency weights */
  flipRateW: number;
  failRateW: number;
  retryRateW: number;
  maxRetries: number;
  /** 0–100 */
  score: number;
  state: TestState;
  /** null when no CODEOWNERS pattern matches (or none is configured) */
  owner: string | null;
  firstSeen: string;
  lastSeen: string;
  occurrences: Occurrence[];
}

export interface Finding {
  /** Stable id, e.g. "F001:tests/checkout.spec.ts › pay with card › succeeds" */
  id: string;
  code: string;
  severity: Severity;
  title: string;
  detail: string;
  test?: string;
  owner?: string | null;
  evidence: string;
  fix: string;
  docsAnchor: string;
}

/** One entry of the quarantine ledger (data/quarantine.json). */
export interface QuarantineEntry {
  testKey: string;
  reason: string;
  score: number;
  rule: string;
  createdAt: string;
  expiresAt: string;
  active: boolean;
}

export interface HeatmapData {
  suites: string[];
  weeks: string[];
  /** grid[suiteIndex][weekIndex] = distinct problem tests (flaky/failing/quarantined) */
  grid: number[][];
  max: number;
  note: string;
}

export interface OwnerRollup {
  owner: string;
  tests: number;
  flaky: number;
  failing: number;
  quarantined: number;
  worstScore: number;
  worstTest: string | null;
}

export interface SnapshotStats {
  runsIngested: number;
  testsTracked: number;
  flaky: number;
  failing: number;
  quarantined: number;
  stable: number;
  worstScore: number;
  bySeverity: { critical: number; high: number; medium: number; low: number; info: number };
  byCode: Record<string, number>;
}

export interface FlakeSnapshot {
  meta: {
    tool: "flakeguard";
    version: string;
    generatedAt: string;
    runsIngested: number;
    codeownersLoaded: boolean;
  };
  policy: Policy;
  tests: TestScore[];
  findings: Finding[];
  stats: SnapshotStats;
  owners: OwnerRollup[];
  heatmap: HeatmapData;
}
