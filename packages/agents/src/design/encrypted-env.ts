/**
 * Design summary lines for an environment that deploys from an encrypted dotenv file
 * (`environment.encryptedEnvFile`, features 116 and 127, FR-11611, FR-12701, FR-12705).
 */
import { ENCRYPTION_TOOLS, type EncryptedFile } from "@opscrew/core";
import { type DeployPlan, secretsOnServer } from "@opscrew/plan-schema";

/**
 * Plain-English summary lines and warnings shown by `opscrew design` when
 * `plan.environment.encryptedEnvFile` is set:
 * - names the encrypted file and says it is decrypted on the environment's own runner;
 * - says plainly what the Git host still holds: the values OpsCrew makes itself, such as a
 *   database's password;
 * - for a tool whose files OpsCrew's deploys don't decrypt yet, warns that `opscrew provision`
 *   stops, and says whose key the tool's files need;
 * - says so when the file's variables can't be read because it is encrypted as a whole;
 * - warns if the repository is known to be public (provision refuses it until it is private).
 */
export function encryptedEnvSummary(
  plan: Pick<DeployPlan, "environment">,
  options: {
    isPublic?: boolean;
    /** What the file is encrypted with; undefined when it isn't there or isn't encrypted. */
    encrypted?: EncryptedFile | undefined;
  } = {},
): { lines: string[]; warnings: string[] } {
  const file = plan.environment?.encryptedEnvFile;
  if (file === undefined) return { lines: [], warnings: [] };
  const where =
    plan.environment?.runner === "host" && plan.environment.runnerHost !== undefined
      ? `the runner machine ${plan.environment.runnerHost.name}`
      : "the server's runner";
  const { encrypted } = options;
  const tool = encrypted === undefined ? undefined : ENCRYPTION_TOOLS[encrypted.tool];
  const lines: string[] = [];
  const warnings: string[] = [];
  if (encrypted !== undefined && tool !== undefined && !tool.deploys) {
    lines.push(
      `Encrypted values file: ${file}, encrypted with ${encrypted.tool}. ${
        tool.key === "shared"
          ? `Everyone who reads it has the same ${tool.keyName}, so a runner would need a copy of that key.`
          : `Everyone who reads it has a ${tool.keyName} of their own, so a runner would make one that never leaves it.`
      }`,
    );
    warnings.push(
      `OpsCrew's deploys don't decrypt files encrypted with ${encrypted.tool} yet, so \`opscrew provision\` stops at ${file} before it changes anything. ${ENCRYPTION_TOOLS.SOPS.encrypt(file)}, or clear the setting with \`opscrew env set --no-encrypted-env-file\`.`,
    );
  } else {
    lines.push(
      `Encrypted values file: ${file} (decrypted on ${where} with its own age key; neither the key nor its decrypted values go to the Git host).${secretsOnServer(plan) ? "" : " The Git host still holds the values OpsCrew makes itself, such as a database's password."}`,
    );
  }
  if (tool?.whole !== undefined) {
    lines.push(
      `${file} is encrypted as a whole, so OpsCrew can't tell which variables it has without its key.`,
    );
  }
  if (options.isPublic === true) {
    warnings.push(
      `This repository is public, and deploying from ${file} requires a private repository: whoever can run a job on the runner can read its key. Make the repository private before running \`opscrew provision\`.`,
    );
  }
  return { lines, warnings };
}
