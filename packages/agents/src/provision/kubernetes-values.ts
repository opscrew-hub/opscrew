/**
 * The generated values an app has in its namespace's Secrets, compared with this computer's before
 * any change (#580, feature 125): a second computer would otherwise replace them, and a database
 * keeps the passwords its volume was made with, so new ones lock the app out.
 */
import {
  type K8sClient,
  type K8sResource,
  type SeenSecrets,
  secretVersion,
} from "@opscrew/connector-kubernetes";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  appVariables,
  isBuildValue,
  k8sAppSecretName,
  k8sDatabaseName,
  k8sReleaseSecretName,
  kubernetesTarget,
  releaseVariables,
  secretVariables,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases, type PlanService } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { readPendingK8sRotation } from "../rotate/kubernetes-pending";
import { restoreCommand } from "../secrets/store";
import { type GeneratedValue, keptGeneratedValues, requireSameValues } from "./known-values";
import { readKubernetesRecord } from "./kubernetes-client";

type Values = Readonly<Record<string, string>>;

/** The values of a Secret, decoded in memory only. */
export const decodedSecret = (secret: K8sResource | undefined): Values | undefined =>
  secret === undefined
    ? undefined
    : Object.fromEntries(
        Object.entries((secret.data ?? {}) as Record<string, string>).map(([name, value]) => [
          name,
          Buffer.from(value, "base64").toString("utf8"),
        ]),
      );

/** The variables of the app's and the release's Secret that hold `secret` of `service`. */
function loginNames(
  plan: DeployPlan,
  service: PlanService,
  secret: string,
): { app: string[]; release: string[] } {
  const mark = (of: string, name: string) => `opscrew-${of}-${name}-mark`;
  const names = (variables: Record<string, string>) =>
    Object.entries(variables)
      .filter(([, text]) => text.includes(mark(service.name, secret)))
      .map(([name]) => name);
  return {
    app: names(
      appVariables({
        plan,
        service,
        secretRef: (name) => mark(service.name, name),
        ...(service.variable === undefined ? {} : { variable: service.variable }),
      }),
    ),
    release: names(releaseVariables(plan, (of, name) => mark(of.name, name))),
  };
}

/** The app's variables whose live value is the one a rotation here set out to write and never recorded. */
async function cutRotation(
  deps: PhaseDeps,
  plan: DeployPlan,
  app: Values | undefined,
  kept: (variable: string) => string | undefined,
): Promise<string[]> {
  const pending = await readPendingK8sRotation(deps.paths);
  if (pending === undefined || pending.app !== plan.app.name) return [];
  return Object.entries(pending.generatedEnv)
    .filter(([name, value]) => app?.[name] === value && kept(name) !== value)
    .map(([name]) => name);
}

/**
 * Stops before any change when a generated value in the namespace's Secrets (the app's own or a
 * database's) is missing on this computer or is another one: `again` would replace it. A database's
 * own Secret says what its passwords are; the app's and the release's logins say it only for a
 * volume whose Secret is gone, and are written again otherwise. In a terminal the user can confirm that for the app's own, by the app's name, and never for a
 * database's.
 * Returns the version of each Secret it compared, for the write to find out whether it changed since.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming the values, never showing
 * one.
 */
