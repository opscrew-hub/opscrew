/**
 * Deploy secrets that stay on the app's own server (`environment.secrets: server`, feature 122).
 * Whether a plan may keep them there is the plan schema's to say (`serverSecretsRefusals`); what only
 * the Git host knows is checked here (FR-12202).
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import { type DeployPlan, isCloudProvider, secretsOnServer } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { RECOVERY_KEY_SECRET } from "../apps/secret-names";
import type { PhaseDeps } from "../context";
import type { AgentGitHub, AgentPlatform } from "./agent";

/** What keeping the deploy secrets on the app's server does and doesn't do, before the user chooses. */
export const SERVER_SECRETS_LIMITS: readonly string[] = [
  "It stops anyone from reading the app's secrets in the Git host's storage, backups or settings.",
  "It doesn't stop whoever can change what the server's runner runs, such as anyone who can push to the deployed branch: their job can read the same secrets on the server.",
  "It doesn't undo what was at the Git host before: whoever read a secret there still knows it until you replace it.",
];

/** Where the Git host is asked which secrets it has, by their names. */
export type ServerSecretsSource =
  | (Pick<AgentGitHub, "owner" | "repo"> & { api: Pick<AgentGitHub["api"], "actionsSecretExists"> })
  | AgentPlatform;

/**
 * The names a run of OpsCrew in the plan's pipeline takes the tokens from that reach the app's
 * server: its cloud's, which can rebuild it, and its DNS and edge's, which can send its visitors
 * elsewhere.
 */
function providerTokens(plan: DeployPlan): string[] {
  const { target } = plan;
  const cloud = target.provider === "own" ? target.created?.provider : target.provider;
  const edges = EDGE_PROVIDERS.filter(({ id }) => id === plan.dns.provider || id === plan.dns.edge);
  return [
    ...(isCloudProvider(cloud) ? cloudProvider(cloud).credentials.envVars : []),
    ...edges.flatMap(({ credentials }) => credentials.envVars),
  ];
}

/**
 * Checks at the Git host what would undo `environment.secrets: server`, before anything is changed;
 * nothing for any other plan. A stored recovery key is refused: it opens the committed recovery
 * copy, which holds the same values. A provider's token stored for runs of OpsCrew is warned of by its
 * name.
 * @throws OpsCrewError `PHASE_PRECONDITION` with a stored recovery key; the host's own error when it
 * can't say whether there is one.
 */
export async function requireServerSecrets(
  deps: Pick<PhaseDeps, "reporter">,
  source: ServerSecretsSource,
  plan: DeployPlan,
): Promise<void> {
  if (!secretsOnServer(plan)) return;
  const exists = (name: string): Promise<boolean> =>
    "client" in source
      ? source.client.secretExists(source.remote, name, { sure: true })
      : source.api.actionsSecretExists(source.owner, source.repo, name);
  const host = "client" in source ? source.platform.displayName : "GitHub";
  const repository =
    "client" in source ? source.remote.fullPath : `${source.owner}/${source.repo}`;
  if (await exists(RECOVERY_KEY_SECRET)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploy secrets can't stay on the app's server alone (environment.secrets: server): ${repository} on ${host} has ${RECOVERY_KEY_SECRET}, which opens the recovery copy in the repository, and that copy holds the same secrets. Nothing was changed.`,
      {
        hint: `Save the key somewhere only you can read, delete ${RECOVERY_KEY_SECRET} on ${host} and run OpsCrew from your own computer from now on, then run the command again. Or remove environment.secrets from the plan to keep the secrets at ${host}.`,
      },
    );
  }
  const stored: string[] = [];
  for (const name of providerTokens(plan)) if (await exists(name)) stored.push(name);
  if (stored.length === 0) return;
  deps.reporter.warn(
    `${repository} on ${host} has ${listText(stored)}. Whoever reads ${stored.length === 1 ? "it" : "them"} there can change the app's server or where its visitors go, so keeping the deploy secrets off ${host} doesn't protect them from that. Delete ${stored.length === 1 ? "it" : "them"} there if you run OpsCrew from your own computer.`,
  );
}

/**
 * Stops a command that writes deploy secrets for a plan that keeps them on the app's server, where
 * the command can't write them yet (T12204), so that no value goes to the Git host instead.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireSecretsAtGitHost(plan: DeployPlan, state = "Nothing was changed."): void {
  if (secretsOnServer(plan)) throw noServerWriter(state);
}

/** The refusal of a write that belongs on the app's server. */
export function noServerWriter(state: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan keeps this environment's deploy secrets on the app's own server (environment.secrets: server), and this command can't write them there yet, so it stored none at the Git host either. ${state}`,
    {
      hint: "Remove environment.secrets from the environment's plan to keep its secrets at the Git host, then run the command again.",
    },
  );
}
