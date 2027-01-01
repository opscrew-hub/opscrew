/**
 * Design summary lines for an environment that deploys from a SOPS-encrypted dotenv file
 * (`environment.encryptedEnvFile`, feature 116, FR-11611).
 */
import { type DeployPlan, secretsOnServer } from "@opscrew/plan-schema";

/**
 * Plain-English summary lines and warnings shown by `opscrew design` when
 * `plan.environment.encryptedEnvFile` is set (FR-11611):
 * - names the encrypted file and says it is decrypted on the environment's own runner;
 * - says plainly what the Git host still holds: the values OpsCrew makes itself, such as a
 *   database's password;
 * - warns if the repository is known to be public (provision refuses it until it is private).
 */
export function encryptedEnvSummary(
  plan: Pick<DeployPlan, "environment">,
  options: { isPublic?: boolean } = {},
): { lines: string[]; warnings: string[] } {
  const file = plan.environment?.encryptedEnvFile;
  if (file === undefined) return { lines: [], warnings: [] };
  const where =
    plan.environment?.runner === "host" && plan.environment.runnerHost !== undefined
      ? `the runner machine ${plan.environment.runnerHost.name}`
      : "the server's runner";
  const lines = [
    `Encrypted values file: ${file} (decrypted on ${where} with its own age key; neither the key nor its decrypted values go to the Git host).${secretsOnServer(plan) ? "" : " The Git host still holds the values OpsCrew makes itself, such as a database's password."}`,
  ];
  const warnings =
    options.isPublic === true
      ? [
          `This repository is public, and deploying from ${file} requires a private repository: whoever can run a job on the runner can read its key. Make the repository private before running \`opscrew provision\`.`,
        ]
      : [];
  return { lines, warnings };
}
