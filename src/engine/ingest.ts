/**
 * FlakeGuard — ingest adapters. Auto-detects the format of every report
 * (per file) and normalizes it into RunRecords:
 *
 *   a) canonical FlakeGuard JSON  {runId, startedAt, suite, tests:[{file,name,status,durationMs,retries}]}
 *   b) JUnit XML                  tolerant regex extraction of <testsuite> + <testcase>
 *                                 (each <testsuite> block becomes one run)
 *   c) Jest/Vitest --json         {testResults:[{assertionResults:[…]}], startTime?}
 *
 * Detection is content-based: leading "<" → JUnit, JSON with `runId`+`tests`
 * → canonical, JSON with `testResults` → Jest. runIds for derived formats are
 * content hashes (fnv1a8) so re-ingesting the same report dedupes cleanly.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { RunRecord, TestResult, TestStatus } from "./types";

export type ReportFormat = "canonical" | "junit" | "jest";

export interface ParsedRun {
  runId: string;
  startedAt: string;
  suite: string;
  tests: TestResult[];
}

export interface DetectedReport {
  format: ReportFormat;
  runs: ParsedRun[];
}

/** Deterministic 8-hex FNV-1a content hash — for derived runIds, not crypto. */
export function fnv1a8(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function normStatus(raw: unknown): TestStatus {
  const s = String(raw ?? "").toLowerCase();
  if (s.startsWith("pass")) return "passed";
  if (s.startsWith("fail") || s === "error") return "failed";
  return "skipped"; // skipped / pending / todo / anything else
}

function normDuration(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function normRetries(raw: unknown): number {
  const n = typeof raw === "number" ? raw : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

// ── a) canonical FlakeGuard JSON ─────────────────────────────────────────────

function parseCanonical(body: unknown, opts: { suite?: string }): DetectedReport {
  if (body === null || typeof body !== "object") throw new Error("canonical report must be a JSON object");
  const obj = body as Record<string, unknown>;
  const runId = typeof obj.runId === "string" && obj.runId.trim() !== "" ? obj.runId.trim() : null;
  if (!runId) throw new Error('canonical report needs a non-empty "runId" field');
  if (!Array.isArray(obj.tests)) throw new Error('canonical report needs a "tests" array');
  const tests: TestResult[] = [];
  for (const raw of obj.tests) {
    if (raw === null || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    const name = typeof t.name === "string" ? t.name : "";
    if (!name) continue; // a test without a name has no identity
    tests.push({
      file: typeof t.file === "string" ? t.file : "",
      name,
      status: normStatus(t.status),
      durationMs: normDuration(t.durationMs),
      retries: normRetries(t.retries),
    });
  }
  const suite = opts.suite ?? (typeof obj.suite === "string" && obj.suite.trim() !== "" ? obj.suite.trim() : "unknown");
  const startedAt = typeof obj.startedAt === "string" ? obj.startedAt : "";
  return { format: "canonical", runs: [{ runId, startedAt, suite, tests }] };
}

// ── b) JUnit XML ─────────────────────────────────────────────────────────────

const SUITE_RE = /<testsuite\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testsuite>)/gi;
const TESTCASE_RE = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;

function xmlAttr(tag: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? (m[1] ?? m[2] ?? "") : "";
}

function parseJunit(text: string, opts: { suite?: string }): DetectedReport {
  const label = fnv1a8(text);
  const runs: ParsedRun[] = [];
  SUITE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SUITE_RE.exec(text)) !== null) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const suiteName = opts.suite ?? (xmlAttr(attrs, "name") || "junit");
    const timestamp = xmlAttr(attrs, "timestamp");
    const tests: TestResult[] = [];
    TESTCASE_RE.lastIndex = 0;
    let tc: RegExpExecArray | null;
    while ((tc = TESTCASE_RE.exec(body)) !== null) {
      const tcAttrs = tc[1] ?? "";
      const tcBody = tc[2] ?? "";
      const name = xmlAttr(tcAttrs, "name");
      if (!name) continue;
      const classname = xmlAttr(tcAttrs, "classname");
      const timeSec = Number.parseFloat(xmlAttr(tcAttrs, "time"));
      const status: TestStatus = /<(failure|error)\b/i.test(tcBody)
        ? "failed"
        : /<skipped\b/i.test(tcBody)
          ? "skipped"
          : "passed";
      tests.push({
        file: classname,
        name,
        status,
        durationMs: Number.isFinite(timeSec) ? Math.max(0, Math.round(timeSec * 1000)) : 0,
        retries: 0,
      });
    }
    runs.push({
      runId: `junit:${suiteName}:${label}`,
      startedAt: timestamp,
      suite: suiteName,
      tests,
    });
  }
  if (runs.length === 0) throw new Error("no <testsuite> blocks found — not a parseable JUnit XML report");
  return { format: "junit", runs };
}

// ── c) Jest / Vitest --json ──────────────────────────────────────────────────

