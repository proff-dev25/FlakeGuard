# FlakeGuard — flaky-test quarantine, scoring & ownership

> Every CI run you ingest becomes a weighted flakiness score, a quarantine ledger with expiry, CODEOWNERS routing, and a CI gate — so flake debt is paid down, not ignored.

## 1. What is FlakeGuard?

FlakeGuard is a standalone, open-source **flaky-test radar and quarantine desk**. It ingests CI test reports (canonical JSON, JUnit XML, Jest/Vitest `--json`), assigns **time-decayed weighted heuristic scores (0–100)**, auto-quarantines chronic flakes under an editable policy, routes flake debt via **CODEOWNERS**, and **gates CI** when scores blow the budget or quarantines expire.

It ships as a CLI (`flakeguard ingest | score | quarantine | report | gate | policy | heatmap | trends | demo`) and an Express web UI with full CLI ⇄ UI parity. Store = append-only JSONL + derived snapshot — zero external services.

## 2. The problem

| Failure mode | Typical symptom |
| --- | --- |
| Blind retries | Mask real races; CI “green” means nothing |
| Delete the test | Coverage gone; bug still in prod |
| Quarantine forever | Rot with no owner and no expiry |
| SaaS-only flake tools | Paid BuildPulse / Datadog — no OSS TS desk with score + quarantine + ownership + gate |
| Shared flake void | Debt lands nowhere; nobody owns the fix |

Jest/Vitest/Playwright retries are per-run. FlakeGuard is **cross-run** scoring with a clock on quarantines.

## 3. Features — CLI ⇄ UI

| Feature | CLI | Web UI |
| --- | --- | --- |
| Ingest reports | `ingest <dir\|file…>` | Dashboard path + paste JSON |
| Leaderboard / scores | `score` | Dashboard + timeline drawer |
| Heatmap | `heatmap` | Heatmap tab |
| Trends / waste / regressions | `trends` | Trends tab |
| Quarantine board | `quarantine list` / `apply` | Quarantine tab |
| Owner rollup | `report --owner` | Owners tab |
| Policy | `policy show` / `set` | Policy tab |
| CI gate | `gate --max-score` | Policy gate card (`GET /api/gate`) |
| History / export | — | History · JSON/MD/CSV export |
| Docs | — | Docs tab (`GET /api/docs`) |
| Golden demo | `demo` | Boot fixture + Reset |

## 4. Architecture

```
flakeguard/
├── src/
│   ├── cli/index.ts
│   ├── server/index.ts          # default port 3109
│   ├── ui/                      # Dashboard · Heatmap · Quarantine · Owners · Trends · Policy · History · Docs
│   ├── md.ts
│   └── engine/
│       ├── ingest.ts + adapters # FlakeGuard JSON · JUnit · Jest/Vitest --json
│       ├── store.ts             # data/runs.jsonl + state.json + policy + quarantine
│       ├── score.ts             # 0–100 time-decayed weighted heuristic
│       ├── rules.ts             # F001–F006
│       ├── owners.ts            # CODEOWNERS
│       ├── heatmap.ts / trends.ts / policy.ts
│       └── types.ts
├── fixtures/demo-ci/            # 48 synthetic runs · planted flake patterns
└── docs/DOCS.md
```

Data flow:

```
 CI reports (JSON / JUnit / Jest)
        ▼
   ingest adapters (dedupe by runId)
        ▼
   store (JSONL + derived state)
        ▼
   score.ts → metrics + state
        ▼
   rules F001–F006 + quarantine policy
        ▼
   CLI tables / gate exit codes · Express UI
```

**PATH RULE:** every package path anchors to `import.meta.url` — never `process.cwd()` for tool-owned paths. Absolute ingest targets audit external report dirs.

## 5. Quickstart (30 seconds)

