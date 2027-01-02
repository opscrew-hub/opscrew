/**
 * What the last `opscrew provision` on a branch knew for its pull request's text (whether the
 * deploy secrets are stored, what the app still needs, what was checked), kept in the environment's
 * folder in OpsCrew's home. Another command that pushes to the same pull request writes the text
 * again, and these parts come from no file of the repository.
 */
import { join } from "node:path";
import { type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import type { ReviewChecks } from "../provision/checklist";
import { readValidJson } from "../shared/files";

const NotesSchema = z.object({
  secretsStored: z.boolean(),
  /** What the run checked for the review lists; each finding's rule and file, never its value. */
  checks: z
    .object({
      secrets: z.array(z.object({ ruleId: z.string(), file: z.string() })).optional(),
      workflow: z
        .object({
          unpinned: z.array(z.object({ file: z.string(), uses: z.string() })),
          owners: z.array(z.string()),
        })
        .optional(),
    })
    .optional(),
  /** Dependabot's configuration: added in this pull request, or the user's and what it lacks. */
  dependabot: z
    .discriminatedUnion("action", [
      z.object({ action: z.literal("write"), file: z.object({ path: z.string() }) }),
      z.object({
        action: z.literal("keep"),
        path: z.string(),
        missing: z.array(z.string()).optional(),
      }),
    ])
    .optional(),
  /** The paragraph on adding or removing OpsCrew's agent, when a run on the branch did. */
  agentNote: z.string().optional(),
  /** What the app still needs in its own code. */
  appNote: z.string().optional(),
  /** The first setup's title, where it isn't the usual one. */
  setupTitle: z.string().optional(),
});
export type ProvisionNotes = Omit<z.infer<typeof NotesSchema>, "checks"> & {
  checks?: ReviewChecks | undefined;
};

const FileSchema = NotesSchema.extend({
  /** The commit that run made, or was at. */
  commit: z.string().regex(/^[0-9a-f]{40,64}$/),
});

const notesFile = (paths: Pick<ProjectPaths, "projectHomeDir">) =>
  join(paths.projectHomeDir, "pull_request_notes.json");

/** The notes of `paths`'s environment when `onBranch` has the commit they were written at. */
export async function readProvisionNotes(
  paths: Pick<ProjectPaths, "projectHomeDir">,
  onBranch: (commit: string) => boolean | Promise<boolean>,
): Promise<ProvisionNotes | undefined> {
  const found = await readValidJson(notesFile(paths), FileSchema);
  if (found === undefined || !(await onBranch(found.commit))) return undefined;
  const { commit: _at, ...notes } = found;
  return notes;
}

/** Keeps `notes` for the other commands on the branch whose head is `commit`. */
export async function keepProvisionNotes(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  commit: string,
  notes: ProvisionNotes,
): Promise<void> {
  // Parsed, so that only the fields above are kept of what a command has.
  const kept = FileSchema.parse({ ...notes, commit });
  await writeFileAtomic(notesFile(deps.paths), `${deps.redactor.redact(JSON.stringify(kept))}\n`);
}
