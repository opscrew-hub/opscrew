/** A cluster's rotation between its plan and its end, kept on this computer alone. */
import { join } from "node:path";
import { type ProjectPaths, readTextIfExists, writeFileAtomic } from "@opscrew/core";
import { z } from "zod";

/**
 * Local mode-0600 staging file (never committed to Git, never logged) holding staged generated
 * secret values between `--plan-only` and `--approve <hash>` so non-constant random bytes produce
 * the exact same `k8sPlanHash` across both runs (B2-R2). Deleted immediately after `applyK8s`.
 */
export function k8sPendingRotateFile(
  paths: Pick<ProjectPaths, "projectHomeDir" | "environment">,
): string {
  return join(paths.projectHomeDir, `k8s-rotate-pending.${paths.environment}.json`);
}

const PendingK8sRotationSchema = z.strictObject({
  app: z.string().min(1),
  environment: z.string().min(1),
  planHash: z.string().regex(/^[0-9a-f]{64}$/),
  generatedEnv: z.record(z.string(), z.string()),
  createdAt: z.string().min(1),
});
export type PendingK8sRotation = z.infer<typeof PendingK8sRotationSchema>;

export async function readPendingK8sRotation(
  paths: Pick<ProjectPaths, "projectHomeDir" | "environment">,
): Promise<PendingK8sRotation | undefined> {
  const text = await readTextIfExists(k8sPendingRotateFile(paths));
  if (text === undefined) return undefined;
  try {
    const parsed = PendingK8sRotationSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export async function writePendingK8sRotation(
  paths: Pick<ProjectPaths, "projectHomeDir" | "environment">,
  pending: PendingK8sRotation,
): Promise<void> {
  await writeFileAtomic(
    k8sPendingRotateFile(paths),
    `${JSON.stringify(PendingK8sRotationSchema.parse(pending))}\n`,
    { mode: 0o600 },
  );
}
