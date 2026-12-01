import { Command, CommanderError } from "commander";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DATA_DIR,
  FIXTURE_DIR,
  demoAsOfDate,
  demoAsOfMs,
  applyQuarantine,
  buildCurrentSnapshot,
  buildSnapshot,
  buildTrends,
  ensureFixtureState,
  ingestPaths,
  loadAll,
  sparkline,
} from "../engine/index";
import {
  findingsTable,
  getVersion,
  heatmapText,
  leaderboardTable,
  ownersTable,
  policyLines,
  quarantineTable,
  reportToJson,
  summaryLines,
} from "../engine/reporter";
import { POLICY_SPECS, validatePolicyFields } from "../engine/policy";
import { loadQuarantine, loadRuns, saveCodeownersText, savePolicy, saveQuarantine, saveState } from "../engine/store";
import { isExpiredEntry, isActiveEntry } from "../engine/rules";
import type { FlakeSnapshot, Policy, QuarantineEntry } from "../engine/types";

class UsageError extends Error {}

function failUsage(message: string): never {
  throw new UsageError(message);
}

function paintBold(s: string): string {
  return process.env.NO_COLOR ? s : `\x1b[1m${s}\x1b[0m`;
}

/**
 * PATH RULE (hard requirement): every path FlakeGuard resolves — ingest
 * targets, --codeowners files, the data store — is anchored to the package
 * root via import.meta.url, NEVER process.cwd(), so the CLI behaves
 * identically no matter where it is invoked from. Relative arguments resolve
 * against the FlakeGuard package directory; pass absolute paths to ingest
 * external report dirs.
 */
const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function resolveUserPath(input: string): string {
  return resolve(PACKAGE_ROOT, input);
}

function resolveIngestInput(input: string): string {
  const abs = resolveUserPath(input);
  if (!existsSync(abs)) failUsage(`ingest target does not exist: ${input}`);
  return abs;
}

/** Shared store snapshot for read commands (seeds the fixture on first use). */
function currentSnapshot(): FlakeSnapshot {
  ensureFixtureState(DATA_DIR, FIXTURE_DIR);
  return buildCurrentSnapshot(DATA_DIR, new Date());
}

function printSnapshot(snapshot: FlakeSnapshot, storeDir?: string): void {
  for (const line of summaryLines(snapshot, storeDir)) console.log(line);
  console.log("");
  console.log("Leaderboard");
  console.log(leaderboardTable(snapshot.tests).join("\n"));
  console.log("");
  console.log("Findings");
  console.log(snapshot.findings.length > 0 ? findingsTable(snapshot.findings).join("\n") : "  (none)");
}

