/**
 * The vendored root of a managed cloud (AWS, Azure, Google Cloud) holds the files OpsCrew renders
 * for the target. A file it rendered before and no longer renders (a binding whose domain went, a
 * cache the plan dropped) must go too, or the next plan would still hold what it describes.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { listText } from "@opscrew/core";

/**
 * The files OpsCrew renders into an AWS root, by name: the HCL, and an ec2-compose host's
 * first-boot file.
 */
export const AWS_RENDERED_FILES = [
  "acm.tf",
  "cache.tf",
  "cloud-init.yaml",
  "cloudfront.tf",
  "compute.tf",
  "cron.py",
  "data-task.sh",
  "data-task.tf",
  "database.tf",
  "iam-oidc.tf",
  "observability.tf",
  "outputs.tf",
  "processes.tf",
  "providers.tf",
  "secrets.tf",
  "ses.tf",
  "storage.tf",
  "variables.tf",
  "vpc.tf",
] as const;

/** The `.tf` files OpsCrew renders into an Azure root, by name. */
export const AZURE_RENDERED_FILES = [
  "cache.tf",
  "compute.tf",
  "custom-domain.tf",
  "data-task.sh",
  "data-task.tf",
  "database.tf",
  "edge.tf",
  "files-task.mjs",
  "files-task.tf",
  "iam.tf",
  "main.tf",
  "network.tf",
  "outputs.tf",
  "processes.tf",
  "release.tf",
  "secrets.tf",
  "storage.tf",
  "variables.tf",
  "versions.tf",
] as const;

/** The `.tf` files OpsCrew renders into a Google Cloud root, by name. */
export const GCP_RENDERED_FILES = [
  "cache.tf",
  "compute.tf",
  "data-task.sh",
  "data-task.tf",
  "database.tf",
  "earlier.tf",
  "edge.tf",
  "iam.tf",
  "network.tf",
  "outputs.tf",
  "processes.tf",
  "release.tf",
  "secrets.tf",
  "storage.tf",
  "variables.tf",
  "versions.tf",
] as const;

/**
 * Removes from `dir` each file of `owned` (the names OpsCrew renders there) that this run did not
 * render (`rendered`, by name). Any other file, the user's own included, stays. Answers the names
 * removed, sorted.
 */
export async function removeUnrendered(
  dir: string,
  owned: readonly string[],
  rendered: readonly string[],
): Promise<string[]> {
  const kept = new Set(rendered.map((name) => path.basename(name)));
  const removed: string[] = [];
  for (const name of [...owned].sort()) {
    if (kept.has(name)) continue;
    const file = path.join(dir, name);
    const existed = await rm(file).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (existed) removed.push(name);
  }
  return removed;
}

/** What a run says about the files {@link removeUnrendered} removed from `dir`. */
export function removedText(dir: string, removed: readonly string[]): string {
  const one = removed.length === 1;
  return `Removed ${listText(removed)} from ${dir}: this plan no longer renders ${one ? "it" : "them"}, so the plan removes what ${one ? "it" : "they"} described.`;
}
