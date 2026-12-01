# FlakeGuard demo fixture — `fixtures/demo-ci/`

A deterministic, fully static CI history for a fictional `shop` monorepo: **48 test runs**
(`runs/run-001.json` … `runs/run-048.json`) over 24 days (2026-01-05 → 2026-01-28, two runs per
day), **3 suites** (web 09:00 UTC daily · api 17:00 UTC on odd days · e2e 17:00 UTC on even days)
and **11 distinct tests** engineered to trip every FlakeGuard rule. No randomness anywhere —
every file is static, so every ingest produces byte-identical results.

## What's planted where

| Test (`file › name`) | Suite | Shape | Expected rule(s) / state |
| --- | --- | --- | --- |
| `tests/checkout.spec.ts › pay with card › succeeds` | web | flips pass↔fail on **every** run (24 runs) | **F001** · score ≈ 65 → auto-quarantined |
| `tests/checkout.spec.ts › pay with wallet › settles` | web | added day 10, then fails **every** run | **F002** (critical) · state `failing` |
| `tests/auth.spec.ts › login with valid credentials` | web | always passes but retries **3–4×** on 16 of 24 runs | **F004** (retry storm) · state `stable` |
| `tests/auth.spec.ts › registers a new user` | web | always passes, no retries | — (stable contrast) |
| `tests/search.spec.ts › empty query shows suggestions` | web | appears in only **2 runs** | **F006** (low confidence) |
| `tests/experiments/chaos.spec.ts › kills a pod gracefully` | web | fails every 3rd day (flipRate ≈ 0.65) | **F001** + **F005** (file has **no CODEOWNERS match**) · state `flaky` |
| `tests/api/payments.spec.ts › refunds within 30 days › applies fee` | api | alternates on all 12 api runs | **F001** · score ≈ 66 → auto-quarantined |
| `tests/api/users.spec.ts › lists users with pagination` | api | always passes — but seeded **actively quarantined** (manual, pinned to 2099) | state `quarantined` |
| `tests/api/webhooks.spec.ts › verifies hmac signature` | api | fails 6 of the last 8 api runs (flipRate 0.45 — just under F001) | state `flaky` (score ≈ 40, **not** auto-quarantined) |
| `tests/e2e/checkout-flow.spec.ts › completes a purchase end to end` | e2e | alternates on all 12 e2e runs **and** retries 2× on its failures | **F001** + **F004** · score ≈ 76 (worst) → auto-quarantined |
| `tests/e2e/login-flow.spec.ts › session persists across reload` | e2e | passes 11 runs, **skipped** on day 12 | — (stable contrast; demonstrates skipped handling) |

`quarantine.seed.json` ships two manual ledger entries: one for the chaos test that
**expired 2026-01-03** (expired relative to frozen demo clock `2026-02-01` → **F003** fires) and
one for the users test **pinned to 2099-12-31** (stays active forever, so the demo never drifts).

`CODEOWNERS` maps checkout → `@payments`, auth/search → `@web`, `tests/api/` + `tests/e2e/` →
`@platform`, and deliberately leaves `tests/experiments/` unmapped.

## Golden outcome (fixture-only store, after `quarantine apply`)

- 48 runs · 11 tests
- findings: **10** — 1 critical / 5 high / 2 medium / 1 low / 1 info
  (F001 ×4 · F002 ×1 · F003 ×1 · F004 ×2 · F005 ×1 · F006 ×1)
- states: 2 flaky · 1 failing · **4 quarantined** (3 auto + 1 seeded) · 4 stable
- worst score **76** (`tests/e2e/checkout-flow.spec.ts › completes a purchase end to end`)
- quarantine ledger: 5 entries — 4 active, **1 expired**

`bun run demo` verifies these counts line-by-line; the exact numbers are hardcoded in
`src/cli/index.ts` (GOLDEN) and quoted in the root README and `docs/DOCS.md`.