function policyFlagName(key: keyof Policy): string {
  return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function parsePolicyUpdate(partial: Record<string, unknown>, current: Policy): Policy {
  try {
    return validatePolicyFields(partial, current);
  } catch (err) {
    failUsage(err instanceof Error ? err.message : String(err));
  }
}

/** Golden outcome of the bundled fixture. The demo verifies these exact
 * numbers so engine regressions surface immediately; README + docs state them. */
const GOLDEN = {
  runs: 48,
  tests: 11,
  findings: 10,
  bySeverity: { critical: 1, high: 5, medium: 2, low: 1, info: 1 },
  byCode: { F001: 4, F002: 1, F003: 1, F004: 2, F005: 1, F006: 1 },
  flaky: 2,
  failing: 1,
  quarantined: 4,
  expiredQuarantines: 1,
  worstScore: 76,
};

const VERSION = getVersion();

const program = new Command();

program
  .name("flakeguard")
  .description(
    "Flaky tests are silent CI arson — track the arsonist. Ingest CI test reports, score every test for flakiness (0-100), auto-quarantine chronic flakes, route flake debt via CODEOWNERS and gate CI when quarantine budgets expire.",
  )
  .version(VERSION, "-V, --version", "output the version number")
  .exitOverride();

program.addHelpText(
  "after",
  `
Examples:
  $ flakeguard ingest fixtures/demo-ci/runs        # ingest a dir of reports (format auto-detected)
  $ flakeguard ingest run.json junit-result.xml    # files work too; deduped by runId
  $ flakeguard score                               # flake leaderboard
  $ flakeguard quarantine list                     # the quarantine board
  $ flakeguard quarantine apply                    # policy-driven auto-quarantine
  $ flakeguard report --owner @payments            # per-owner flake debt
  $ flakeguard gate --max-score 50                 # exit 1 when CI should burn
  $ flakeguard policy show                         # the 6 policy knobs
  $ flakeguard heatmap                             # suite × week flake grid
  $ flakeguard trends                              # weekly flake trend + regressions + waste estimate
  $ flakeguard demo                                # ingest the bundled fixture, verify golden counts

Exit codes:
  0  ok / within gate / demo golden passed
  1  gate failed (score or expired quarantine) / demo golden mismatch
  2  usage error (bad path, bad policy value, unknown owner)
`,
);

// ── ingest ───────────────────────────────────────────────────────────────────

program
  .command("ingest")
  .description(
    "ingest report files or directories (FlakeGuard JSON / JUnit XML / Jest --json, auto-detected per file; deduped by runId)",
  )
  .argument("<targets...>", "report files or directories to ingest")
  .option("--json", "print the outcome as JSON")
  .option("--codeowners <file>", "set the CODEOWNERS file used for owner routing (copied into the store)")
  .option("--suite <name>", "override the suite name derived from the reports")
  .action((targets: string[], opts: { json?: boolean; codeowners?: string; suite?: string }) => {
    if (targets.length === 0) failUsage("ingest needs at least one report file or directory");
    if (opts.codeowners) {
      const cowPath = resolveUserPath(opts.codeowners);
      if (!existsSync(cowPath)) failUsage(`--codeowners file does not exist: ${opts.codeowners}`);
      saveCodeownersText(DATA_DIR, readFileSync(cowPath, "utf8"));
    }
    const outcome = ingestPaths(
      DATA_DIR,
      targets.map(resolveIngestInput),
      { suite: opts.suite },
    );
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ added: outcome.added, duplicates: outcome.duplicates, autoQuarantined: outcome.autoQuarantined, results: outcome.results, snapshot: outcome.snapshot }, null, 2)}\n`,
      );
      return;
    }
    console.log(`${paintBold("FlakeGuard")} v${VERSION} — ingest`);
    for (const r of outcome.results) {
      if (r.error) console.log(`  ${r.file}  ✗ ${r.error}`);
      else console.log(`  ${r.file}  ${r.format}  +${r.added} run(s), ${r.tests} test result(s)`);
    }
    console.log(
      `ingested ${outcome.added} run(s) · ${outcome.duplicates} duplicate(s) skipped · auto-quarantine applied to ${outcome.autoQuarantined} test(s)`,
    );
    console.log("");
    printSnapshot(outcome.snapshot, DATA_DIR);
  });

// ── score ────────────────────────────────────────────────────────────────────

program
  .command("score")
  .description("print the flake leaderboard (testKey, suite, runs, flips, score, state, owner)")
  .option("--json", "print the full snapshot as JSON")
  .action((opts: { json?: boolean }) => {
    const snapshot = currentSnapshot();
    if (opts.json) {
      process.stdout.write(reportToJson(snapshot));
      return;
    }
    printSnapshot(snapshot, DATA_DIR);
  });

// ── quarantine ───────────────────────────────────────────────────────────────

const quarantine = program.command("quarantine").description("the quarantine ledger board");

quarantine
  .command("list")
  .description("print the quarantine board (active vs expired)")
  .option("--json", "print the ledger as JSON")
  .action((opts: { json?: boolean }) => {
    ensureFixtureState(DATA_DIR, FIXTURE_DIR);
    const ledger = loadQuarantine(DATA_DIR);
    const nowMs = Date.now();
    const active = ledger.filter((e) => isActiveEntry(e, nowMs)).length;
    const expired = ledger.filter((e) => isExpiredEntry(e, nowMs)).length;
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ entries: ledger, active, expired }, null, 2)}\n`);
      return;
    }
    console.log(`${paintBold("FlakeGuard")} v${VERSION} — quarantine board (store: ${DATA_DIR})`);
    console.log(`entries: ${ledger.length} · active ${active} · expired ${expired}`);
    console.log("");
    console.log(ledger.length > 0 ? quarantineTable(ledger, nowMs).join("\n") : "  (ledger empty — nothing has been quarantined)");
  });

