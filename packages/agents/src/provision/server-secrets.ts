/**
 * Deploy secrets that stay on the app's own server (`environment.secrets: server`, feature 122).
 * Whether a plan may keep them there is the plan schema's to say (`serverSecretsRefusals`); what only
 * the Git host knows is checked here (FR-12202), and the host plan that writes them is approved and
 * applied here (FR-12204).
 */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  applyHostPlan,
  type DeploySecretsLook,
  deploySecretsToSend,
  isDeploySecretsVersion,
  planDeploySecrets,
  probePrivilege,
  readDeploySecrets,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, readTextIfExists, writeFileAtomic } from "@opscrew/core";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import {
  APP_SERVER,
  type DeployPlan,
  isCloudProvider,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { RECOVERY_KEY_SECRET } from "../apps/secret-names";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { loginShell } from "../shared/servers";
import { deployShell } from "../status/certificates";
import type { AgentGitHub, AgentPlatform } from "./agent";
import type { ProvisionServices } from "./types";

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

/** A write of the deploy secrets on the app's server ({@link storeServerSecrets}). */
export interface ServerSecretsWrite {
  /** The values, by the secrets' unprefixed names (`OPSCREW_APP_ENV`). */
  values: Readonly<Record<string, string>>;
  /**
   * What becomes of the server's other secrets: `others` removes them all, since `values` is the whole
   * set (`opscrew provision`); a list removes only those it names and keeps the rest.
   */
  remove: "others" | readonly string[];
  /** The command that applies the plan, with the environment's flags. */
  command: string;
  phase: PhaseName;
  planOnly?: boolean | undefined;
  /** Tests: the server's shell, the host adapter and the randomness of a version id. */
  services?:
    | (Pick<ProvisionServices, "remote"> & { randomBytes?: (size: number) => Uint8Array })
    | undefined;
  apply?: HostAdapterApi["apply"] | undefined;
}

export interface ServerSecretsResult extends HostPlanOutcome {
  /** The version id the store has now; with `planOnly`, the one the plan would give it. */
  version: string;
}

/** The letters and digits of a version id. */
const VERSION_LETTERS = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Writes the deploy secrets of `plan`'s environment to its server, through a host plan of their own
 * that is shown and approved by its hash. Neither the plan nor anything said about it has a value: only
 * names and a random version id.
 *
 * The id of a plan that isn't applied yet waits in `.opscrew/plans/deploy-secrets.json`, so the same
 * change has the same hash when `--approve <hash>` follows on this computer.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer has no deploy login for the server, or
 * when only some secrets are given and the server has no whole set to add them to.
 */
export async function storeServerSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  write: ServerSecretsWrite,
): Promise<ServerSecretsResult> {
  const { values, remove, command, services } = write;
  for (const [name, value] of Object.entries(values)) deps.redactor.addLiteral(value, name);
  const { remote, privilege } = await secretsShell(deps, plan, services);
  const app = plan.app.name;
  const look = await readDeploySecrets(remote, app, values, privilege);
  if (remove !== "others" && look.state !== "whole") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's server has ${look.state === "none" ? "no deploy secrets yet" : "a damaged set of deploy secrets"}, so OpsCrew can't change only some of them. Nothing was changed.`,
      { hint: "Run `opscrew provision` for this environment: it writes all of them." },
    );
  }
  const change = {
    look,
    given: Object.keys(values),
    keep: remove === "others" ? [] : look.names.filter((name) => !remove.includes(name)),
    runAs: privilege === undefined ? "login" : "root",
  } as const;
  const pendingFile = join(deps.paths.files.plansDir, "deploy-secrets.json");
  const planned = (version: string) => planDeploySecrets(app, { ...change, version });
  let version = look.version ?? "0".repeat(16);
  let hostPlan = planned(version);
  if (hostPlan.steps.some(({ state }) => state === "change")) {
    version = await pendingVersion(pendingFile, look, services);
    hostPlan = planned(version);
  }
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote,
    apply: write.apply ?? applyHostPlan,
    // The step changes nothing about SSH or the firewall: no login check.
    verifyLogin: async () => true,
    title: "Write the app's deploy secrets on its own server",
    intro: [
      "The deploy secrets stay on the app's own server; the plan below names them without their values.",
      ...SERVER_SECRETS_LIMITS,
    ],
    server: "the server",
    planOf: "the app's deploy secrets",
    upToDate: "The server has these deploy secrets already; nothing on it changes.",
    command,
    phase: write.phase,
    ...(write.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({
      deploySecrets: Object.fromEntries(
        deploySecretsToSend(hostPlan).map((name) => [name, values[name] ?? ""]),
      ),
    }),
    applying: "Writing the app's deploy secrets on its server",
  });
  if (outcome.applied) await rm(pendingFile, { force: true });
  return { ...outcome, version };
}

/**
 * The shell that writes the store: the deploy user's own, or the user's login on a server of theirs that
 * only the tunnel reaches, which becomes the deploy user through root.
 */
async function secretsShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ServerSecretsWrite["services"],
): Promise<{ remote: RemoteExec; privilege?: "root" | "sudo" }> {
  const remote = await deployShell(deps, plan, services);
  if (remote !== undefined) return { remote };
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    const login = await loginShell(deps, plan, APP_SERVER, services ?? {});
    const privilege = await probePrivilege(login.remote);
    if (privilege === "root" || privilege === "sudo") return { remote: login.remote, privilege };
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Writing the app's deploy secrets on your server needs root or passwordless sudo there. Nothing was changed.",
      { hint: "Connect as root or give the login passwordless sudo, then run the command again." },
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "This computer has no address or no deploy key for the app's server, where its deploy secrets are kept. Nothing was changed.",
    { hint: "Run the command on the computer that set the app up, or provision the app first." },
  );
}

/** 80 random bits as a version id. */
function newVersion(services: ServerSecretsWrite["services"]): string {
  return [...(services?.randomBytes ?? randomBytes)(16)]
    .map((byte) => VERSION_LETTERS[byte % VERSION_LETTERS.length])
    .join("");
}

/** The id of the change that isn't applied yet: the one shown before, or a new one. */
async function pendingVersion(
  file: string,
  look: DeploySecretsLook,
  services: ServerSecretsWrite["services"],
): Promise<string> {
  const kept = (await readTextIfExists(file))?.match(/"version": "([^"]*)"/)?.[1] ?? "";
  if (isDeploySecretsVersion(kept) && kept !== look.version) return kept;
  const version = newVersion(services);
  await writeFileAtomic(file, `${JSON.stringify({ version }, null, 2)}\n`);
  return version;
}
