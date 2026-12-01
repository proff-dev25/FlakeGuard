/**
 * PATH RULE — every tool-owned filesystem path anchors to this module's URL
 * via import.meta.url. NEVER process.cwd(): the CLI and the server behave
 * identically no matter where they are invoked from.
 */
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

/** .../flakeguard/ */
export const ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url));
/** .../flakeguard/data — the append-only store (created on demand). */
export const DATA_DIR = resolve(ROOT_DIR, "data");
/** .../flakeguard/fixtures/demo-ci — the bundled deterministic fixture. */
export const FIXTURE_DIR = resolve(ROOT_DIR, "fixtures", "demo-ci");

/**
 * Frozen wall-clock for `demo` golden verification — after the last fixture run
 * (2026-01-28) so quarantine expiry (e.g. 2026-01-03) and F003 stay stable on any
 * calendar date. Production CLI/gate still use real time.
 */
export const DEMO_AS_OF_ISO = "2026-02-01T12:00:00.000Z";

export function demoAsOfDate(): Date {
  return new Date(DEMO_AS_OF_ISO);
}

export function demoAsOfMs(): number {
  return Date.parse(DEMO_AS_OF_ISO);
}
