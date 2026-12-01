# FlakeGuard

> **"Flaky tests are silent CI arson. Track the arsonist."**
> Ingest CI test reports, assign weighted heuristic flakiness scores (0–100), auto-quarantine
> chronic flakes under an editable policy, route flake debt to owners via CODEOWNERS,
> and gate CI when quarantines expire.

Part of the **DevTools Lab** by Anik Paul — one engine, two surfaces (CLI ⇄ UI in full
parity), planted-bug fixtures as the test suite.

## Quickstart

```bash
bun install
bun run demo          # golden verification against the bundled fixture (exit 1 on mismatch)
bun run dev           # workspace UI + HTTP API on http://localhost:3109
bun run cli -- ingest fixtures/demo-ci/runs
bun run cli -- score
bun run cli -- quarantine apply && bun run cli -- quarantine list
bun run cli -- report --owner @payments
bun run cli -- gate --max-score 50
bun run cli -- trends                          # weekly flake trend + regressions + waste estimate (v0.2)
bun run typecheck
```

Exit codes: `0` ok · `1` gate failed or demo golden mismatch · `2` usage error.

## What it does

1. **Ingest** — CI reports in three formats (auto-detected per file): canonical FlakeGuard
   JSON, JUnit XML (works with Vitest/Jest/Playwright `--reporter=junit`), Jest/Vitest
   `--json`. Deduped by runId, stored append-only (`data/runs.jsonl`).
2. **Score** — time-decayed weighted heuristic (half-life 14 days): flip rate,
   failure rate and retry rate combined at `0.5 / 0.3 / 0.2` → `stable / flaky / failing / quarantined`.
3. **Quarantine** — policy-driven auto-quarantine with expiry dates and an active/expired
   board (`data/quarantine.json`).
4. **Own** — CODEOWNERS routing → per-owner flake reports; unmapped files are flagged.
5. **Gate** — `gate --max-score 50` fails CI on over-budget scores or expired quarantines.
6. **Trends (new in v0.2.0)** — weekly flake buckets (last 8 ISO weeks, zero-filled), top-offender
   ▁▂▃▄▅▆▇█ sparklines, score regressions (recent 14 days vs prior 14 days) and a CI-waste
   estimate — via `trends`, `GET /api/trends` and the UI's Trends tab. The CI gate is now also
   available over HTTP (`GET /api/gate?max-score=N`) and from the Policy tab.

## Golden numbers (bundled fixture — verified by `bun run demo`)

| Check | Value |
|---|---|
| runs ingested | **48** (3 suites, 24 days of synthetic CI) |
| tests tracked | **11** |
| findings | **10** — 1 critical / 5 high / 2 medium / 1 low / 1 info |
| per rule | F001:4 · F002:1 · F003:1 · F004:2 · F005:1 · F006:1 |
| states | 2 flaky · 1 failing · 4 quarantined · 1 expired |
| worst score | **76** |

Planted bugs the demo proves are caught: an every-run alternator (F001), a test that
starts failing mid-history (F002), an expired quarantine (F003), a retry storm (F004),
a file with no owner (F005), and a rare run with too little evidence (F006).

## Policy (editable at runtime)

`flakeScoreThreshold 25` · `minRuns 5` · `autoQuarantineScore 60` · `quarantineDays 30` ·
`retryBudget 2` · `maxFailingRuns 5` — via `policy set --flag value` or the Policy tab.

## HTTP API (same engine as the CLI)

`GET /api/health` · `GET /api/report` · `POST /api/ingest {path|json}` ·
`POST /api/reset` · `GET /api/tests` · `GET /api/heatmap` · `GET /api/trends` · `GET /api/gate?max-score=N` ·
`GET /api/quarantine` ·
`POST /api/quarantine/apply` · `GET /api/owners` · `GET/POST /api/policy` ·
`GET /api/history` · `GET /api/export?format=json|md|csv` · `GET /api/docs`

## Architecture

```
src/engine/   pure deterministic core (ingest, store, score, rules, owners, heatmap, policy, trends)
src/cli/      thin Commander wrapper (exit codes 0/1/2)
src/server/   Express: serves the engine over HTTP + the static UI
src/ui/       vanilla HTML/CSS/JS dashboard (no frameworks, no build step, no CDNs)
fixtures/     48 synthetic CI runs + CODEOWNERS with planted flake patterns (the test corpus)
docs/         DOCS.md — full reference rendered inside the app's Docs tab
```

- **PATH RULE** — every path anchors to `import.meta.url`, never `process.cwd()`.
- **Determinism** — static fixture files ⇒ byte-stable `demo` output.
- **CI gate** — `gate` exits 1 on violations; wire it into any pipeline.

## License

MIT © Anik Paul
