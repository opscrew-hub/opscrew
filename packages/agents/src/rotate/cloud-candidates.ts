/**
 * The new values `opscrew rotate` makes for an app on AWS, Azure or Google Cloud (issue #540),
 * kept in OpsCrew's home (0600) from the first run that shows their plan's hash: a script approves
 * that hash with `--approve` in a second run, which must have the same values. Gone once written.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "@opscrew/core";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { newGeneratedValue } from "../shared/app-env";
import { readValidJson } from "../shared/files";

const CandidatesSchema = z.record(z.string(), z.string().min(1));

const fileOf = (deps: Pick<PhaseDeps, "paths">) =>
  join(deps.paths.projectHomeDir, "cloud_rotation.json");

const read = async (deps: Pick<PhaseDeps, "paths">) =>
  (await readValidJson(fileOf(deps), CandidatesSchema)) ?? {};

/** The new value of `name`: a variable OpsCrew generates, or the database's password. */
export async function newCloudValue(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  name: string,
): Promise<string> {
  const kept = await read(deps);
  const value = kept[name] ?? newGeneratedValue(name);
  deps.redactor.addLiteral(value, name);
  if (kept[name] === undefined) {
    await writeFileAtomic(fileOf(deps), `${JSON.stringify({ ...kept, [name]: value })}\n`);
  }
  return value;
}

/** Forgets the values of `names`, once the cloud has them. */
export async function forgetCloudCandidates(
  deps: Pick<PhaseDeps, "paths">,
  names: readonly string[],
): Promise<void> {
  const kept = await read(deps);
  const left = Object.entries(kept).filter(([name]) => !names.includes(name));
  if (left.length === Object.keys(kept).length) return;
  if (left.length === 0) await rm(fileOf(deps), { force: true });
  else await writeFileAtomic(fileOf(deps), `${JSON.stringify(Object.fromEntries(left))}\n`);
}
