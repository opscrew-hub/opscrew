/**
 * Design summary lines for an environment that deploys from encrypted files of the repository: the
 * values (`environment.encryptedEnvFile`, features 116 and 127, FR-11611, FR-12701, FR-12705) and
 * the files the app reads (`environment.encryptedFiles`, FR-12707, FR-12708).
 */
import { ENCRYPTION_TOOLS, type EncryptedFile, listText } from "@opscrew/core";
import { type DeployPlan, secretsOnServer } from "@opscrew/plan-schema";
import type { AppFile } from "../shared/encrypted-files";

/**
 * Plain-English summary lines and warnings shown by `opscrew design` when
 * the environment's deploys decrypt files of the repository:
 * - names the encrypted file and says it is decrypted on the environment's own runner;
 * - says plainly what the Git host still holds: the values OpsCrew makes itself, such as a
 *   database's password;
 * - says whose key opens it there: one the runner makes, or a copy the user gives;
 * - says so when the file's variables can't be read because it is encrypted as a whole;
 * - names the files the app reads and their paths, and says that they are plain on its servers;
 * - warns if the repository is known to be public (provision refuses it until it is private).
 */
export function encryptedEnvSummary(
  plan: Pick<DeployPlan, "environment">,
  options: {
    isPublic?: boolean;
    /** What the file is encrypted with; undefined when it isn't there or isn't encrypted. */
    encrypted?: EncryptedFile | undefined;
    /** The files the app reads, and what each is encrypted with. */
    appFiles?: readonly AppFile[];
  } = {},
): { lines: string[]; warnings: string[] } {
  const file = plan.environment?.encryptedEnvFile;
  const appFiles = options.appFiles ?? [];
  if (file === undefined && appFiles.length === 0) return { lines: [], warnings: [] };
  const where =
    plan.environment?.runner === "host" && plan.environment.runnerHost !== undefined
      ? `the runner machine ${plan.environment.runnerHost.name}`
      : "the server's runner";
  const { encrypted } = options;
  const keyOf = (found: EncryptedFile | undefined) => {
    const tool = found === undefined ? undefined : ENCRYPTION_TOOLS[found.tool];
    return tool?.key === "shared"
      ? `a copy of its ${tool.keyName}, which you give when you run \`opscrew provision\``
      : `its own ${(tool ?? ENCRYPTION_TOOLS.SOPS).keyName}`;
  };
  const lines: string[] = [];
  const warnings: string[] = [];
  if (file !== undefined) {
    const tool = encrypted === undefined ? undefined : ENCRYPTION_TOOLS[encrypted.tool];
    lines.push(
      `Encrypted values file: ${file} (decrypted on ${where} with ${keyOf(encrypted)}; neither the key nor its decrypted values go to the Git host).${secretsOnServer(plan) ? "" : " The Git host still holds the values OpsCrew makes itself, such as a database's password."}`,
    );
    if (tool?.whole !== undefined) {
      lines.push(
        `${file} is encrypted as a whole, so OpsCrew can't tell which variables it has without its key.`,
      );
    }
  }
  if (appFiles.length > 0) {
    lines.push(
      `Encrypted files for the app: ${listText(appFiles.map((one) => `${one.file} at ${one.mountPath}`))} (decrypted on ${where} with ${keyOf(appFiles.find(({ found }) => found !== undefined)?.found)}). The app's containers can only read them. On its servers they are plain files, in a folder that only the deploy login can enter.`,
    );
  }
  if (options.isPublic === true) {
    warnings.push(
      `This repository is public, and deploying from ${listText([...(file === undefined ? [] : [file]), ...appFiles.map((one) => one.file)])} requires a private repository: whoever can run a job on the runner can read the key. Make the repository private before running \`opscrew provision\`.`,
    );
  }
  return { lines, warnings };
}
