/**
 * FlakeGuard — policy defaults, validation and coercion.
 * Pure module: no IO. The store (store.ts) persists the validated policy to
 * data/policy.json; the CLI `policy set` command and POST /api/policy both go
 * through validatePolicyFields() so bad values can never reach the engine.
 */
import type { Policy } from "./types";

export const DEFAULT_POLICY: Policy = {
  flakeScoreThreshold: 25,
  minRuns: 5,
  autoQuarantineScore: 60,
  quarantineDays: 30,
  retryBudget: 2,
  maxFailingRuns: 5,
};

export interface PolicyFieldSpec {
  key: keyof Policy;
  label: string;
  min: number;
  max: number;
  description: string;
}

/** Validation limits per field — integers only, inclusive bounds. */
export const POLICY_SPECS: readonly PolicyFieldSpec[] = [
  {
    key: "flakeScoreThreshold",
    label: "flakeScoreThreshold",
    min: 0,
    max: 100,
    description: "score ≥ this marks a test flaky (0-100)",
  },
  {
    key: "minRuns",
    label: "minRuns",
    min: 1,
    max: 10000,
    description: "minimum counted runs before flip/fail evidence is trusted",
  },
  {
    key: "autoQuarantineScore",
    label: "autoQuarantineScore",
    min: 0,
    max: 100,
    description: "score ≥ this auto-quarantines a test at ingest / apply (0-100)",
  },
  {
    key: "quarantineDays",
    label: "quarantineDays",
    min: 1,
    max: 3650,
    description: "quarantine lifetime in days",
  },
  {
    key: "retryBudget",
    label: "retryBudget",
    min: 0,
    max: 100,
    description: "retries tolerated per run before F004 fires",
  },
  {
    key: "maxFailingRuns",
    label: "maxFailingRuns",
    min: 1,
    max: 10000,
    description: "longest consecutive-failure streak tolerated before F002 fires",
  },
];

function coerceInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isInteger(n) ? n : null;
}

/** Validate a full policy object; throws with an actionable message. */
export function validatePolicy(input: unknown): Policy {
  if (input === null || typeof input !== "object") throw new Error("policy must be a JSON object");
  const raw = input as Record<string, unknown>;
  const out: Policy = { ...DEFAULT_POLICY };
  for (const spec of POLICY_SPECS) {
    const n = coerceInt(raw[spec.key]);
    if (n === null || n < spec.min || n > spec.max) {
      throw new Error(`invalid ${spec.label}: ${JSON.stringify(raw[spec.key] ?? null)} — expected an integer between ${spec.min} and ${spec.max} (${spec.description})`);
    }
    out[spec.key] = n;
  }
  return out;
}

/**
 * Merge a partial update over the current policy, then validate the result.
 * Unknown keys are rejected so typos surface immediately (UsageError in CLI).
 */
export function validatePolicyFields(partial: Record<string, unknown>, current: Policy): Policy {
  const known = new Set<string>(POLICY_SPECS.map((s) => s.key as string));
  for (const key of Object.keys(partial)) {
    if (!known.has(key)) {
      const valid = POLICY_SPECS.map((s) => s.key).join(", ");
      throw new Error(`unknown policy field "${key}" — valid fields: ${valid}`);
    }
  }
  return validatePolicy({ ...current, ...partial });
}

/**
 * Tolerant load-time coercion: any invalid/missing field falls back to its
 * default so a hand-edited policy.json can never crash the engine.
 */
export function coercePolicy(raw: unknown): Policy {
  const out: Policy = { ...DEFAULT_POLICY };
  if (raw === null || typeof raw !== "object") return out;
  const obj = raw as Record<string, unknown>;
  for (const spec of POLICY_SPECS) {
    const n = coerceInt(obj[spec.key]);
    if (n !== null && n >= spec.min && n <= spec.max) out[spec.key] = n;
  }
  return out;
}
