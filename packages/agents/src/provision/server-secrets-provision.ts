/**
 * The step of `opscrew provision` that stores the deploy secrets of a plan that keeps them on the app's
 * own server (`environment.secrets: server`, feature 122): all of them there, and at the Git host only
 * what its build reads. Both are approved before either is stored.
 */
import {
  DEPLOY_SECRETS,
  deploySecretSource,
  type RuntimeContext,
  storedDeployValues,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { recordStoredValues } from "../values/record";
import { readAgentValues, type StoredAgentValues } from "./agent-values";
import {
  approveServerSecrets,
  type ServerSecretsResult,
  type ServerSecretsWrite,
} from "./server-secrets";
import type { PlanToCome } from "./types";

/**
 * The set the plan's deploy reads on the server: each of `secrets` it names, an empty value for one
 * without any, and apart from them the names of optional ones this computer knows nothing of, which stay
 * as the server has them. `agents` are the dashboard's agents' connections.
 */
export function serverSecretValues(
  plan: DeployPlan,
  ctx: RuntimeContext,
  secrets: Readonly<Record<string, string>>,
  agents: StoredAgentValues = {},
): { values: Record<string, string>; keep: string[] } {
  const values: Record<string, string> = {};
  const keep: string[] = [];
  for (const { name, optional } of storedDeployValues(plan, ctx)) {
    const value = secrets[name] ?? agents[name];
    if (value !== undefined && value !== null) values[name] = value;
    // One the user removed isn't kept.
    else if (value === null) continue;
    else if (optional === true) keep.push(name);
    else values[name] = "";
  }
  return { values, keep };
}

/** What `--plan-only` says of the deploy secrets, whose approvals only the run that applies asks for. */
export const SERVER_SECRETS_FOLLOW: PlanToCome = {
  plan: "the plan that writes the deploy secrets on the app's own server",
  when: "if they changed",
  why: "Two approvals of the deploy secrets follow in the run that applies this, if they changed: the plan that writes them on the app's own server, and what the build reads at the Git host.",
};

/** The same where no pipeline deploys the app: the Git host gets nothing. */
export const RELEASED_SECRETS_FOLLOW: PlanToCome = {
  plan: "the plan that writes the deploy secrets on the app's own server",
  when: "if they changed",
  why: "The plan that writes the deploy secrets on the app's own server follows in the run that applies this, if they changed.",
};

/** What the Git host's approval says of the secrets it doesn't get. */
export const REST_ON_SERVER =
  "Only what the build reads goes here; the app's deploy secrets stay on its own server.";

/**
 * Stores `secrets` (by their unprefixed names): on the server those the deploy reads, and with
 * `atHost` the rest at the Git host, after the store's plan is approved and before it is applied. So a
 * refusal of either stores nothing.
 */
export async function provisionServerSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    ctx: RuntimeContext;
    secrets: Readonly<Record<string, string>>;
    /** The names of the app's variables, for the approval. */
    variableNames: readonly string[];
    atHost: () => Promise<unknown>;
  } & Pick<ServerSecretsWrite, "command" | "phase" | "services">,
): Promise<ServerSecretsResult> {
  const { ctx, secrets, variableNames, atHost, ...write } = input;
  const { first } = await approveServerSecrets(deps, plan, {
    ...write,
    ...serverSecretValues(plan, ctx, secrets, await readAgentValues(deps)),
    remove: "others",
    intro: [
      `The app environment contains: ${variableNames.length > 0 ? variableNames.join(", ") : "no variables"}.`,
    ],
  });
  await atHost();
  const result = await first.write();
  // Once they are there: the record `opscrew values` renders the app's settings from (048).
  const appEnv = secrets[DEPLOY_SECRETS.appEnv];
  if (appEnv !== undefined) {
    const build = (name: string) =>
      deploySecretSource(plan, name) === "git-host" ? secrets[name] : undefined;
    const buildEnv = build(DEPLOY_SECRETS.buildEnv);
    await recordStoredValues(deps, plan, {
      appEnv,
      ...(buildEnv === undefined ? {} : { buildEnv }),
    });
  }
  return result;
}
