/**
 * FlakeGuard — the F001–F006 rule catalog.
 * All rules are pure functions over the scored tests + quarantine ledger.
 * Same input ⇒ same findings, same ids, same order
 * (severity → code → test → id).
 */
import { severityRank } from "./types";
import type { Finding, Policy, QuarantineEntry, Severity, TestScore } from "./types";

export interface RuleContext {
  policy: Policy;
  ledger: QuarantineEntry[];
  /** true when a CODEOWNERS file with at least one rule is configured */
  ownersConfigured: boolean;
  nowMs: number;
  /** owner lookup for ledger entries (F003) */
  ownerFor?: (file: string) => string | null;
}

function fmt(x: number): string {
  return x.toFixed(2);
}

/**
 * An entry is effectively ACTIVE while `active && expiresAt > now`.
 * Once `expiresAt < now` it is EXPIRED — and F003 fires: quarantined tests
 * can't hide forever.
 */
export function isActiveEntry(entry: QuarantineEntry, nowMs: number): boolean {
  if (!entry.active) return false;
  const exp = Date.parse(entry.expiresAt);
  return Number.isFinite(exp) && exp > nowMs;
}

export function isExpiredEntry(entry: QuarantineEntry, nowMs: number): boolean {
  if (!entry.active) return false;
  const exp = Date.parse(entry.expiresAt);
  return !Number.isFinite(exp) || exp <= nowMs;
}

export function applyRules(tests: TestScore[], ctx: RuleContext): Finding[] {
  const findings: Finding[] = [];
  const p = ctx.policy;

  for (const t of tests) {
    // ── F001 (high) — chronic alternator: flipRate ≥ 0.5 with ≥ minRuns ─────
    if (t.flipRate >= 0.5 && t.runs >= p.minRuns) {
      findings.push({
        id: `F001:${t.testKey}`,
        code: "F001",
        severity: "high",
        title: "Chronic alternator",
        detail: `flips pass↔fail on ${fmt(t.flipRate)} of run-to-run transitions (${t.flips} flips over ${Math.max(0, t.runs - 1)}) — this test alternates instead of passing`,
        test: t.testKey,
        owner: t.owner,
        evidence: `flipRate=${fmt(t.flipRate)} · flips=${t.flips} · runs=${t.runs} · window ${t.firstSeen} → ${t.lastSeen}`,
        fix: "Hunt order-dependence first: run it alone, then with the suite. Look for shared mutable fixtures, unawaited promises and fake-timer drift. Quarantine until fixed.",
        docsAnchor: "#rules-catalog",
      });
    }

    // ── F002 (critical) — chronic failure: broken, not flaky ─────────────────
    // Weighted failRate ≥ 0.9, or a consecutive-failure streak longer than the
    // policy tolerates (maxFailingRuns) — either way this is not flakiness.
    if ((t.failRateW >= 0.9 || t.maxFailStreak > p.maxFailingRuns) && t.runs >= p.minRuns) {
      findings.push({
        id: `F002:${t.testKey}`,
        code: "F002",
        severity: "critical",
        title: "Chronic failure — broken, not flaky",
        detail: `fails ${fmt(t.failRateW)} of its runs (weighted) with a longest failure streak of ${t.maxFailStreak} — this is a broken test, not a flaky one`,
        test: t.testKey,
        owner: t.owner,
        evidence: `weighted failRate=${fmt(t.failRateW)} (raw ${fmt(t.failRate)}) · failed=${t.failed}/${t.runs} · longest streak=${t.maxFailStreak} (budget ${p.maxFailingRuns})`,
        fix: "Fix or delete it. Do not retry-mask it: retries cannot heal a test that fails every run.",
        docsAnchor: "#rules-catalog",
      });
    }

    // ── F004 (medium) — blind retry masking ──────────────────────────────────
    if (t.retryRate >= 0.4 || t.maxRetries > p.retryBudget) {
      findings.push({
        id: `F004:${t.testKey}`,
        code: "F004",
        severity: "medium",
        title: "Retry budget blown",
        detail: `retries on ${fmt(t.retryRate)} of runs (max ${t.maxRetries}, budget ${p.retryBudget}) — retries are hiding the real failure`,
        test: t.testKey,
        owner: t.owner,
        evidence: `retryRate=${fmt(t.retryRate)} · retriedRuns=${t.retriedRuns}/${t.runs} · maxRetries=${t.maxRetries} > budget ${p.retryBudget} (or retryRate ≥ 0.4)`,
        fix: "Cap retries at the policy budget and investigate the failing attempt — the first failure is the signal, the retry is the noise.",
        docsAnchor: "#rules-catalog",
      });
    }

    // ── F005 (low) — flake debt with no owner ────────────────────────────────
    if (ctx.ownersConfigured && t.owner === null) {
      findings.push({
        id: `F005:${t.testKey}`,
        code: "F005",
        severity: "low",
        title: "Flake debt with no owner",
        detail: `file "${t.file}" matches no CODEOWNERS pattern — when this test flakes, nobody is routed the debt`,
        test: t.testKey,
        owner: null,
        evidence: `no CODEOWNERS pattern matched "${t.file}"`,
        fix: `Add a CODEOWNERS line for it (e.g. "${t.file} @your-team") so flake debt has a destination.`,
        docsAnchor: "#rules-catalog",
      });
    }

    // ── F006 (info) — low-confidence verdict ─────────────────────────────────
    if (t.runs < p.minRuns) {
      findings.push({
        id: `F006:${t.testKey}`,
        code: "F006",
        severity: "info",
        title: "Low-confidence verdict",
        detail: `only ${t.runs} counted run(s) — below policy.minRuns (${p.minRuns}); its score is not yet trustworthy`,
        test: t.testKey,
        owner: t.owner,
        evidence: `runs=${t.runs} < minRuns=${p.minRuns}`,
        fix: "Keep collecting runs before acting on the score — one green run proves very little.",
        docsAnchor: "#rules-catalog",
      });
    }
  }

  // ── F003 (high) — expired quarantine ───────────────────────────────────────
  for (const entry of ctx.ledger) {
    if (!isExpiredEntry(entry, ctx.nowMs)) continue;
    const file = entry.testKey.includes(" › ") ? entry.testKey.slice(0, entry.testKey.indexOf(" › ")) : entry.testKey;
    findings.push({
      id: `F003:${entry.testKey}:${entry.expiresAt}`,
      code: "F003",
      severity: "high",
      title: "Expired quarantine",
      detail: "quarantine budget expired — quarantined tests can't hide forever; re-triage now",
      test: entry.testKey,
      owner: ctx.ownerFor ? ctx.ownerFor(file) : null,
      evidence: `quarantined ${entry.createdAt} → expired ${entry.expiresAt} (rule: ${entry.rule}) · CI gate fails while it stays expired`,
      fix: "Re-triage: fix the test and re-quarantine with a fresh expiry, or lift the quarantine if the flake is resolved.",
      docsAnchor: "#rules-catalog",
    });
  }

  const sevOf = (f: Finding): number => severityRank(f.severity as Severity);
  return findings.sort(
    (a, b) =>
      sevOf(a) - sevOf(b) ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
      (a.test ?? "").localeCompare(b.test ?? "") ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