quarantine
  .command("apply")
  .description("run the policy-driven auto-quarantine now (score ≥ autoQuarantineScore → active entry)")
  .option("--json", "print the outcome as JSON")
  .action((opts: { json?: boolean }) => {
    const snapshot = currentSnapshot();
    const ledger = loadQuarantine(DATA_DIR);
    const now = new Date();
    const { ledger: next, applied } = applyQuarantine(snapshot, ledger, now);
    saveQuarantine(DATA_DIR, next);
    const fresh = buildCurrentSnapshot(DATA_DIR, now);
    saveState(DATA_DIR, fresh);
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ applied: applied.map((t) => ({ testKey: t.testKey, score: t.score })), entries: next, snapshot: fresh }, null, 2)}\n`,
      );
      return;
    }
    console.log(
      `${paintBold("FlakeGuard")} v${VERSION} — quarantine apply (score ≥ ${snapshot.policy.autoQuarantineScore}, ${snapshot.policy.quarantineDays}d)`,
    );
    if (applied.length === 0) {
      console.log("  no new quarantines — every qualifying test already has an active entry");
    } else {
      for (const t of applied) console.log(`  ✓ quarantined ${t.testKey} (score ${t.score})`);
    }
    const nowMs = now.getTime();
    const active = next.filter((e) => isActiveEntry(e, nowMs)).length;
    const expired = next.filter((e) => isExpiredEntry(e, nowMs)).length;
    console.log(`board: ${next.length} entr(ies) · ${active} active · ${expired} expired`);
  });

// ── report ───────────────────────────────────────────────────────────────────

program
  .command("report")
  .description("per-owner flake summary (routes the debt); --owner filters to one team")
  .option("--owner <@team>", "filter to one owner (e.g. @payments)")
  .option("--json", "print the owner rollup (and the filtered tests) as JSON")
  .action((opts: { owner?: string; json?: boolean }) => {
    const snapshot = currentSnapshot();
    if (opts.owner) {
      const wanted = opts.owner.startsWith("@") ? opts.owner : `@${opts.owner}`;
      const rollup = snapshot.owners.find((o) => o.owner === wanted);
      if (!rollup) {
        const known = snapshot.owners.map((o) => o.owner).join(", ");
        failUsage(`unknown owner "${opts.owner}" — known owners: ${known}`);
      }
      const tests = snapshot.tests.filter((t) => t.owner === wanted);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ owner: rollup, tests }, null, 2)}\n`);
        return;
      }
      console.log(`${paintBold("FlakeGuard")} v${VERSION} — owner report: ${wanted}`);
      console.log(
        `tests ${rollup.tests} · flaky ${rollup.flaky} · failing ${rollup.failing} · quarantined ${rollup.quarantined} · worst score ${rollup.worstScore}`,
      );
      console.log("");
      console.log(leaderboardTable(tests).join("\n"));
      return;
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ owners: snapshot.owners }, null, 2)}\n`);
      return;
    }
    console.log(`${paintBold("FlakeGuard")} v${VERSION} — per-owner flake debt (store: ${DATA_DIR})`);
    console.log("");
    console.log(ownersTable(snapshot.owners).join("\n"));
    console.log("");
    console.log("use --owner <@team> to list one owner's tests");
  });

// ── gate ─────────────────────────────────────────────────────────────────────

program
  .command("gate")
  .description("CI gate: exit 1 if any non-quarantined test scores > --max-score OR any quarantine has expired")
  .option("--max-score <n>", "maximum tolerated score for non-quarantined tests", "50")
  .option("--json", "print the gate verdict as JSON")
  .action((opts: { maxScore?: string; json?: boolean }) => {
    const n = Number(opts.maxScore ?? "50");
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      failUsage(`invalid --max-score "${opts.maxScore ?? ""}" (use a number between 0 and 100)`);
    }
    const snapshot = currentSnapshot();
    const ledger = loadQuarantine(DATA_DIR);
    const nowMs = Date.now();
    const failing = snapshot.tests.filter((t) => t.state !== "quarantined" && t.score > n);
    const expired = ledger.filter((e) => isExpiredEntry(e, nowMs));
    const ok = failing.length === 0 && expired.length === 0;
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok,
            maxScore: n,
            failing: failing.map((t) => ({ testKey: t.testKey, score: t.score, state: t.state, owner: t.owner })),
            expiredQuarantines: expired.map((e) => ({ testKey: e.testKey, expiresAt: e.expiresAt })),
          },
          null,
          2,
        )}\n`,
      );
      if (!ok) process.exitCode = 1;
      return;
    }
    if (!ok) {
      if (failing.length > 0) {
        console.log("Score gate (non-quarantined tests above --max-score):");
        console.log(leaderboardTable(failing).join("\n"));
        console.log("");
      }
      if (expired.length > 0) {
        console.log("Expired quarantines (F003 — quarantined tests can't hide forever):");
        console.log(quarantineTable(expired, nowMs).join("\n"));
        console.log("");
      }
      console.error(`✗ gate failed: ${failing.length} test(s) above score ${n} · ${expired.length} expired quarantine(s)`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `✓ gate passed: 0 test(s) above score ${n} · 0 expired quarantines · ${snapshot.stats.testsTracked} tests tracked (${snapshot.stats.quarantined} quarantined)`,
    );
  });

