/**
 * What the interview was told about the user's Kubernetes cluster (feature 111, ADR 0046):
 * `.opscrew/kubernetes.json`, on this computer only. It holds the kubeconfig context and the
 * namespace the user named, and how visitors reach the app there; never the cluster's address or
 * a credential. `design` writes the plan's target from it, and every command connects with its
 * context. Where the app was deployed is a record of its own (`.opscrew/kubernetes.<env>.json`).
 */
import { join } from "node:path";
import {
  ensureStateDir,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  stripBom,
  writeFileAtomic,
} from "@opscrew/core";
import {
  KubernetesClusterKindSchema,
  KubernetesNamespaceSchema,
  KubernetesSubdomainSchema,
} from "@opscrew/plan-schema";
import { z } from "zod";

const KubernetesConnectionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /**
   * The kubeconfig context OpsCrew connects with; absent while the cluster comes from the
   * `OPSCREW_K8S_*` variables, which always win.
   */
  context: z.string().min(1).optional(),
  namespace: KubernetesNamespaceSchema,
  clusterKind: KubernetesClusterKindSchema,
  /** The `IngressClass` the user named; without it the cluster's default one serves the app. */
  ingressClassName: KubernetesSubdomainSchema.optional(),
  /** The `kubernetes.io/tls` Secret in the namespace that holds the domain's certificate. */
  tlsSecretName: KubernetesSubdomainSchema.optional(),
  /** Visitors reach the app through a Cloudflare tunnel in the namespace, with no Ingress. */
  tunnel: z.literal("cloudflare").optional(),
});

/** `.opscrew/kubernetes.json` (see the module's comment). */
export type KubernetesConnection = z.infer<typeof KubernetesConnectionSchema>;

/** Path of `.opscrew/kubernetes.json` (another environment's in its own state folder). */
export function kubernetesConnectionFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "kubernetes.json");
}

/** Reads `.opscrew/kubernetes.json`; `undefined` when there is none, `ARTIFACT_INVALID` when damaged. */
export async function readKubernetesConnection(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<KubernetesConnection | undefined> {
  const text = await readTextIfExists(kubernetesConnectionFile(paths));
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(stripBom(text));
  } catch {
    json = undefined;
  }
  const parsed = KubernetesConnectionSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  throw new OpsCrewError(
    "ARTIFACT_INVALID",
    "OpsCrew's record of your Kubernetes cluster (.opscrew/kubernetes.json) is damaged, so OpsCrew stopped before it connected to the wrong one.",
    {
      hint: "Delete .opscrew/kubernetes.json and run `opscrew interview` again: it holds only your answers about the cluster.",
    },
  );
}

/** Writes `.opscrew/kubernetes.json` atomically (0600, inside the gitignored `.opscrew/`). */
export async function recordKubernetesConnection(
  paths: ProjectPaths,
  connection: KubernetesConnection,
): Promise<void> {
  const checked = KubernetesConnectionSchema.parse(connection);
  await ensureStateDir(paths);
  await writeFileAtomic(
    kubernetesConnectionFile(paths),
    `${JSON.stringify(checked, null, 2)}\n`,
    { mode: 0o600 },
  );
}
