/**
 * FlakeGuard — the append-only JSONL store + derived files.
 *
 *   <dataDir>/runs.jsonl       one line per ingested run {runId, startedAt, suite, ingestedAt, sourceFile, tests:[…]}
 *   <dataDir>/policy.json      the guardrail policy (seeded from built-in defaults)
 *   <dataDir>/quarantine.json  the quarantine ledger
 *   <dataDir>/codeowners       the CODEOWNERS text used for owner routing
 *   <dataDir>/state.json       derived snapshot (recomputed after each ingest)
 *
 * `data/` is created on demand. All paths derive from the dataDir argument —
 * callers anchor it via import.meta.url (see paths.ts); the demo uses an
 * isolated temp dir so it can never pollute the server's store.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_POLICY, coercePolicy } from "./policy";
import type { FlakeSnapshot, Policy, QuarantineEntry, RunRecord } from "./types";

export interface StorePaths {
  dataDir: string;
  runsFile: string;
  policyFile: string;
  quarantineFile: string;
  stateFile: string;
  codeownersFile: string;
}

export function storePaths(dataDir: string): StorePaths {
  return {
    dataDir,
    runsFile: join(dataDir, "runs.jsonl"),
    policyFile: join(dataDir, "policy.json"),
    quarantineFile: join(dataDir, "quarantine.json"),
    stateFile: join(dataDir, "state.json"),
    codeownersFile: join(dataDir, "codeowners"),
  };
}

export function ensureDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
}

// ── runs.jsonl (append-only) ─────────────────────────────────────────────────

export function loadRuns(dataDir: string): RunRecord[] {
  const p = storePaths(dataDir).runsFile;
  if (!existsSync(p)) return [];
  const out: RunRecord[] = [];
  const lines = readFileSync(p, "utf8").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const raw = JSON.parse(trimmed) as Partial<RunRecord>;
      if (typeof raw.runId !== "string" || raw.runId === "" || !Array.isArray(raw.tests)) continue;
      out.push({
        runId: raw.runId,
        startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
        suite: typeof raw.suite === "string" ? raw.suite : "unknown",
        ingestedAt: typeof raw.ingestedAt === "string" ? raw.ingestedAt : "",
        sourceFile: typeof raw.sourceFile === "string" ? raw.sourceFile : "",
        tests: raw.tests.map((t) => ({
          file: typeof t?.file === "string" ? t.file : "",
          name: typeof t?.name === "string" ? t.name : "",
          status: t?.status === "failed" ? "failed" : t?.status === "skipped" ? "skipped" : "passed",
          durationMs: typeof t?.durationMs === "number" && Number.isFinite(t.durationMs) ? t.durationMs : 0,
          retries: typeof t?.retries === "number" && Number.isFinite(t.retries) ? t.retries : 0,
        })),
      });
    } catch {
      // a torn/malformed line never crashes the tool — skip it
    }
  }
  return out;
}

export function runIdsOf(runs: RunRecord[]): Set<string> {
  return new Set(runs.map((r) => r.runId));
}

/** Append the non-duplicate runs; returns how many were added vs duplicates. */
export function appendRuns(dataDir: string, runs: RunRecord[]): { added: number; duplicates: number } {
  if (runs.length === 0) return { added: 0, duplicates: 0 };
  ensureDataDir(dataDir);
  const p = storePaths(dataDir).runsFile;
  const existing = runIdsOf(loadRuns(dataDir));
  let added = 0;
  let duplicates = 0;
  const lines: string[] = [];
  for (const run of runs) {
    if (existing.has(run.runId)) {
      duplicates += 1;
      continue;
    }
    existing.add(run.runId);
    lines.push(JSON.stringify(run));
    added += 1;
  }
  if (lines.length > 0) appendFileSync(p, lines.join("\n") + "\n", "utf8");
  return { added, duplicates };
}

export function wipeRuns(dataDir: string): void {
  const p = storePaths(dataDir).runsFile;
  if (existsSync(p)) rmSync(p, { force: true });
}

// ── policy.json ──────────────────────────────────────────────────────────────

export function loadPolicy(dataDir: string): Policy {
  const p = storePaths(dataDir).policyFile;
  if (!existsSync(p)) return { ...DEFAULT_POLICY };
  try {
    return coercePolicy(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

export function savePolicy(dataDir: string, policy: Policy): void {
  ensureDataDir(dataDir);
  writeFileSync(storePaths(dataDir).policyFile, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
}

// ── quarantine.json ──────────────────────────────────────────────────────────

export function loadQuarantine(dataDir: string): QuarantineEntry[] {
  const p = storePaths(dataDir).quarantineFile;
  if (!existsSync(p)) return [];
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((e): e is QuarantineEntry => e !== null && typeof e === "object" && typeof (e as QuarantineEntry).testKey === "string")
      .map((e) => ({
        testKey: e.testKey,
        reason: typeof e.reason === "string" ? e.reason : "",
        score: typeof e.score === "number" ? e.score : 0,
        rule: typeof e.rule === "string" ? e.rule : "manual",
        createdAt: typeof e.createdAt === "string" ? e.createdAt : "",
        expiresAt: typeof e.expiresAt === "string" ? e.expiresAt : "",
        active: e.active !== false,
      }));
  } catch {
    return [];
  }
}

export function saveQuarantine(dataDir: string, entries: QuarantineEntry[]): void {
  ensureDataDir(dataDir);
  writeFileSync(storePaths(dataDir).quarantineFile, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
}

// ── codeowners ───────────────────────────────────────────────────────────────

export function loadCodeownersText(dataDir: string): string | null {
  const p = storePaths(dataDir).codeownersFile;
  if (!existsSync(p)) return null;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

export function saveCodeownersText(dataDir: string, text: string): void {
  ensureDataDir(dataDir);
  writeFileSync(storePaths(dataDir).codeownersFile, text, "utf8");
}

// ── state.json (derived snapshot) ────────────────────────────────────────────

export function saveState(dataDir: string, snapshot: FlakeSnapshot): void {
  ensureDataDir(dataDir);
  writeFileSync(storePaths(dataDir).stateFile, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}

export function removeStoreFile(dataDir: string, which: keyof Omit<StorePaths, "dataDir">): void {
  const p = storePaths(dataDir)[which];
  if (existsSync(p)) rmSync(p, { force: true });
}

/** Store is considered "empty" when runs.jsonl is missing or zero-length. */
export function storeIsEmpty(dataDir: string): boolean {
  const p = storePaths(dataDir).runsFile;
  if (!existsSync(p)) return true;
  try {
    return statSync(p).size === 0;
  } catch {
    return true;
  }
}
