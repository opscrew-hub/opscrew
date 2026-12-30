/**
 * The values of dedicated Docker Swarm add-on stacks (`opscrew-<addon>`, Feature 113 B3).
 *
 * Security invariants:
 * - Each password and token comes from where OpsCrew keeps the add-on's secrets on this computer
 *   (0600), generated there the first time, and is registered with `deps.redactor` before returning.
 * - What a container can read from a file goes as a Swarm secret: the stack gets only its name, which
 *   ends in the value's hash. The stack file and the plan hold no value of either kind.
 * - Fails closed (`PHASE_PRECONDITION`) when a value the stack needs is missing.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { type RenderedSwarmAddonStack, swarmAddonSecretName } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { ensureGiteaSecrets } from "../gitea/secrets";
import { monitoringPassword } from "../provision/secrets";
import {
  BESZEL_EMAIL,
  ensureBeszelHubSecrets,
  readBeszelSecrets,
  readGrafanaToken,
  writeBeszelSecrets,
  writeGrafanaToken,
} from "./secrets";

/** What a deploy of an add-on's stack gives it. */
export interface SwarmAddonValues {
  /** The stack file's variables, the names of its Swarm secrets among them. */
  env: Record<string, string>;
  /** The values of its Swarm secrets, by the secret's name. */
  secrets: Record<string, string>;
}

type ValueDeps = Pick<PhaseDeps, "paths" | "redactor" | "env">;

/** Beszel's: hub mode's own secrets, or the token the user's hub gave, kept here once it is given. */
async function beszelValues(
  deps: ValueDeps,
  plan: DeployPlan,
): Promise<Record<string, string | undefined>> {
  const beszel = plan.observability?.beszel;
  if (beszel?.mode !== "agent") {
    const hub = await ensureBeszelHubSecrets(deps);
    return {
      BESZEL_USER_EMAIL: BESZEL_EMAIL,
      BESZEL_KEY: hub.hubPublicKey,
      BESZEL_HUB_KEY: hub.hubKey,
      BESZEL_PASSWORD: hub.password,
      BESZEL_TOKEN: hub.token,
    };
  }
  const stored = await readBeszelSecrets(deps);
  const kept = stored?.mode === "agent" ? stored.token : undefined;
  const token = deps.env.OPSCREW_BESZEL_TOKEN?.trim() || kept;
  if (token) deps.redactor.addLiteral(token, "beszel-token");
  if (token && token !== kept && stored?.mode !== "hub") {
    await writeBeszelSecrets(deps.paths, { mode: "agent", token });
  }
  return { BESZEL_KEY: beszel.hubKey, BESZEL_TOKEN: token };
}

/** The Grafana Cloud token, kept here once it is given. */
async function grafanaCloudToken(deps: ValueDeps): Promise<string | undefined> {
  const kept = await readGrafanaToken(deps);
  const token = deps.env.OPSCREW_GRAFANA_CLOUD_TOKEN?.trim() || kept;
  if (token) deps.redactor.addLiteral(token, "grafana-cloud-token");
  if (token && token !== kept) await writeGrafanaToken(deps.paths, token);
  return token;
}

/** The value of each thing the add-on's stack may need, by name; absent when there is none. */
async function valuesOf(
  deps: ValueDeps,
  plan: DeployPlan,
  kind: RenderedSwarmAddonStack["kind"],
  needed: ReadonlySet<string>,
): Promise<Record<string, string | undefined>> {
  switch (kind) {
    case "monitoring":
      return { OPSCREW_GRAFANA_PASSWORD: await monitoringPassword(deps, "grafanaAdminPassword") };
    case "gitea": {
      const address = { GITEA_ROOT_URL: `https://${plan.gitea?.hostname}/` };
      if ([...needed].every((key) => key in address)) return address;
      const secrets = await ensureGiteaSecrets(deps, false);
      return {
        ...address,
        GITEA_SECRET_KEY: secrets.secretKey,
        GITEA_ADMIN_PASSWORD: secrets.adminPassword,
      };
    }
    case "beszel":
      return beszelValues(deps, plan);
    case "grafana-cloud":
      return { GRAFANA_API_KEY: await grafanaCloudToken(deps) };
    default:
      return {};
  }
}

/** Where the user gives a value OpsCrew can't make. */
const GIVEN_IN: Readonly<Record<string, string>> = {
  BESZEL_TOKEN: "OPSCREW_BESZEL_TOKEN",
  GRAFANA_API_KEY: "OPSCREW_GRAFANA_CLOUD_TOKEN",
};

/**
 * Every value the rendered add-on stack needs: its variables, and its Swarm secrets, whose names go
 * into the variables the stack file has for them. Those in `kept` stay as the stack has them, so
 * none is made or asked for here.
 * @throws OpsCrewError `PHASE_PRECONDITION` when one is missing (B3).
 */
export async function resolveSwarmAddonValues(
  deps: ValueDeps,
  plan: DeployPlan,
  rendered: Pick<RenderedSwarmAddonStack, "kind" | "envKeys" | "secrets">,
  kept: readonly string[] = [],
): Promise<SwarmAddonValues> {
  const { kind } = rendered;
  const variables = rendered.envKeys.filter((key) => !kept.includes(key));
  const values = variables.length === 0 ? {} : await valuesOf(deps, plan, kind, new Set(variables));
  const env: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const missing: string[] = [];
  for (const { key, variable } of rendered.secrets) {
    if (kept.includes(variable)) continue;
    const value = values[key];
    if (!value) {
      missing.push(key);
      continue;
    }
    const name = swarmAddonSecretName(kind, key, value);
    env[variable] = name;
    secrets[name] = value;
  }
  const names = new Set(rendered.secrets.map(({ variable }) => variable));
  for (const key of variables) {
    if (names.has(key)) continue;
    const value = values[key];
    if (value) env[key] = value;
    else missing.push(key);
  }
  if (missing.length > 0) {
    const given = missing.map((key) => GIVEN_IN[key] ?? key);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot deploy Swarm add-on "${kind}": missing required ${missing.length === 1 ? "value" : "values"} (${given.join(", ")}). Nothing was changed.`,
      { hint: `Set ${listText(given)} and run the command again.` },
    );
  }
  return { env, secrets };
}
