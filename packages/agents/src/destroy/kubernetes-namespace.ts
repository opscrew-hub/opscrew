import {
  K8S_VOLUME_CLAIM,
  type K8sClient,
  OPSCREW_APP_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
  type PlanK8sResult,
} from "@opscrew/connector-kubernetes";
import { kubernetesTarget } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { otherPlans } from "../check/files";
import type { PhaseDeps } from "../context";
import { keptText, readKubernetesRecord, setAsideText } from "../provision/kubernetes-client";

/** The kinds that show an app of OpsCrew's in a namespace: every app has at least one of them. */
const APP_KINDS = [
  { apiVersion: "apps/v1", kind: "Deployment" },
  { apiVersion: "batch/v1", kind: "CronJob" },
  { apiVersion: "v1", kind: "Secret" },
] as const;

const named = (app: string, environment: string) => `${app} (${environment})`;

/**
 * The other apps and environments OpsCrew deploys to `plan`'s namespace: those of this repository
 * whose plan names it, deployed yet or not, and those of any repository that have resources there.
 * They all use the same login there. A plan whose record is of another cluster doesn't count.
 */
export async function namespaceUsers(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  client: K8sClient,
): Promise<string[]> {
  const { namespace } = kubernetesTarget(plan);
  const users = new Set<string>();
  for (const other of await otherPlans(deps.paths, plan)) {
    const { target, deployment } = other.plan;
    if (target.provider !== "kubernetes" || target.namespace !== namespace) continue;
    if (deployment.destroyedAt !== undefined) continue;
    const record = await readKubernetesRecord(other.paths).catch(() => undefined);
    if (record !== undefined && record.clusterCaSha256 !== client.clusterCaSha256) continue;
    users.add(named(other.plan.app.name, other.paths.environment));
  }
  for (const { apiVersion, kind } of APP_KINDS) {
    const found = await client.listResources(namespace, apiVersion, kind, {
      labelSelector: `${OPSCREW_MANAGED_BY_LABEL}=${OPSCREW_MANAGED_BY_VALUE}`,
    });
    for (const { metadata } of found) {
      const app = metadata.labels?.[OPSCREW_APP_LABEL];
      const environment = metadata.labels?.[OPSCREW_ENV_LABEL];
      if (app !== undefined && environment !== undefined) users.add(named(app, environment));
    }
  }
  users.delete(named(plan.app.name, deps.paths.environment));
  return [...users].sort();
}

/**
 * What a teardown keeps of the app's databases (feature 125, D11): each volume and its Secret, and
 * how they go. `kept` and `setAside`: `planK8s`' lists of them.
 */
export function databasesLeft(
  plan: DeployPlan,
  { kept, setAside }: Pick<PlanK8sResult, "kept" | "setAside">,
  flag: string,
): string[] {
  if (kept.length === 0) return [];
  const { namespace } = kubernetesTarget(plan);
  const several = kept.filter(({ kind }) => kind === K8S_VOLUME_CLAIM.kind).length > 1;
  return [
    `In the namespace "${namespace}": ${keptText(kept)} \`opscrew provision${flag}\` starts ${several ? "the databases" : "the database"} on ${several ? "them" : "it"} again. To delete the data for good, run \`opscrew destroy${flag} --delete-data\`.`,
    ...setAsideText(setAside),
  ];
}

/**
 * What `destroy` leaves in the namespace, and how the user removes it. OpsCrew's login there is
 * removed by name, never with the file that created it: that file has the namespace in it, so
 * deleting from it would delete every other app and environment in the namespace. While another one
 * uses the login, no command is given at all. `data`: the app's own database volumes stay there.
 */
export async function namespaceLeft(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  client: K8sClient,
  data: boolean,
): Promise<string[]> {
  const { namespace } = kubernetesTarget(plan);
  const users = await namespaceUsers(deps, plan, client);
  if (users.length > 0) {
    return [
      `The namespace "${namespace}" and OpsCrew's login in it (the ServiceAccount, Role and RoleBinding "opscrew-deployer"). Keep both: ${users.join(", ")} still ${users.length === 1 ? "uses" : "use"} them.`,
    ];
  }
  if (data) {
    return [
      `The namespace "${namespace}" and OpsCrew's login in it (the ServiceAccount, Role and RoleBinding "opscrew-deployer"). Keep both while you want the database's data: deleting the namespace deletes its volume too, and OpsCrew needs the login to delete the data for you.`,
    ];
  }
  return [
    `OpsCrew's login in the namespace "${namespace}" (the ServiceAccount, Role and RoleBinding "opscrew-deployer"). Nothing else OpsCrew knows of uses it. To remove it, run with your administrator login: \`kubectl -n ${namespace} delete rolebinding,role,serviceaccount opscrew-deployer\`.`,
    `The namespace "${namespace}" itself, with everything in it that OpsCrew didn't create. Deleting it (\`kubectl delete namespace ${namespace}\`) also deletes all of that, stored data included, so do it only when nothing in it is needed.`,
  ];
}