```bash
npm install
npm run demo                         # fixture ingest + golden verify (exit 1 on mismatch)
npm run cli -- score
npm run cli -- gate --max-score 50
PORT=3109 npm run dev                # http://localhost:3109
```

Server pre-ingests the bundled fixture on first boot. `POST /api/reset` restores fixture-only state after your ingests.

## 6. How scoring & state work

- **Test identity** (`testKey`) = `"<file> › <name>"`.
- **Adapters** (auto-detect per file): ① FlakeGuard JSON `{runId, startedAt, suite, tests:[…]}`, ② JUnit XML, ③ Jest/Vitest `--json`.
- **Score** (deterministic, half-life 14 days): flip rate / failure rate / retry rate at `0.5 / 0.3 / 0.2` with recency `w = 0.5^(ageDays/14)` → **0–100** (heuristic — not a formal statistical model).
- **State precedence:** `quarantined` (active ledger) > `failing` (weighted failRate ≥ 0.9 && runs ≥ minRuns) > `flaky` (score ≥ threshold, default 25) > `stable`.
- **Default policy:** `flakeScoreThreshold 25`, `minRuns 5`, `autoQuarantineScore 60`, `quarantineDays 30`, `retryBudget 2`, `maxFailingRuns 5`.
- **Ownership:** CODEOWNERS last-match-wins; unmapped files → F005.

## 7. CLI reference

Exit codes: **0** ok · **1** gate failed / demo golden mismatch · **2** usage error.

| Command | Flags | What it does |
| --- | --- | --- |
| `ingest <targets…>` | `--json`, `--codeowners`, `--suite` | Ingest files/dirs (auto-detect, dedupe by runId) |
| `score` | `--json` | Leaderboard: runs, flips, score, state, owner |
| `quarantine list` | `--json` | Active vs expired board |
| `quarantine apply` | `--json` | Auto-quarantine score ≥ policy threshold |
| `report` | `--owner <@team>`, `--json` | Flake report, optional owner filter |
| `gate` | `--max-score <n>` (default 50), `--json` | Exit 1 on over-budget non-quarantined scores or expired quarantines |
| `policy show` / `set` | policy field flags | Read/update guardrails |
| `heatmap` | `--json` | Suite × ISO-week grid |
| `trends` | `--json` | 8-week buckets, sparklines, regressions, CI-waste estimate |
| `demo` | — | Fresh fixture + golden verification (`DEMO_AS_OF` clock) |

## 8. HTTP API (default port 3109)

| Method | Path | Response |
| --- | --- | --- |
| GET | `/api/health` | `{ok, name, version, uptimeSec, runsIngested, testsTracked, activeQuarantines, flaky, worstScore}` |
| GET | `/api/report` | Full snapshot (tests, findings, stats, policy) |
| POST | `/api/ingest` | `{path}` or `{json, suite?}` → ingest + snapshot |
| POST | `/api/reset` | Wipe user ingests; restore fixture |
| GET | `/api/tests` | Scored test list |
| GET | `/api/heatmap` | Suite × week grid |
| GET | `/api/trends` | Weekly buckets, offenders, regressions, waste |
| GET | `/api/quarantine` | Ledger |
| POST | `/api/quarantine/apply` | Run auto-quarantine |
| GET | `/api/owners` | Per-owner rollup |
| GET / POST | `/api/policy` | Read / update (validated) |
| GET | `/api/gate?max-score=N` | Same verdict as CLI `gate` (read-only) |
| GET | `/api/history` | Last 8 ingests |
| GET | `/api/export?format=json\|md\|csv` | Attachment download |
| GET | `/api/docs` | `{markdown, html}` — this document |
| * | unknown `/api/*` | JSON 404 + hint |

## 9. Web UI guide

Tabs: **Dashboard · Heatmap · Quarantine · Owners · Trends · Policy · History · Docs**.

