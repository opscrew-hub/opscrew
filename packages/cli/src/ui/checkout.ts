import { join } from "node:path";
import type { PhaseDeps, RefreshRecoveryResult } from "@opscrew/agents";
import { listText, writeFileAtomic } from "@opscrew/core";
import type { CliContext } from "../context";
import { printNextSteps } from "./output";

/**
 * Writes the recovery copy `copy` in the checkout, where no pull request takes it: this computer runs
 * the app, or the user releases it from here. `changed` are the other files that changed there, and
 * `why` what committing them is good for.
 */
export async function keepInCheckout(
  ctx: CliContext,
  deps: Pick<PhaseDeps, "paths" | "reporter" | "redactor">,
  copy: RefreshRecoveryResult | undefined,
  changed: readonly string[],
  why: string,
): Promise<void> {
  sayCopy(deps, copy);
  const files = copy?.changed === true ? copy.repositoryFiles : [];
  for (const file of files) {
    await writeFileAtomic(join(deps.paths.root, file.path), file.content, {
      mode: file.mode ?? 0o644,
    });
  }
  const all = [...changed, ...files.map((file) => file.path)];
  if (all.length > 0) printNextSteps(ctx, [`commit ${listText(all)}, ${why}.`]);
}

/** What the recovery copy's refresh says: a warning, and where its folder copy went. */
export function sayCopy(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  copy: RefreshRecoveryResult | undefined,
): void {
  if (copy?.warning !== undefined) deps.reporter.warn(deps.redactor.redact(copy.warning));
  if (copy?.changed === true && copy.folderCopy !== undefined) {
    deps.reporter.info(`Wrote the encrypted recovery copy to ${copy.folderCopy}.`);
  }
}
