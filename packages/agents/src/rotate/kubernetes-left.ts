/**
 * What a stopped rotation of a database's password leaves in the namespace (feature 125, D6): the Job
 * that changes it, and the Secret with the old and the new passwords. While they are there, the
 * database may take only the passwords in that Secret, and the computer that began the rotation may be
 * another one. So nothing prunes them, and what would give the app passwords stops before them.
 */
import { isJobActive, isOwnResource, type K8sClient } from "@opscrew/connector-kubernetes";
import { listText, OpsCrewError } from "@opscrew/core";
import { databasesIn, k8sPasswordsName, kubernetesTarget } from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import { decodedSecret } from "../provision/kubernetes-values";
import { rotateCommand } from "./values-pending";

/** A rotation the namespace still has something of. */
export interface LeftRotation {
  /** The databases whose passwords it changes. */
  names: string[];
  /** The values of its Secret, when that is there. */
  values?: Readonly<Record<string, string>>;
}

/** The rotation that left its Secret, or whose Job still runs, in the app's namespace. */
export async function leftRotation(
  client: K8sClient,
  plan: DeployPlan,
  environment: string,
): Promise<LeftRotation | undefined> {
  const { namespace } = kubernetesTarget(plan);
  const own = async (apiVersion: string, kind: string) => {
    const ref = { apiVersion, kind, name: k8sPasswordsName(plan) };
    const live = await client.getResource(namespace, ref);
    return live && isOwnResource(live, { app: plan.app.name, environment }) ? live : undefined;
  };
  const values = decodedSecret(await own("v1", "Secret"));
  if (values !== undefined) return { names: databasesIn(Object.keys(values)), values };
  const job = await own("batch/v1", "Job");
  if (job === undefined || !isJobActive(job)) return undefined;
  return { names: kubernetesDatabases(plan).map(({ name }) => name) };
}

/** Whose rotation `left` may be, and how it ends; for one this computer has no record of. */
export function leftRotationText(
  plan: DeployPlan,
  { names }: LeftRotation,
  flags: string,
): { said: string; hint: string } {
  const { namespace } = kubernetesTarget(plan);
  const command = rotateCommand(names, flags);
  return {
    said: `A rotation of ${listText(names)} may be unfinished in namespace "${namespace}", and this computer didn't begin it`,
    hint: `Run \`${command}\` on the computer that began it, which finishes it, or \`${command} --undo\` there. If that computer is gone, keep the Secret "${k8sPasswordsName(plan)}": it may be the only place with the passwords ${names.length === 1 ? "the database takes" : "the databases take"}. The new ones have TO_ in their names, the old ones FROM_.`,
  };
}

/**
 * Refuses while the namespace has a rotation that isn't this computer's. `after` follows "this computer
 * didn't begin it, ": what the command would do. `ours`: the values of this computer's own one.
 */
export async function assertNoLeftRotation(
  client: K8sClient,
  plan: DeployPlan,
  environment: string,
  flags: string,
  after: string,
  ours: readonly string[] = [],
): Promise<void> {
  const left = await leftRotation(client, plan, environment);
  if (left === undefined) return;
  const passwords = Object.entries(left.values ?? {}).filter(([key]) => /\.(FROM|TO)_/.test(key));
  if (ours.length > 0 && passwords.every(([, value]) => ours.includes(value))) return;
  const { said, hint } = leftRotationText(plan, left, flags);
  throw new OpsCrewError("PHASE_PRECONDITION", `${said}, ${after}`, { hint });
}