- **Dashboard** — ingest (path / paste), stats, worst-tests leaderboard + run timeline drawer, findings by rule, export.
- **Heatmap** — suite × week intensity grid.
- **Quarantine** — active vs expired + Apply policy.
- **Owners** — CODEOWNERS cards with flaky tests.
- **Trends** — 8-week bars, sparklines, regression table, waste estimate.
- **Policy** — six fields + **CI gate** card (`GET /api/gate`).
- **History** — revisit prior ingest snapshots.
- **Docs** — this file.

## 10. CLI ⇄ UI parity

| CLI | UI |
| --- | --- |
| `ingest` | Dashboard ingest |
| `score` | Dashboard leaderboard |
| `heatmap` / `trends` | Heatmap / Trends tabs |
| `quarantine list` / `apply` | Quarantine tab |
| `report --owner` | Owners tab |
| `policy show` / `set` | Policy form |
| `gate` | Policy gate card (wire CLI in CI for exit code) |
| `demo` | Boot fixture · Reset |

Same engine modules — UI is a viewer, never a second brain.

## 11. Findings reference

| Code | Severity | Catches | Fix recipe |
| --- | --- | --- | --- |
| F001 | high | flipRate ≥ 0.5 over ≥ minRuns | Deflake (time/random/network); don’t only retry |
| F002 | critical | weighted failRate ≥ 0.9 | Fix or delete — broken, not flaky |
| F003 | high | Quarantine past expiry | Fix now; budget spent |
| F004 | medium | retryRate ≥ 0.4 or retries > budget | Cap retries; fix the race |
| F005 | low | No CODEOWNERS match | Add an owner |
| F006 | info | Fewer runs than minRuns | Ingest more history |

**Golden demo** (`npm run demo`, frozen `DEMO_AS_OF`): **48 runs · 11 tests · 10 findings** (1 critical / 5 high / 2 medium / 1 low / 1 info) · **F001:4, F002:1, F003:1, F004:2, F005:1, F006:1** · **2 flaky · 1 failing · 4 quarantined · 1 expired · worst score 76**.

## 12. How it helps engineers — three concrete scenarios

### Scenario A — separate flake from broken

F001 (alternator) vs F002 (always-fail) tell you whether to deflake or delete. Score + state stop treating every red X as “just flaky.”

### Scenario B — quarantine with a clock

`quarantine apply` keeps CI green; F003 + `gate` force expiry. “Temporarily disabled” becomes tracked debt with an owner.

### Scenario C — wire the merge gate

```yaml
- run: npm run cli -- gate --max-score 50
```

Fails on expired quarantines or over-budget non-quarantined scores — flake debt cannot accumulate silently.

## 13. Limitations (honest)

- Scores are **weighted heuristics**, not hypothesis tests or confidence intervals.
- Needs **ingested CI history** — does not scan app `src/` for flakes by itself.
- Quarantined tests are excluded from the score gate by design — easy to misread “green” as “no flakes.”
- Demo uses frozen `DEMO_AS_OF` for F003; production gate/UI use wall clock.

## 14. FAQ

**Where does data live?** `data/runs.jsonl`, `data/state.json`, `data/policy.json`, quarantine ledger — local, gitignored runtime.

**Can I point at any CI export folder?** Yes — `ingest /abs/path/to/reports` or Dashboard path input.

**Does the UI replace CI exit codes?** No. Use CLI `gate` in pipelines; UI gate card is for exploration.

## 15. Contributing

```bash
npm install
npm run typecheck
npm run demo          # must exit 0
```

Change engine → update `fixtures/demo-ci` + `GOLDEN` in CLI + this DOCS file together.

## 16. License

MIT © Anik Paul — see `LICENSE`.

## What’s included since v0.2.0

- **Trends engine** (`trends.ts`): 8 ISO weeks, sparklines, 14d regressions, waste estimate — `trends` CLI, `GET /api/trends`, Trends tab.
- **CI gate via API + UI**: `GET /api/gate?max-score=N` mirrors CLI; Policy tab gate card.