// ── policy ───────────────────────────────────────────────────────────────────

const policy = program.command("policy").description("show or update the guardrail policy");

policy
  .command("show")
  .description("print the six policy knobs")
  .option("--json", "print the policy as JSON")
  .action((opts: { json?: boolean }) => {
    const snapshot = currentSnapshot();
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(snapshot.policy, null, 2)}\n`);
      return;
    }
    console.log(`${paintBold("FlakeGuard")} v${VERSION} — policy (store: ${DATA_DIR})`);
    console.log(policyLines(snapshot.policy).join("\n"));
  });

interface PolicySetFlags {
  flakeScoreThreshold?: string;
  minRuns?: string;
  autoQuarantineScore?: string;
  quarantineDays?: string;
  retryBudget?: string;
  maxFailingRuns?: string;
}

policy
  .command("set")
  .description("update one or more policy fields (validated; UsageError on bad values)")
  .option("--flake-score-threshold <n>", "score ≥ this marks a test flaky")
  .option("--min-runs <n>", "minimum counted runs before evidence is trusted")
  .option("--auto-quarantine-score <n>", "score ≥ this auto-quarantines")
  .option("--quarantine-days <n>", "quarantine lifetime in days")
  .option("--retry-budget <n>", "retries tolerated per run")
  .option("--max-failing-runs <n>", "longest tolerated failure streak")
  .option("--json", "print the updated policy as JSON")
  .action((opts: PolicySetFlags & { json?: boolean }) => {
    const current = currentSnapshot().policy;
    const partial: Record<string, unknown> = {};
    for (const spec of POLICY_SPECS) {
      const raw = opts[spec.key as keyof PolicySetFlags];
      if (raw !== undefined) partial[spec.key] = raw;
    }
    if (Object.keys(partial).length === 0) {
      const flags = POLICY_SPECS.map((s) => `--${policyFlagName(s.key)}`).join(" | ");
      failUsage(`policy set needs at least one field: ${flags}`);
    }
    const next = parsePolicyUpdate(partial, current);
    savePolicy(DATA_DIR, next);
    saveState(DATA_DIR, buildCurrentSnapshot(DATA_DIR, new Date()));
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(next, null, 2)}\n`);
      return;
    }
    console.log(`${paintBold("FlakeGuard")} v${VERSION} — policy updated`);
    console.log(policyLines(next).join("\n"));
  });

// ── heatmap ──────────────────────────────────────────────────────────────────

