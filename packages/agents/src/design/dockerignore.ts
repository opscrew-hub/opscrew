/**
 * Safe, deterministic `.dockerignore` drift analysis and minimal patching (#374).
 *
 * Compares an existing `.dockerignore` (or `<Dockerfile>.dockerignore`) against OpsCrew's
 * recommended exclusions without replacing custom rules, disturbing negation order, or silently
 * overriding explicit `!` negations.
 */
import { DOCKERIGNORE_RECOMMENDED_RULES } from "@opscrew/iac-templates";

export interface DockerignoreAnalysis {
  /** Recommended rules missing from the existing file and not in conflict with custom negations. */
  missing: string[];
  /** Recommended rules explicitly negated by the existing file (left untouched and explained). */
  conflicts: string[];
}

export interface DockerignorePatch extends DockerignoreAnalysis {
  changed: boolean;
  content: string;
}

/** Normalises a `.dockerignore` pattern for equivalence comparison (preserves leading `!`). */
function normalizeRule(raw: string): string {
  const trimmed = raw.trim();
  const negated = trimmed.startsWith("!");
  const body = (negated ? trimmed.slice(1) : trimmed)
    .trim()
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  return negated ? `!${body}` : body;
}

/**
 * Compares `existingContent` against `recommended` rules:
 * - Preserves custom rules and negation order.
 * - Flags any recommended exclusion that an existing `!rule` explicitly re-includes as a conflict
 *   so callers explain it instead of silently overriding it.
 * - Keeps `.env.example` exceptions paired with `.env` exclusions.
 */
export function analyzeDockerignore(
  existingContent: string,
  recommended: readonly string[] = DOCKERIGNORE_RECOMMENDED_RULES,
): DockerignoreAnalysis {
  const existingRules = new Set<string>();
  const existingNegatedTargets = new Set<string>();

  for (const rawLine of existingContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const norm = normalizeRule(trimmed);
    existingRules.add(norm);
    if (norm.startsWith("!")) {
      existingNegatedTargets.add(norm.slice(1));
    }
  }

  const missing: string[] = [];
  const conflicts: string[] = [];

  for (const rule of recommended) {
    const norm = normalizeRule(rule);
    if (existingRules.has(norm)) continue;

    if (norm.startsWith("!")) {
      // Only add an exception like `!.env.example` when not already covered; never treat as a
      // conflict with an existing exclusion.
      missing.push(rule);
      continue;
    }

    // If the user explicitly negated this exact path (e.g. `!.env`, `!dist`, `!opscrew`), do NOT
    // append a conflicting exclusion after it — report the conflict plainly instead.
    if (existingNegatedTargets.has(norm)) {
      conflicts.push(rule);
      continue;
    }

    missing.push(rule);
  }

  return { missing, conflicts };
}

/**
 * Produces a minimal, reviewable patch appending only non-conflicting missing recommended rules
 * while keeping the existing `.dockerignore` content byte-for-byte intact. Idempotent on reruns.
 */
export function patchDockerignore(
  existingContent: string,
  recommended: readonly string[] = DOCKERIGNORE_RECOMMENDED_RULES,
): DockerignorePatch {
  const { missing, conflicts } = analyzeDockerignore(existingContent, recommended);
  if (missing.length === 0) {
    return { changed: false, content: existingContent, missing: [], conflicts };
  }
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const prefix =
    existingContent.length === 0
      ? ""
      : existingContent.endsWith("\n")
        ? `${existingContent}${eol}`
        : `${existingContent}${eol}${eol}`;
  const block = ["# Added by OpsCrew (recommended exclusions):", ...missing, ""].join(eol);
  return {
    changed: true,
    content: `${prefix}${block}`,
    missing,
    conflicts,
  };
}
