/**
 * Which values of the app changed, by name, until a pull request says so. The values are in the
 * encrypted recovery copy, where nobody can see what changed, so the commit that carries the copy
 * names them in a line of its message ({@link newValuesLine}), and the pull request collects those
 * lines over its commits ({@link readNewValues}). Names only: never a value, nor anything made of
 * one.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { readValidJson } from "../shared/files";

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,199}$/;

const PendingSchema = z.strictObject({
  names: z.array(z.string().regex(NAME)),
  /** Set when OpsCrew had nothing to compare the values with, so it can't name all. */
  incomplete: z.literal(true).optional(),
});
type Pending = z.infer<typeof PendingSchema>;

/** The names waiting for a commit, in the environment's folder in OpsCrew's home. */
function pendingFile(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, "unpublished_values.json");
}

const readPending = (deps: Pick<PhaseDeps, "paths">): Promise<Pending | undefined> =>
  readValidJson(pendingFile(deps), PendingSchema);

type Values = Readonly<Record<"app" | "build", Readonly<Record<string, string>>>>;

/**
 * Notes the names whose value in `now` is new or another one than in `before`, for the commit that
 * will carry them; `before` is `undefined` when this computer had no record of the values.
 */
export async function noteNewValues(
  deps: Pick<PhaseDeps, "paths">,
  before: Values | undefined,
  now: Values,
): Promise<void> {
  const names = (["app", "build"] as const).flatMap((part) =>
    Object.entries(now[part])
      .filter(([name, value]) => before !== undefined && before[part][name] !== value)
      .map(([name]) => name),
  );
  if (names.length === 0 && before !== undefined) return;
  const earlier = await readPending(deps);
  const pending: Pending = {
    names: [...new Set([...(earlier?.names ?? []), ...names.filter((name) => NAME.test(name))])],
    ...(before === undefined || earlier?.incomplete === true ? { incomplete: true as const } : {}),
  };
  await writeFileAtomic(pendingFile(deps), `${JSON.stringify(pending)}\n`);
}

/** Forgets the noted names, once a commit has them. */
export async function forgetNewValues(deps: Pick<PhaseDeps, "paths">): Promise<void> {
  await rm(pendingFile(deps), { force: true });
}

const PREFIX = "OpsCrew-New-Values";

/** An environment of an app as a commit's line names it: `prod`, or `<key>/prod` of a further app. */
export function valuesPlace(paths: Pick<ProjectPaths, "app" | "environment">): string {
  return paths.app === undefined ? paths.environment : `${paths.app}/${paths.environment}`;
}

/**
 * The line of a commit that carries the recovery copy: `OpsCrew-New-Values: prod: A, B`, or `none`
 * when no value changed since the last one; `undefined` when OpsCrew can't tell.
 */
export async function newValuesLine(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
): Promise<string | undefined> {
  const pending = await readPending(deps);
  if (pending?.incomplete === true) return undefined;
  const names = pending?.names ?? [];
  // A name that looks like a secret stays out, so the line can't name them all.
  if (names.some((name) => deps.redactor.redact(name) !== name)) return undefined;
  return `${PREFIX}: ${valuesPlace(deps.paths)}: ${names.length === 0 ? "none" : names.join(", ")}`;
}

/** What the commits of a branch say of new values. */
export interface NewValues {
  /** The names by environment (`prod`, `<key>/staging`), each once. */
  named: Map<string, string[]>;
  /** Whether a commit changes a recovery copy and doesn't say which values it brings. */
  unnamed: boolean;
}

/** A commit's message, and the environments (as its lines name them) whose recovery copy it changes. */
export interface CopyCommit {
  message: string;
  copies: readonly string[];
}

const LINE = new RegExp(`^${PREFIX}: ([a-z0-9][a-z0-9_/-]{0,120}): (.*)$`, "gm");

/**
 * Collects the lines of `commits`, the oldest first. A line counts only for a recovery copy its
 * commit changes: without one, no new value is in the pull request.
 */
export function readNewValues(commits: readonly CopyCommit[]): NewValues {
  const named = new Map<string, string[]>();
  let unnamed = false;
  for (const { message, copies } of commits) {
    const lines = [...message.replaceAll("\r", "").matchAll(LINE)] as unknown as [
      string,
      string,
      string,
    ][];
    if (copies.some((copy) => !lines.some(([, place]) => place === copy))) unnamed = true;
    for (const [, place, list] of lines) {
      if (!copies.includes(place)) continue;
      const names = list.split(",").map((name) => name.trim());
      const known = names.filter((name) => name !== "none" && NAME.test(name));
      if (known.length > 0) {
        named.set(place, [...new Set([...(named.get(place) ?? []), ...known])]);
      }
    }
  }
  return { named, unnamed };
}