program
  .command("heatmap")
  .description("suite × ISO-week grid of flaky/failing/quarantined test counts")
  .option("--json", "print the heatmap as JSON")
  .action((opts: { json?: boolean }) => {
    const snapshot = currentSnapshot();
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(snapshot.heatmap, null, 2)}\n`);
      return;
    }
    console.log(`${paintBold("FlakeGuard")} v${VERSION} — flake heatmap (store: ${DATA_DIR})`);
    console.log(snapshot.heatmap.note);
    console.log("");
    console.log(heatmapText(snapshot.heatmap).join("\n"));
  });

// ── trends (v0.2) ────────────────────────────────────────────────────────────

/** Padded-string table (plain text, no ANSI — matches the reporter's table style). */
function padTable(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)));
  const line = (cells: string[]): string =>
    cells.map((c, i) => `${c}${" ".repeat(Math.max(0, widths[i] - c.length))}`).join("  ");
  return [line(headers), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)];
}

function trunc58(s: string): string {
  return s.length <= 58 ? s : `${s.slice(0, 57)}…`;
}

program
  .command("trends")
  .description("weekly flake buckets, top-offender sparklines, score regressions and a waste estimate")
  .option("--json", "print the TrendsResult as JSON")
  .action((opts: { json?: boolean }) => {
    const snapshot = currentSnapshot();
    const runs = loadRuns(DATA_DIR);
    const trends = buildTrends(runs, snapshot.tests, new Date());
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(trends, null, 2)}\n`);
      return;
    }
    console.log(`${paintBold("FlakeGuard")} v${VERSION} — trends (store: ${DATA_DIR})`);
    console.log("");
    console.log("Weekly flake (last 8 ISO weeks, zero-filled)");
    console.log(
      padTable(
        ["WEEK", "RUNS", "FAILURES", "PROBLEM", "NEW", "RESOLVED"],
        trends.weeks.map((w) => [
          w.week,
          String(w.runs),
          String(w.failures),
          String(w.problemTests),
          String(w.newProblemTests),
          String(w.resolvedProblemTests),
        ]),
      ).join("\n"),
    );
    console.log("");
    console.log("Top offenders (▁▂▃▄▅▆▇█ = weekly fails)");
    console.log(
      trends.topOffenders.length === 0
        ? "  (no tests tracked — ingest a report first)"
        : padTable(
            ["SPARK", "SCORE", "STATE", "TEST", "OWNER"],
            trends.topOffenders.map((o) => [
              sparkline(o.series.map((s) => s.fails)),
              String(o.score),
              o.state,
              trunc58(o.testKey),
              o.owner ?? "(unmapped)",
            ]),
          ).join("\n"),
    );
    console.log("");
    console.log("Regressions (recent 14d vs prior 14d, score)");
    console.log(
      trends.regressions.length === 0
        ? "  (none)"
        : padTable(
            ["TEST", "OWNER", "PRIOR", "RECENT", "DELTA", "RUNS"],
            trends.regressions.map((r) => [
              trunc58(r.testKey),
              r.owner ?? "(unmapped)",
              String(r.priorScore),
              String(r.recentScore),
              `+${r.delta}`,
              `${r.runsRecent}/${r.runsPrior}`,
            ]),
          ).join("\n"),
    );
    console.log("");
    console.log(`Waste estimate: ${trends.waste.human} — ${trends.waste.note}`);
    console.log(`  ${trends.note}`);
  });

// ── demo ─────────────────────────────────────────────────────────────────────