export async function requireClusterValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: K8sClient,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    /** The command that makes the recovery copy, when that isn't `again`. */
    copies?: string;
    /** The app's own variables the command makes anew itself. */
    sets?: readonly string[];
  },
): Promise<SeenSecrets> {
  const { namespace } = kubernetesTarget(plan);
  const seen: Record<string, string | undefined> = {};
  const get = async (kind: string, name: string) => {
    const live = await client.getResource(namespace, { apiVersion: "v1", kind, name });
    if (kind === "Secret") seen[name] = secretVersion(live);
    return live;
  };
  const app = decodedSecret(await get("Secret", k8sAppSecretName(plan)));
  const releaseName = k8sReleaseSecretName(plan);
  const release =
    releaseName === undefined ? undefined : decodedSecret(await get("Secret", releaseName));
  const keptOf = await keptGeneratedValues(deps, plan);
  const sets = new Set(input.sets ?? []);
  const cut = await cutRotation(deps, plan, app, (variable) => keptOf({ variable }));
  if (cut.some((name) => !sets.has(name))) {
    const { root, environment, app: key } = deps.paths;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A rotation of ${listText(cut)} was cut: the cluster has the new ${cut.length === 1 ? "value" : "values"}, and this computer hasn't recorded ${cut.length === 1 ? "it" : "them"} yet, so \`${input.again}\` would put the old ${cut.length === 1 ? "one" : "ones"} back. Nothing was changed.`,
      {
        hint: `Run \`opscrew rotate app${await commandFlags(root, environment, key)}\` again, which finishes it, then \`${input.again}\`.`,
      },
    );
  }
  const databases = new Map<string, Values | undefined>();
  const volumes = new Set<string>();
  for (const service of kubernetesDatabases(plan)) {
    const name = k8sDatabaseName(plan, service);
    const live = decodedSecret(await get("Secret", name));
    databases.set(service.name, live);
    const known = secretVariables(plan, service).every(
      ({ secret }) => keptOf({ service: service.name, secret }) !== undefined,
    );
    if (live !== undefined) continue;
    if ((await get("PersistentVolumeClaim", name)) === undefined) continue;
    volumes.add(service.name);
    if (!known) {
      const restore = await restoreCommand(deps.paths, plan.app.name);
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The volume "${name}" in namespace "${namespace}" has the data of the database "${service.name}", but its Secret is gone and this computer doesn't have the database's passwords. New ones wouldn't open the data. Nothing was changed.`,
        {
          hint: `Run \`${input.again}\` on the computer that set the app up, which puts the Secret back${restore === undefined ? "" : `; or run \`${restore}\` here with your age key, then \`${input.again}\` again`}.`,
        },
      );
    }
  }
  // A value only the build reads is in no Secret: the cluster says only that the app is there.
  const unseen =
    app !== undefined && (await readKubernetesRecord(deps.paths)) === undefined ? "there" : "none";

  const ownValue = (name: string, kept: string | undefined) => {
    if (plan.app.env.some((one) => one.name === name && isBuildValue(one))) return unseen;
    const live = app?.[name];
    if (live === undefined) return "none";
    deps.redactor.addLiteral(live, name);
    if (kept === undefined) return "there";
    return live === kept ? "same" : "other";
  };
  const password = (service: string, secret: string, kept: string | undefined) => {
    const of = plan.services.find(({ name }) => name === service);
    const held = of && secretVariables(plan, of).find((one) => one.secret === secret);
    const live = held && databases.get(service)?.[held.variable];
    if (live !== undefined) {
      deps.redactor.addLiteral(live, secret);
      if (kept === undefined) return "there";
      return live === `${held?.before ?? ""}${kept}` ? "same" : "other";
    }
    // Without its Secret nor a volume the database is new: what its logins say is of another one.
    if (of === undefined || !volumes.has(service)) return "none";
    const names = loginNames(plan, of, secret);
    const logins = [
      ...names.app.map((name) => app?.[name]),
      ...names.release.map((name) => release?.[name]),
    ].filter((text) => text !== undefined);
    for (const text of logins) deps.redactor.addLiteral(text, secret);
    if (logins.length === 0) return "none";
    if (kept === undefined) return "there";
    const mine = [kept, encodeURIComponent(kept)];
    return logins.every((text) => mine.some((value) => text.includes(value))) ? "same" : "other";
  };
  await requireSameValues(deps, plan, {
    again: input.again,
    planOnly: input.planOnly,
    copies: input.copies,
    where: "in your cluster",
    ...(input.sets !== undefined && { sets: input.sets }),
    seen: ({ variable, service = "", secret = "" }: GeneratedValue, kept) =>
      variable === undefined ? password(service, secret, kept) : ownValue(variable, kept),
  });
  return seen;
}