interface JestAssertion {
  ancestorTitles?: unknown;
  fullName?: unknown;
  title?: unknown;
  status?: unknown;
  duration?: unknown;
  retries?: unknown;
}

interface JestReport {
  testResults?: Array<{ name?: unknown; assertionResults?: JestAssertion[] }>;
  startTime?: unknown;
}

function jestFilePath(entry: { name?: unknown }, assertion: JestAssertion): string {
  if (typeof entry.name === "string" && entry.name.trim() !== "") {
    return entry.name.replace(/\\/g, "/");
  }
  if (Array.isArray(assertion.ancestorTitles)) {
    return assertion.ancestorTitles.map((t) => String(t)).filter(Boolean).join(" › ");
  }
  return "";
}

function parseJest(body: unknown, opts: { suite?: string }): DetectedReport {
  if (body === null || typeof body !== "object") throw new Error("jest report must be a JSON object");
  const obj = body as JestReport;
  if (!Array.isArray(obj.testResults)) throw new Error('jest report needs a "testResults" array');
  const tests: TestResult[] = [];
  for (const entry of obj.testResults) {
    if (entry === null || typeof entry !== "object" || !Array.isArray(entry.assertionResults)) continue;
    for (const a of entry.assertionResults) {
      const ancestors = Array.isArray(a.ancestorTitles) ? a.ancestorTitles.map((t) => String(t)).filter(Boolean) : [];
      const title = typeof a.title === "string" ? a.title : "";
      const name =
        typeof a.fullName === "string" && a.fullName.trim() !== ""
          ? a.fullName
          : [...ancestors, title].filter(Boolean).join(" › ");
      if (!name) continue;
      tests.push({
        file: jestFilePath(entry, a),
        name,
        status: normStatus(a.status),
        durationMs: normDuration(a.duration),
        retries: normRetries(a.retries),
      });
    }
  }
  const startTime = typeof obj.startTime === "number" && Number.isFinite(obj.startTime) ? new Date(obj.startTime).toISOString() : "";
  const runId = `jest:${fnv1a8(text_key(body))}`;
  const suite = opts.suite ?? firstSuiteOf(tests) ?? "jest";
  return { format: "jest", runs: [{ runId, startedAt: startTime, suite, tests }] };
}

function text_key(body: unknown): string {
  return JSON.stringify(body);
}

function firstSuiteOf(tests: TestResult[]): string | null {
  for (const t of tests) {
    if (t.file) {
      const dir = dirname(t.file);
      const base = basename(dir === "." ? t.file : dir);
      return base || null;
    }
  }
  return null;
}

// ── detection ────────────────────────────────────────────────────────────────

/**
 * Detect the format of one report (raw text) and parse it.
 * `opts.suite` overrides the derived suite name (UI paste field).
 */
export function detectAndParse(text: string, opts: { suite?: string } = {}): DetectedReport {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new Error("report is empty");
  if (trimmed.startsWith("<")) return parseJunit(trimmed, opts);
  let body: unknown;
  try {
    body = JSON.parse(trimmed);
  } catch {
    throw new Error("unrecognized report format — expected FlakeGuard JSON, JUnit XML or Jest/Vitest --json output");
  }
  if (body !== null && typeof body === "object") {
    const obj = body as Record<string, unknown>;
    if (obj.runId !== undefined || obj.tests !== undefined) return parseCanonical(body, opts);
    if (obj.testResults !== undefined) return parseJest(body, opts);
  }
  throw new Error('JSON detected but it is neither a canonical report (runId + tests) nor Jest output (testResults)');
}

/**
 * Attach store metadata (ingestedAt / sourceFile) to parsed runs.
 * `sourceLabel` labels pasted reports (no backing file).
 */
export function toRunRecords(
  parsed: DetectedReport,
  sourceFile: string,
  ingestedAt: string,
): RunRecord[] {
  return parsed.runs.map((r) => ({
    runId: r.runId,
    startedAt: r.startedAt,
    suite: r.suite,
    ingestedAt,
    sourceFile,
    tests: r.tests,
  }));
}

// ── file collection (for ingest <dir>) ───────────────────────────────────────

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "data"]);
const MAX_REPORT_BYTES = 1_000_000;

export interface ReportFile {
  abs: string;
  /** posix-style path relative to the ingest root (or the file name itself) */
  rel: string;
}

/** Deterministic recursive collection of report candidate files, sorted by rel path. */
export function collectReportFiles(target: string): ReportFile[] {
  const st = statSync(target);
  if (st.isFile()) return [{ abs: target, rel: basename(target) }];
  const out: ReportFile[] = [];
  const visit = (abs: string, rel: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childAbs = join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(childAbs, childRel);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = statSync(childAbs).size;
        } catch {
          continue;
        }
        if (size > MAX_REPORT_BYTES) continue;
        out.push({ abs: childAbs, rel: childRel });
      }
    }
  };
  visit(target, "");
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

/** Read a report file; throws with an actionable message when unreadable. */
export function readReportFile(abs: string): string {
  return readFileSync(abs, "utf8");
}
