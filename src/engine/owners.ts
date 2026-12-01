/**
 * FlakeGuard — CODEOWNERS parsing and testKey→owner mapping.
 *
 * Supported format (a pragmatic subset of GitHub's CODEOWNERS):
 *   # full-line comments are ignored
 *   <pattern> <@owner1> [<@owner2> …]      # one rule per line, whitespace-split
 *
 * Patterns are simple glob prefixes:
 *   - "tests/api/"            → directory prefix (file starts with it)
 *   - "tests/checkout.spec.ts"→ exact file match, or a directory prefix
 *   - "*.spec.ts"             → glob (* and ? translated, * never crosses "/")
 *   - "auth"                  → matches any path segment named "auth" (basename rule)
 *
 * LAST MATCH WINS — exactly like GitHub — so a repo can override a broad
 * pattern for one file. The first owner of the winning pattern is the owner.
 */
export interface CodeownersRule {
  pattern: string;
  owners: string[];
  /** compiled matcher for glob patterns */
  regex?: RegExp;
  /** directory/file prefix (pattern ending with "/" or a plain path) */
  prefix?: string;
  /** basename rule for slash-free patterns */
  segment?: string;
}

export function parseCodeowners(text: string | null | undefined): CodeownersRule[] {
  if (!text || !text.trim()) return [];
  const rules: CodeownersRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const tokens = line.split(/\s+/).filter(Boolean);
    if (tokens.length < 2) continue; // pattern with no owner is meaningless
    const [pattern, ...owners] = tokens;
    const rule: CodeownersRule = { pattern, owners };
    if (pattern.includes("*") || pattern.includes("?")) {
      rule.regex = globToRegex(pattern);
    } else if (pattern.endsWith("/")) {
      rule.prefix = pattern;
    } else if (pattern.includes("/")) {
      rule.prefix = pattern;
    } else {
      rule.segment = pattern;
    }
    rules.push(rule);
  }
  return rules;
}

/** Translate a glob with `*` / `?` into an anchored regex (`*` stays in-segment). */
function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*") {
      // "**" crosses directories, "*" does not
      if (glob[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

function ruleMatches(rule: CodeownersRule, file: string): boolean {
  if (rule.regex) return rule.regex.test(file);
  if (rule.prefix) return file === rule.prefix.replace(/\/$/, "") || file.startsWith(rule.prefix);
  if (rule.segment) return file.split("/").includes(rule.segment);
  return false;
}

/** The owner of a test file, or null when nothing matches. Last match wins. */
export function ownerForFile(rules: CodeownersRule[], file: string): string | null {
  let owner: string | null = null;
  for (const rule of rules) {
    if (ruleMatches(rule, file) && rule.owners.length > 0) owner = rule.owners[0];
  }
  return owner;
}

/**
 * Split a testKey ("<file> › <name>") into its file and name parts.
 * The file is everything before the FIRST " › " separator — test names may
 * themselves contain " › " (nested describe blocks).
 */
export function splitTestKey(testKey: string): { file: string; name: string } {
  const idx = testKey.indexOf(" › ");
  if (idx < 0) return { file: "", name: testKey };
  return { file: testKey.slice(0, idx), name: testKey.slice(idx + 3) };
}
