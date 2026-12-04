/**
 * Pure helpers keeping `ACTIONS` in `src/pins.ts` in sync with the dormant
 * `.github/workflows/opscrew-template-pins.yml` workflow (feature 061, T6104).
 *
 * Uses only erasable TypeScript syntax and no workspace imports so plain `node` can run
 * `node packages/iac-templates/scripts/update-pins.mjs --from-workflow` without a loader.
 */

/** One action pin parsed from a workflow `uses:` line or `ACTIONS` entry. */
export interface WorkflowActionPin {
  action: string;
  repo: string;
  sha: string;
  tag: string;
}

const ACTION_PIN = /^(([\w.-]+\/[\w.-]+)(?:\/[\w.-]+)*)@([0-9a-f]{40})\s+#\s+(\S+)$/;
const WORKFLOW_USES = /^\s*(?:-\s*)?uses:\s*(.+?)\s*$/;

/** Parses `<owner>/<name>[/<path>]@<40-hex> # <tag>`, normalizing whitespace around `#`. */
export function parseWorkflowActionPin(value: string): WorkflowActionPin {
  const match = ACTION_PIN.exec(value.trim());
  if (!match) {
    throw new Error(`Not an action pin of the form owner/name@<40-hex> # <tag>: ${value}`);
  }
  const [, action, repo, sha, tag] = match as unknown as string[];
  return { action, repo, sha, tag } as WorkflowActionPin;
}

/** Formats `<action>@<sha> # <tag>`. */
export function formatWorkflowActionPin(pin: WorkflowActionPin): string {
  return `${pin.action}@${pin.sha} # ${pin.tag}`;
}

/** Extracts every `uses:` action pin from the dormant pins workflow, refusing duplicates. */
export function parseWorkflowActionPins(workflowYaml: string): WorkflowActionPin[] {
  const pins: WorkflowActionPin[] = [];
  const seen = new Set<string>();
  for (const rawLine of workflowYaml.replaceAll("\r\n", "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = WORKFLOW_USES.exec(rawLine);
    if (!match) continue;
    const pin = parseWorkflowActionPin(match[1] as string);
    if (seen.has(pin.action)) {
      throw new Error(`Duplicate action ${pin.action} in opscrew-template-pins.yml.`);
    }
    seen.add(pin.action);
    pins.push(pin);
  }
  return pins;
}

/** Slices the `export const ACTIONS = { ... }` block out of `pins.ts`. */
function actionsTableRange(source: string): { start: number; end: number } {
  const start = source.indexOf("export const ACTIONS ");
  if (start < 0) throw new Error("pins.ts has no ACTIONS table.");
  const end = source.indexOf("\nexport ", start + 1);
  return { start, end: end < 0 ? source.length : end };
}

/** Reads every `key: "<pin>"` entry from the `ACTIONS` table of `pins.ts`. */
export function parseSourceActionPins(pinsSource: string): Record<string, string> {
  const { start, end } = actionsTableRange(pinsSource);
  const table = pinsSource.slice(start, end);
  const entries: Record<string, string> = {};
  const entryPattern = /\b([A-Za-z_][A-Za-z0-9_]*):\s*\n?\s*"([^"]+)"/g;
  for (const match of table.matchAll(entryPattern)) {
    const key = match[1] as string;
    const value = match[2] as string;
    entries[key] = value;
  }
  if (Object.keys(entries).length === 0) {
    throw new Error("pins.ts ACTIONS table lists no action pins.");
  }
  return entries;
}

/**
 * Compares the pins in `.github/workflows/opscrew-template-pins.yml` with `ACTIONS`.
 * Returns an empty list when every action matches (commit and tag), or plain messages naming
 * each differing, missing or extra action.
 */
export function diffWorkflowActionPins(
  workflowYaml: string,
  actions: Readonly<Record<string, string>>,
): string[] {
  const workflowPins = parseWorkflowActionPins(workflowYaml);
  const byAction = new Map(workflowPins.map((pin) => [pin.action, pin]));
  const diffs: string[] = [];
  const seenInActions = new Set<string>();

  for (const [key, rawValue] of Object.entries(actions)) {
    const current = parseWorkflowActionPin(rawValue);
    seenInActions.add(current.action);
    const wfPin = byAction.get(current.action);
    if (wfPin === undefined) {
      diffs.push(
        `${current.action} (ACTIONS.${key}) is in pins.ts but missing from .github/workflows/opscrew-template-pins.yml.`,
      );
      continue;
    }
    const currentFormatted = formatWorkflowActionPin(current);
    const wfFormatted = formatWorkflowActionPin(wfPin);
    if (currentFormatted !== wfFormatted) {
      diffs.push(
        `${current.action} (ACTIONS.${key}) differs: pins.ts has "${currentFormatted}", .github/workflows/opscrew-template-pins.yml has "${wfFormatted}". Run \`node packages/iac-templates/scripts/update-pins.mjs --from-workflow\` to update pins.ts.`,
      );
    }
  }

  for (const wfPin of workflowPins) {
    if (!seenInActions.has(wfPin.action)) {
      diffs.push(
        `${wfPin.action} is in .github/workflows/opscrew-template-pins.yml but missing from ACTIONS in pins.ts.`,
      );
    }
  }

  return diffs;
}

/**
 * Rewrites only the changed `ACTIONS` entries in `pinsSource` from `workflowYaml` (updating both
 * commit SHA and `# tag`), leaving every other line of `pins.ts` untouched.
 */
export function applyWorkflowActionPins(
  pinsSource: string,
  workflowYaml: string,
): { source: string; changes: string[] } {
  const workflowPins = parseWorkflowActionPins(workflowYaml);
  const byAction = new Map(workflowPins.map((pin) => [pin.action, pin]));
  const actions = parseSourceActionPins(pinsSource);
  const { start, end } = actionsTableRange(pinsSource);
  let table = pinsSource.slice(start, end);
  const changes: string[] = [];
  const seenInActions = new Set<string>();

  for (const [key, rawValue] of Object.entries(actions)) {
    const current = parseWorkflowActionPin(rawValue);
    seenInActions.add(current.action);
    const wfPin = byAction.get(current.action);
    if (wfPin === undefined) {
      throw new Error(
        `${current.action} (ACTIONS.${key}) is missing from .github/workflows/opscrew-template-pins.yml.`,
      );
    }
    const nextValue = formatWorkflowActionPin(wfPin);
    if (nextValue === rawValue) continue;
    const literal = JSON.stringify(rawValue);
    const at = table.indexOf(literal);
    if (at < 0 || table.indexOf(literal, at + 1) >= 0) {
      throw new Error(`Expected ${literal} exactly once in ACTIONS in pins.ts.`);
    }
    table = `${table.slice(0, at)}${JSON.stringify(nextValue)}${table.slice(at + literal.length)}`;
    changes.push(`ACTIONS.${key}: ${rawValue} → ${nextValue}`);
  }

  for (const wfPin of workflowPins) {
    if (!seenInActions.has(wfPin.action)) {
      throw new Error(
        `${wfPin.action} is in .github/workflows/opscrew-template-pins.yml but has no entry in ACTIONS in pins.ts.`,
      );
    }
  }

  const nextSource = `${pinsSource.slice(0, start)}${table}${pinsSource.slice(end)}`;
  return { source: nextSource, changes };
}
