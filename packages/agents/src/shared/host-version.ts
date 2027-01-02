/** Compares the version of a Git host's instance with the one OpsCrew needs there. */

/** The numbers a version starts with (`15.0.4+gitea-1.22.0`, `1.26.2`); undefined for any other. */
function versionOf(text: string): number[] | undefined {
  return /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim())?.slice(1).map(Number);
}

/** True when `version` is not a version, or one before `minimum`. */
export function versionBefore(version: string, minimum: string): boolean {
  const [has, needs] = [versionOf(version), versionOf(minimum)];
  if (has === undefined || needs === undefined) return true;
  const at = needs.findIndex((part, i) => part !== has[i]);
  return at !== -1 && (has[at] ?? 0) < (needs[at] ?? 0);
}
