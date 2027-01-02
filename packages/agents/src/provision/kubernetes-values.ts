/**
 * The generated values an app has in its namespace's Secrets, compared with this computer's before
 * any change (#580, feature 125): a second computer would otherwise replace them, and a database
 * keeps the passwords its volume was made with, so new ones lock the app out.
 */
import type { K8sClient, K8sResource } from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
import {
  isBuildValue,
  k8sAppSecretName,
  k8sDatabaseName,
  k8sReleaseSecretName,
  kubernetesTarget,
  releaseVariables,
  secretVariables,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { restoreCommand } from "../secrets/store";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import { type GeneratedValue, keptGeneratedValues, requireSameValues } from "./known-values";
import { readKubernetesRecord } from "./kubernetes-client";

type Values = Readonly<Record<string, string>>;

/** The values of a Secret, decoded in memory only. */
const decoded = (secret: K8sResource | undefined): Values | undefined =>
  secret === undefined
    ? undefined
    : Object.fromEntries(
        Object.entries((secret.data ?? {}) as Record<string, string>).map(([name, value]) => [
          name,
          Buffer.from(value, "base64").toString("utf8"),
        ]),
      );

/** The variables of the release's Secret that hold `secret` of `service`. */
function releaseNames(plan: DeployPlan, service: string, secret: string): string[] {
  const mark = (of: string, name: string) => `opscrew-${of}-${name}-mark`;
  return Object.entries(releaseVariables(plan, (of, name) => mark(of.name, name)))
    .filter(([, text]) => text.includes(mark(service, secret)))
    .map(([name]) => name);
}

/**
 * Stops before any change when a generated value in the namespace's Secrets (the app's own, a
 * database's or the release's) is missing on this computer or is another one: `again` would replace
 * it. In a terminal the user can confirm that for the app's own, by the app's name, and never for a
 * database's.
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
    /** The app's own variables the command makes anew itself. */
    sets?: readonly string[];
  },
): Promise<void> {
  const { namespace } = kubernetesTarget(plan);
  const get = (kind: string, name: string) =>
    client.getResource(namespace, { apiVersion: "v1", kind, name });
  const app = decoded(await get("Secret", k8sAppSecretName(plan)));
  const releaseName = k8sReleaseSecretName(plan);
  const release = releaseName === undefined ? undefined : decoded(await get("Secret", releaseName));
  const keptOf = await keptGeneratedValues(deps, plan);
  const databases = new Map<string, Values | undefined>();
  for (const service of kubernetesDatabases(plan)) {
    const name = k8sDatabaseName(plan, service);
    const live = decoded(await get("Secret", name));
    databases.set(service.name, live);
    const known = secretVariables(plan, service).every(
      ({ secret }) => keptOf({ service: service.name, secret }) !== undefined,
    );
    if (live === undefined && !known && (await get("PersistentVolumeClaim", name)) !== undefined) {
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
  const file = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  const here = [file.dbPassword, ...Object.values(file.services ?? {}).flatMap(Object.values)]
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => [value, encodeURIComponent(value)]);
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
    const logins = releaseNames(plan, service, secret)
      .map((name) => release?.[name])
      .filter((text) => text !== undefined);
    for (const text of [live, ...logins]) {
      if (text !== undefined) deps.redactor.addLiteral(text, secret);
    }
    if (live === undefined && logins.length === 0) return "none";
    if (kept === undefined) return "there";
    // The release's may be of a database the plan had before, whose password this computer has too.
    const same =
      (live === undefined || live === `${held?.before ?? ""}${kept}`) &&
      logins.every((text) => here.some((value) => text.includes(value)));
    return same ? "same" : "other";
  };
  await requireSameValues(deps, plan, {
    again: input.again,
    planOnly: input.planOnly,
    where: "in your cluster",
    ...(input.sets !== undefined && { sets: input.sets }),
    seen: ({ variable, service = "", secret = "" }: GeneratedValue, kept) =>
      variable === undefined ? password(service, secret, kept) : ownValue(variable, kept),
  });
}