program
  .command("demo")
  .description("ingest the bundled fixture into an isolated temp store, verify golden counts (exit 1 on mismatch)")
  .action(() => {
    const tmp = mkdtempSync(join(tmpdir(), "flakeguard-demo-"));
    const demoNow = demoAsOfDate();
    const demoNowMs = demoAsOfMs();
    try {
      ingestPaths(tmp, [join(FIXTURE_DIR, "runs")], { autoQuarantine: false });
      // Seed the fixture's CODEOWNERS + quarantine ledger, then apply the policy.
      saveCodeownersText(tmp, readFileSync(join(FIXTURE_DIR, "CODEOWNERS"), "utf8"));
      const seed = JSON.parse(readFileSync(join(FIXTURE_DIR, "quarantine.seed.json"), "utf8")) as { entries?: QuarantineEntry[] };
      saveQuarantine(tmp, seed.entries ?? []);
      const { runs, policy, ledger, codeownersText } = loadAll(tmp);
      const first = buildSnapshot({ runs, policy, ledger, codeownersText, now: demoNow });
      const { ledger: next, applied } = applyQuarantine(first, ledger, demoNow);
      saveQuarantine(tmp, next);
      const snapshot = buildCurrentSnapshot(tmp, demoNow);
      const finalLedger = loadQuarantine(tmp);

      console.log(`${paintBold("FlakeGuard")} v${VERSION} — demo (isolated temp store: ${tmp})`);
      console.log("");
      // summaryLines[0] repeats the header — print from the stats line on.
      for (const line of summaryLines(snapshot, `${FIXTURE_DIR}/runs (freshly ingested)`).slice(1)) console.log(line);
      console.log("");
      console.log("Leaderboard");
      console.log(leaderboardTable(snapshot.tests).join("\n"));
      console.log("");
      console.log("Findings");
      console.log(findingsTable(snapshot.findings).join("\n"));
      console.log("");
      console.log(`quarantine apply → ${applied.length} newly quarantined test(s):`);
      for (const t of applied) console.log(`  ✓ ${t.testKey} (score ${t.score})`);
      console.log("");
      console.log("Quarantine board");
      console.log(quarantineTable(finalLedger, demoNowMs).join("\n"));

      const expiredCount = finalLedger.filter((e) => isExpiredEntry(e, demoNowMs)).length;
      console.log("");
      console.log("Golden verification (fixtures/demo-ci):");
      const checks: Array<[string, boolean, string]> = [
        ["runs", snapshot.stats.runsIngested === GOLDEN.runs, `${snapshot.stats.runsIngested} (expected ${GOLDEN.runs})`],
        ["tests tracked", snapshot.stats.testsTracked === GOLDEN.tests, `${snapshot.stats.testsTracked} (expected ${GOLDEN.tests})`],
        ["findings", snapshot.findings.length === GOLDEN.findings, `${snapshot.findings.length} (expected ${GOLDEN.findings})`],
        ...Object.entries(GOLDEN.bySeverity).map(
          ([sev, n]) =>
            [
              `severity ${sev}`,
              snapshot.stats.bySeverity[sev as keyof typeof snapshot.stats.bySeverity] === n,
              `${snapshot.stats.bySeverity[sev as keyof typeof snapshot.stats.bySeverity]} (expected ${n})`,
            ] as [string, boolean, string],
        ),
        ...Object.entries(GOLDEN.byCode).map(
          ([code, n]) =>
            [`rule ${code}`, (snapshot.stats.byCode[code] ?? 0) === n, `${snapshot.stats.byCode[code] ?? 0} (expected ${n})`] as [string, boolean, string],
        ),
        ["flaky tests", snapshot.stats.flaky === GOLDEN.flaky, `${snapshot.stats.flaky} (expected ${GOLDEN.flaky})`],
        ["failing tests", snapshot.stats.failing === GOLDEN.failing, `${snapshot.stats.failing} (expected ${GOLDEN.failing})`],
        ["quarantined tests", snapshot.stats.quarantined === GOLDEN.quarantined, `${snapshot.stats.quarantined} (expected ${GOLDEN.quarantined})`],
        ["expired quarantines", expiredCount === GOLDEN.expiredQuarantines, `${expiredCount} (expected ${GOLDEN.expiredQuarantines})`],
        ["worst score", snapshot.stats.worstScore === GOLDEN.worstScore, `${snapshot.stats.worstScore} (expected ${GOLDEN.worstScore})`],
      ];
      let allOk = true;
      for (const [name, ok, actual] of checks) {
        allOk = allOk && ok;
        console.log(`  ${ok ? "✓" : "✗"} ${name}: ${actual}`);
      }
      console.log(
        allOk
          ? "\n✓ golden outcome verified — README and docs match reality"
          : "\n✗ golden MISMATCH — update GOLDEN in src/cli/index.ts, README and docs",
      );
      if (!allOk) process.exitCode = 1;
    } catch (err) {
      console.error(`demo fixture failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    if (err instanceof CommanderError) {
      process.exitCode = err.code === "commander.helpDisplayed" || err.code === "commander.version" ? 0 : 2;
      return;
    }
    const message = err instanceof UsageError ? err.message : err instanceof Error ? err.message : String(err);
    console.error(`flakeguard: ${message}`);
    process.exitCode = 2;
  }
}

void main();
