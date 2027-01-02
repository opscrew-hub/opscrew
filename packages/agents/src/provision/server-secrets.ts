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
  DEPLOY_SECRETS_STORE,
  type DeploySecretsLook,
  deploySecretsToSend,
  isDeploySecretsVersion,
  planDeploySecrets,
  planDeploySecretsRemoval,
  probePrivilege,
  readDeploySecrets,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, PhaseName, RemoteExec } from "@opscrew/contracts";
import { isForbidden, listText, OpsCrewError, writeFileAtomic } from "@opscrew/core";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import { deploySecretName, deploySecretNamesFor, githubEnvironment } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isCloudProvider,
  releasedByUser,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import { RECOVERY_KEY_SECRET } from "../apps/secret-names";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { deploymentBranchSnapshot } from "../shared/deploy-branch";
import { readValidJson } from "../shared/files";
import {
  applyApprovedHostPlan,
  approveHostPlan,
  boundHostAdapter,
  type HostAdapterApi,
  type HostPlanOutcome,
  type HostPlanStep,
} from "../shared/host-plan";
import { onlyOthersPipelines } from "../shared/own-pipeline";
import {
  endStoreMove,
  keepStoreVersion,
  keptStoreVersion,
  keptStoreVersions,
} from "../shared/secret-dates";
import { loginShell } from "../shared/servers";
import { readWorkflowScripts } from "../shared/workflow-scripts";
import { deployShell } from "../status/certificates";
import type { AgentGitHub, AgentPlatform } from "./agent";
import { readSecretsRecord } from "./secrets";
import { platformScope } from "./shared-secrets";
import type { ProvisionServices } from "./types";

/** The limit that goes with the server's runner ({@link serverSecretsLimits}). */
const RUNNER_LIMIT =
  "It doesn't stop whoever can change what the server's runner runs, such as anyone who can push to the deployed branch: their job can read the same secrets on the server.";

/** What keeping the deploy secrets on the app's server does and doesn't do, before the user chooses. */
export const SERVER_SECRETS_LIMITS: readonly string[] = [
  "It stops anyone from reading the app's secrets in the Git host's storage, backups or settings.",
  RUNNER_LIMIT,
  "It doesn't keep them from another app on the same server: OpsCrew deploys every app there with the login deploy, so another app's deploy key, runner or repository can read them too.",
  "It doesn't undo what was at the Git host before: whoever read a secret there still knows it until you replace it.",
];

/**
 * {@link SERVER_SECRETS_LIMITS} as `plan`'s environment has them: without a runner (feature 123) no
 * job can read the secrets there, but what its user releases can.
 */
export function serverSecretsLimits(plan: Pick<DeployPlan, "environment">): readonly string[] {
  if (!releasedByUser(plan)) return SERVER_SECRETS_LIMITS;
  return SERVER_SECRETS_LIMITS.map((limit) =>
    limit === RUNNER_LIMIT
      ? "It doesn't stop the code you release from reading them: each release runs on the server with these secrets."
      : limit,
  );
}

/** Where the Git host is asked which secrets it has, by their names. */
export type ServerSecretsSource =
  | (Pick<AgentGitHub, "owner" | "repo"> & {
      api: Pick<AgentGitHub["api"], "actionsSecretExists" | "environmentSecretExists">;
    })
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
 * name, and refused too where no pipeline deploys the app (FR-12302). Both are looked for in the
 * repository and in the deploy's own environment there; an organisation's or a group's secrets, and
 * another environment's, aren't seen.
 * @throws OpsCrewError `PHASE_PRECONDITION` with a stored recovery key, or such a token; the host's own
 * error when it can't say whether the repository has one.
 */
export async function requireServerSecrets(
  deps: Pick<PhaseDeps, "reporter">,
  source: ServerSecretsSource,
  plan: DeployPlan,
): Promise<void> {
  if (!secretsOnServer(plan)) return;
  const onPlatform = "client" in source;
  const host = onPlatform ? source.platform.displayName : "GitHub";
  const repository = onPlatform ? source.remote.fullPath : `${source.owner}/${source.repo}`;
  const environment = onPlatform ? platformScope(plan) : githubEnvironment(plan);
  let unread = false;
  const inEnvironment = async (name: string): Promise<boolean> => {
    if (environment === undefined || unread) return false;
    if (onPlatform) {
      return source.client.secretExists(source.remote, name, { environment, sure: true });
    }
    try {
      return await source.api.environmentSecretExists(source.owner, source.repo, environment, name);
    } catch (error) {
      // A token without Environments: Read, which an app that never used one needs nowhere else.
      if (!isForbidden(error)) throw error;
      unread = true;
      return false;
    }
  };
  /** Where `name` is, after "has it"; nothing where the host has none. */
  const placeOf = async (name: string): Promise<string | undefined> => {
    const inRepository = onPlatform
      ? await source.client.secretExists(source.remote, name, { sure: true })
      : await source.api.actionsSecretExists(source.owner, source.repo, name);
    if (inRepository) return "";
    return (await inEnvironment(name)) ? ` in the environment ${environment}` : undefined;
  };
  const key = await placeOf(RECOVERY_KEY_SECRET);
  if (key !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The deploy secrets can't stay on the app's server alone (environment.secrets: server): ${repository} on ${host} has ${RECOVERY_KEY_SECRET}${key}, which opens the recovery copy in the repository, and that copy holds the same secrets. Nothing was changed.`,
      {
        hint: `Save the key somewhere only you can read, delete ${RECOVERY_KEY_SECRET} on ${host} and run OpsCrew from your own computer from now on, then run the command again. Or remove environment.secrets from the plan to keep the secrets at ${host}.`,
      },
    );
  }
  const stored: string[] = [];
  for (const name of providerTokens(plan)) {
    const place = await placeOf(name);
    if (place !== undefined) stored.push(`${name}${place}`);
  }
  if (releasedByUser(plan) && stored.length > 0) {
    const them = stored.length === 1 ? "it" : "them";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${repository} on ${host} has ${listText(stored)}. Whoever takes over ${host} can change the app's server with ${them}, which environment.runner "none" is there to prevent. Nothing was changed.`,
      {
        hint: `Keep ${them} on your own computer, delete ${them} on ${host}, then run the command again.`,
      },
    );
  }
  if (unread) {
    deps.reporter.warn(
      `OpsCrew can't look into the GitHub environment ${environment} with this token, so it doesn't know whether ${RECOVERY_KEY_SECRET} or a provider's token is there. Whoever reads one of them can get at the app's secrets or its server, so delete them there if they are.`,
    );
  }
  if (stored.length === 0) return;
  deps.reporter.warn(
    `${repository} on ${host} has ${listText(stored)}. Whoever reads ${stored.length === 1 ? "it" : "them"} there can change the app's server or where its visitors go, so keeping the deploy secrets off ${host} doesn't protect them from that. Delete ${stored.length === 1 ? "it" : "them"} there if you run OpsCrew from your own computer.`,
  );
}

/** The refusal of a write to the Git host that belongs on the app's server. */
export function noServerWriter(state: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan keeps this environment's deploy secrets on the app's own server (environment.secrets: server), and this command can't write them there, so it stored none at the Git host either. ${state}`,
    {
      hint: "Remove environment.secrets from the environment's plan to keep its secrets at the Git host, then run the command again.",
    },
  );
}

/** What reaches the store: tests give the server's shell, the host adapter and a version id's randomness. */
export type ServerSecretsServices = Pick<ProvisionServices, "remote"> & {
  /** The host adapter that applies the plan on the server (default: `applyHostPlan`). */
  host?: HostAdapterApi;
  randomBytes?: (size: number) => Uint8Array;
  /**
   * The deploy user's shell on the server the app moves to: the store there, and not the one of the
   * server it leaves, which every command reaches until the move ends.
   */
  newServer?: RemoteExec | undefined;
};

/** A write of the deploy secrets on the app's server ({@link approveServerSecrets}). */
export interface ServerSecretsWrite {
  /** The values, by the secrets' unprefixed names (`OPSCREW_APP_ENV`). */
  values: Readonly<Record<string, string>>;
  /**
   * What a second write changes them to, later in the same command: a rotation whose old value works
   * until a deploy has read the new one. Approved together with the first.
   */
  afterwards?: Readonly<Record<string, string>> | undefined;
  /**
   * What becomes of the server's other secrets: `others` removes them all, since `values` is the whole
   * set (`opscrew provision`); a list removes only those it names and keeps the rest.
   */
  remove: "others" | readonly string[];
  /** With `others`: names that stay when the server has them, though this computer has no value. */
  keep?: readonly string[] | undefined;
  /**
   * Goes on while the deploys may still read the Git host's copies ({@link requireMovedOver}): for
   * values that were never there from OpsCrew.
   */
  whileMoving?: true;
  /** Said before the plan: what the command changes besides. */
  intro?: readonly string[] | undefined;
  /** The command that applies the plan, with the environment's flags. */
  command: string;
  phase: PhaseName;
  planOnly?: boolean | undefined;
  /**
   * Another approval covers the write: nothing is asked here. It binds {@link ApprovedStoreWrite.hash}
   * and shows {@link ApprovedStoreWrite.details}, and {@link ApprovedStoreWrite.write} gets it.
   */
  covered?: true | undefined;
  services?: ServerSecretsServices | undefined;
}

/** The approval that covers a write, and the hash it is bound to. */
export interface CoveringApproval {
  approval: ApprovalRecord;
  approvedAs: string;
}

export interface ServerSecretsResult extends HostPlanOutcome {
  /** The version id the store has now; with `planOnly`, the one the plan would give it. */
  version: string;
}

/** A write that is approved and not made yet. */
export interface ApprovedStoreWrite {
  /** The plan's hash, and whether it changes anything. */
  hash: string;
  changes: boolean;
  /** The version id the store has once it is written. */
  version: string;
  /** With `covered`: what the covering approval shows; empty when nothing changes. */
  details: string;
  /** With `planOnly`, nothing is written. With `covered`, only under the approval that covers it. */
  write(covering?: CoveringApproval): Promise<ServerSecretsResult>;
}

/** The ids of changes that aren't applied yet, and a store the user said may be replaced. */
const PendingSchema = z.object({
  versions: z.array(z.string().refine(isDeploySecretsVersion)),
  accepted: z.string().optional(),
});
type Pending = z.infer<typeof PendingSchema>;

const pendingFile = (deps: Pick<PhaseDeps, "paths">): string =>
  join(deps.paths.files.plansDir, "deploy-secrets.json");

const readPending = async (deps: Pick<PhaseDeps, "paths">): Promise<Pending> =>
  (await readValidJson(pendingFile(deps), PendingSchema)) ?? { versions: [] };

const writePending = (deps: Pick<PhaseDeps, "paths">, pending: Pending): Promise<void> =>
  writeFileAtomic(pendingFile(deps), `${JSON.stringify(pending, null, 2)}\n`);

/** What names a store in {@link Pending.accepted}: its version, or that it is damaged. */
const storeId = (look: DeploySecretsLook): string => look.version ?? look.state;

/**
 * Whether this computer wrote the set on the server last, so that its own values are as new: by the
 * version id alone, which no two sets share: during a move, either server's. True as well for a write
 * here that was cut before its id was kept.
 */
async function wroteStore(
  deps: Pick<PhaseDeps, "paths">,
  look: DeploySecretsLook,
): Promise<boolean> {
  const kept = await keptStoreVersions(deps.paths);
  if (look.version === undefined) return look.state === "none" || kept.length > 0;
  return kept.includes(look.version) || (await readPending(deps)).versions.includes(look.version);
}

/** The set on the app's server by names, and whether this computer wrote it ({@link wroteStore}). */
export async function lookAtServerSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  services?: ServerSecretsServices,
): Promise<{ look: DeploySecretsLook; ours: boolean }> {
  const { remote, privilege } = await secretsShell(deps, plan, services);
  const look = await readDeploySecrets(remote, plan.app.name, {}, privilege);
  return { look, ours: await wroteStore(deps, look) };
}

/** Those of `values` (by their unprefixed names) that the set on the app's server doesn't have as they are. */
export async function changedOnServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  values: Readonly<Record<string, string>>,
  services?: ServerSecretsServices,
): Promise<string[]> {
  for (const [name, value] of Object.entries(values)) deps.redactor.addLiteral(value, name);
  const { remote, privilege } = await secretsShell(deps, plan, services);
  const { same } = await readDeploySecrets(remote, plan.app.name, values, privilege);
  return Object.keys(values).filter((name) => !same.includes(name));
}

/**
 * The user said that this computer's values may replace the set `look`, which another one wrote: the
 * write that follows accepts exactly that one.
 */
export async function acceptServerSecrets(
  deps: Pick<PhaseDeps, "paths">,
  look: DeploySecretsLook,
): Promise<void> {
  await writePending(deps, { ...(await readPending(deps)), accepted: storeId(look) });
}

/**
 * Plans the write of `plan`'s deploy secrets on its server and has each plan approved by its hash,
 * before the command changes anything; {@link ApprovedStoreWrite.write} then makes it. Neither a plan
 * nor anything said about it has a value: only names and a random version id.
 *
 * The ids of plans that aren't applied yet wait in `.opscrew/plans/deploy-secrets.json`, so the same
 * change has the same hash when `--approve <hash>` follows on this computer.
 * @returns the write of `values` and, with `afterwards`, the second one.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer has no deploy login for the server, when
 * only some secrets are given and the server has no whole set to add them to or no deploy has read it
 * yet ({@link requireMovedOver}), or when another computer wrote the set since this one did (FR-12209);
 * `APPROVAL_REFUSED`.
 */
export async function approveServerSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  write: ServerSecretsWrite,
): Promise<{ first: ApprovedStoreWrite; second?: ApprovedStoreWrite }> {
  const { values, remove, services } = write;
  for (const set of [values, write.afterwards ?? {}]) {
    for (const [name, value] of Object.entries(set)) deps.redactor.addLiteral(value, name);
  }
  const shell = await secretsShell(deps, plan, services);
  const app = plan.app.name;
  const look = await readDeploySecrets(shell.remote, app, values, shell.privilege);
  if (remove !== "others" && look.state !== "whole") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's server has ${look.state === "none" ? "no deploy secrets yet" : "a damaged set of deploy secrets"}, so OpsCrew can't change only some of them. Nothing was changed.`,
      { hint: "Run `opscrew provision` for this environment: it writes all of them." },
    );
  }
  if (remove !== "others" && write.whileMoving !== true) await requireMovedOver(deps, plan, look);
  const first = await approveWrite(deps, plan, shell, look, write);
  if (
    look.version !== undefined &&
    !first.changes &&
    (await keptStoreVersion(deps.paths)) !== look.version
  ) {
    // The same values: as new as what is there.
    await keepStoreVersion(
      deps.paths,
      {
        version: look.version,
        updatedAt: look.time ?? deps.clock.now().toISOString(),
      },
      { onNewServer: services?.newServer !== undefined },
    );
  }
  const { afterwards } = write;
  if (afterwards === undefined) {
    return {
      first: { ...first, write: (covering) => first.write(covering).then(done(deps, write)) },
    };
  }
  const names = Object.keys(afterwards);
  const second = await approveWrite(
    deps,
    plan,
    shell,
    {
      state: "whole",
      version: first.version,
      names: first.names,
      same: names.filter((name) => afterwards[name] === values[name]),
    },
    { ...write, values: afterwards, remove: [] },
  );
  return {
    first,
    second: { ...second, write: (covering) => second.write(covering).then(done(deps, write)) },
  };
}

/** The pending ids go once the command's last write is made. */
const done =
  (deps: PhaseDeps, { planOnly }: ServerSecretsWrite) =>
  async (result: ServerSecretsResult): Promise<ServerSecretsResult> => {
    if (planOnly !== true) await rm(pendingFile(deps), { force: true });
    return result;
  };

/** Approves one write over the set `look`. */
async function approveWrite(
  deps: PhaseDeps,
  plan: DeployPlan,
  { remote, privilege }: StoreShell,
  look: DeploySecretsLook,
  write: ServerSecretsWrite,
): Promise<ApprovedStoreWrite & { version: string; names: string[] }> {
  const { values, remove, command, services, planOnly } = write;
  const app = plan.app.name;
  const ours = await wroteStore(deps, look);
  const { left, ...set } = look;
  const change = {
    // What a cut-off write left goes with the next write of the computer that made the set.
    look: ours && left === true ? look : set,
    given: Object.keys(values),
    keep:
      remove === "others"
        ? (write.keep ?? [])
        : look.names.filter((name) => !remove.includes(name)),
    runAs: privilege === undefined ? "login" : "root",
  } as const;
  const planned = (version: string) => planDeploySecrets(app, { ...change, version });
  let version = look.version ?? "0".repeat(16);
  let hostPlan = planned(version);
  const changes = hostPlan.steps.some(({ state }) => state === "change");
  if (changes) {
    if (!ours) {
      const { accepted } = await readPending(deps);
      if (accepted !== storeId(look)) throw newerStore(command);
    }
    version = await pendingVersion(deps, look, services);
    hostPlan = planned(version);
  }
  const step: HostPlanStep = {
    plan: hostPlan,
    remote,
    apply: boundHostAdapter(services?.host).apply,
    // The step changes nothing about SSH or the firewall: no login check.
    verifyLogin: async () => true,
    title: "Write the app's deploy secrets on its own server",
    intro: [
      ...(write.intro ?? []),
      "The deploy secrets stay on the app's own server; the plan below names them without their values.",
      ...serverSecretsLimits(plan),
    ],
    server: "the server",
    planOf: "the app's deploy secrets",
    upToDate: "The server has these deploy secrets already; nothing on it changes.",
    command,
    phase: write.phase,
    ...(planOnly === true ? { planOnly: true } : {}),
    ...(write.covered === true ? { covered: true } : {}),
    secrets: async () => ({
      deploySecrets: Object.fromEntries(
        deploySecretsToSend(hostPlan).map((name) => [name, values[name] ?? ""]),
      ),
    }),
    applying: "Writing the app's deploy secrets on its server",
  };
  const approved = await approveHostPlan(deps, step);
  const kept = look.state === "whole" ? look.names : [];
  return {
    hash: approved.hash,
    changes,
    version,
    details: approved.details ?? "",
    names: [
      ...new Set([...change.given, ...kept.filter((name) => change.keep.includes(name))]),
    ].sort(),
    write: async (covering) => {
      if (write.covered === true && changes && covering === undefined) {
        throw new Error("A covered write of the deploy secrets needs the approval that covers it.");
      }
      const outcome = await applyApprovedHostPlan(deps, step, {
        ...approved,
        ...(write.covered === true && changes ? covering : {}),
      });
      if (changes && planOnly !== true) {
        // By the server's clock, so no two computers' clocks are compared.
        const now = await readDeploySecrets(remote, app, {}, privilege).catch(() => undefined);
        const time = now?.version === version ? now.time : undefined;
        await keepStoreVersion(
          deps.paths,
          { version, updatedAt: time ?? deps.clock.now().toISOString() },
          { onNewServer: services?.newServer !== undefined },
        );
      }
      return { ...outcome, version };
    },
  };
}

/** Something else wrote the set since this computer did. */
function newerStore(command: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "The deploy secrets on the app's server were written by something else since this computer last did, so this computer's values may be older ones. Nothing was changed.",
    {
      hint: `Bring the newer values here first: \`git pull\`, then \`opscrew secrets restore\`, then run \`${command}\` again. If this computer has the right values, \`opscrew provision\` in a terminal asks you to confirm it.`,
    },
  );
}

/** The secrets a deploy of `plan` reads at the Git host: none where no pipeline deploys the app. */
export function namesAtHost(plan: DeployPlan): string[] {
  if (releasedByUser(plan)) return [];
  return deploySecretNamesFor(plan).map((name) => deploySecretName(plan, name));
}

/** The names the record of this computer says the Git host has though `plan` keeps them on the server. */
export async function recordedHostCopies(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<string[] | undefined> {
  const stay = new Set(namesAtHost(plan));
  return (await readSecretsRecord(deps))?.names.filter((name) => !stay.has(name));
}

/**
 * Whose deploy secrets the pipeline on the deploy branch reads, as the Git host has it: the app's
 * server's `store`, the Git `host`'s, or `none` without a pipeline of this environment there;
 * `undefined` when the branch can't be read.
 */
async function branchReads(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
  defaultBranch: string,
): Promise<"store" | "host" | "none" | undefined> {
  const { sha, read } = await deploymentBranchSnapshot(deps, workflowBranch(plan, defaultBranch));
  if (sha === undefined) return undefined;
  const pipeline = await readWorkflowScripts(plan, read);
  if (pipeline === undefined) return "none";
  const file = (await read(plan.cicd.workflowPath)) ?? "";
  if (onlyOthersPipelines(plan, file)) return "none";
  return pipeline.includes(DEPLOY_SECRETS_STORE) ? "store" : "host";
}

/** Whether the deploy branch, as the Git host has it, has the plan's pipeline; `undefined` unread. */
export async function branchHasPipeline(
  ...of: Parameters<typeof branchReads>
): Promise<boolean | undefined> {
  const reads = await branchReads(...of);
  return reads === undefined ? undefined : reads !== "none";
}

/**
 * Whether the pipeline on the deploy branch, as the Git host has it, reads the app's server's store;
 * `undefined` when the branch can't be read.
 */
export async function branchReadsStore(
  ...of: Parameters<typeof branchReads>
): Promise<boolean | undefined> {
  const reads = await branchReads(...of);
  return reads === undefined ? undefined : reads === "store";
}

/**
 * Stops a change of some secrets while the next deploy may still read the Git host's copies, which
 * would bring the old values back: until a deploy has read the server's store, and while the deploy
 * branch's pipeline doesn't. The mark of the last read alone isn't enough, since it stays there from
 * before a move back that was never finished. A record without the host's copies says only what this
 * computer stored, so it excuses a missing mark, a branch that can't be read and one without a
 * pipeline, never a pipeline that reads the Git host's. One at a path the plan no longer names isn't
 * seen: with copies this computer never recorded, it could still deploy them.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing was changed.
 */
async function requireMovedOver(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
  look: DeploySecretsLook,
): Promise<void> {
  const noneRecorded = (await recordedHostCopies(deps, plan))?.length === 0;
  const refusal = (why: string, hint: string) =>
    new OpsCrewError("PHASE_PRECONDITION", `${why} Nothing was changed.`, {
      hint: `${hint}, then run the command again.`,
    });
  // A release reads the server's set alone: only a pipeline that is still there can bring one back.
  const released = releasedByUser(plan);
  if (!released && look.used === undefined && !noneRecorded) {
    throw refusal(
      "No deploy has read the deploy secrets on the app's own server yet, so the next one may still use the Git host's copies, with the old value.",
      "Merge OpsCrew's pull request and let the deploy pass",
    );
  }
  // The plan schema refuses a promoted environment, so its pipeline is on its own branch.
  const reads = await branchReads(deps, plan, plan.cicd.branch);
  if (reads === "store" || (noneRecorded && reads !== "host")) return;
  if (released && reads === "none") return;
  if (reads === undefined) {
    throw refusal(
      "OpsCrew couldn't read the deploy branch to see that its pipeline reads the deploy secrets on the app's own server, and not the Git host's copies, with the old value.",
      released
        ? "Run it on the computer that made the move off the pipeline, which has a record of what is left at the Git host. Or reach the Git host from here: `git fetch` has to work"
        : "Check that `git fetch` works here",
    );
  }
  throw refusal(
    reads === "none"
      ? "The deploy branch has no pipeline that reads the deploy secrets on the app's own server yet, and the Git host still has copies with the old value."
      : "The deploy branch's pipeline still reads the Git host's copies of the deploy secrets, so the next deploy would bring the old value back.",
    `Run \`opscrew provision${await flagsOf(deps)}\`, merge its pull request${released ? ", which removes that pipeline" : " and let the deploy pass"}`,
  );
}

/**
 * What a move that runs beside the store needs of it before anything changes, since this computer's
 * values go on and no value is read back from the server (D13): a whole set that this computer wrote
 * last, without one of `unknown`, the names it has no value of; a deploy that read it; and a deploy
 * branch whose pipeline does. Nothing for a plan that keeps its secrets at the Git host.
 * @returns the set by names, for {@link startStoreMove}.
 * @throws OpsCrewError `PHASE_PRECONDITION`, or the server's own when it can't be read; nothing was
 * changed.
 */
export async function requireStoreToMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    unknown: readonly string[];
    defaultBranch: string;
    services?: ServerSecretsServices | undefined;
  },
): Promise<DeploySecretsLook | undefined> {
  if (!secretsOnServer(plan)) return undefined;
  const provision = `\`opscrew provision${await flagsOf(deps)}\``;
  const stop = (why: string, hint: string) =>
    new OpsCrewError("PHASE_PRECONDITION", `${why} Nothing was changed.`, {
      hint: `${hint}, then run the command again.`,
    });
  const { look, ours } = await lookAtServerSecrets(deps, plan, input.services);
  if (look.state !== "whole") {
    throw stop(
      `The app's server has ${look.state === "none" ? "no deploy secrets yet" : "a damaged set of deploy secrets"}, so its deploys don't work.`,
      `Run ${provision}, which writes them, and let a deploy pass`,
    );
  }
  if (!ours) {
    throw stop(
      "The deploy secrets on the app's server were written by something else since this computer last did, so this computer's values may be older ones, and the move takes this computer's.",
      "Bring the newer values here: `git pull`, then `opscrew secrets restore`",
    );
  }
  const missing = look.names.filter((name) => input.unknown.includes(name));
  if (missing.length > 0) {
    throw stop(
      `The app's server has ${listText(missing)}, and this computer has no value of ${missing.length === 1 ? "it" : "them"}. No command reads a deploy secret back from the server, so the move would lose ${missing.length === 1 ? "it" : "them"}.`,
      `Bring ${missing.length === 1 ? "it" : "them"} here with \`opscrew secrets restore\`, or set ${missing.length === 1 ? "it" : "them"} with \`opscrew values set\``,
    );
  }
  if (look.used === undefined) {
    throw stop(
      "No deploy has read the deploy secrets on the app's own server yet.",
      `Merge the pull request of ${provision} and let the deploy pass`,
    );
  }
  const reads = await branchReads(deps, plan, input.defaultBranch);
  if (reads === undefined) {
    throw stop(
      "OpsCrew couldn't read the deploy branch to see that its pipeline reads the deploy secrets on the app's own server.",
      "Check that `git fetch` works here",
    );
  }
  if (reads !== "store") {
    throw stop(
      "The deploy branch's pipeline doesn't read the deploy secrets on the app's own server.",
      `Run ${provision}, merge its pull request and let the deploy pass`,
    );
  }
  return look;
}

/**
 * Before a move's first change: the version of the set on the server the app leaves (`look`, which this
 * computer wrote) is the one kept, with nothing left of an earlier move.
 */
export async function startStoreMove(
  deps: Pick<PhaseDeps, "paths" | "clock">,
  look: DeploySecretsLook,
): Promise<void> {
  const { version, time } = look;
  if (version === undefined || (await keptStoreVersions(deps.paths)).join() === version) return;
  await endStoreMove(deps.paths, "new");
  await keepStoreVersion(deps.paths, {
    version,
    updatedAt: time ?? deps.clock.now().toISOString(),
  });
}

/** After a move: the app stays on the server it was leaving (`old`), or left it ({@link endStoreMove}). */
export async function settleStoreMove(
  deps: Pick<PhaseDeps, "paths">,
  stays: "old" | "new",
): Promise<void> {
  await endStoreMove(deps.paths, stays);
  await rm(pendingFile(deps), { force: true });
}

const flagsOf = ({ paths: { root, environment, app } }: Pick<PhaseDeps, "paths">) =>
  commandFlags(root, environment, app);

/**
 * True for a plan that keeps its deploy secrets at the Git host again while this computer still counts
 * with the ones it wrote on the app's server: the move back isn't finished.
 */
export async function movingBack(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<boolean> {
  return !secretsOnServer(plan) && (await keptStoreVersion(deps.paths)) !== undefined;
}

/**
 * Stops a command that changes one deploy secret at the Git host while the deploys may still read the
 * app's server's ({@link movingBack}): `opscrew provision` stores them all at the host, and ends the
 * move once the deploys read them there.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing was changed.
 */
export async function requireMovedBack(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<void> {
  if (!(await movingBack(deps, plan))) return;
  const flags = await flagsOf(deps);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "The plan keeps the deploy secrets at the Git host again, but their move back from the app's own server isn't finished, so the next deploy may still read the server's. Nothing was changed.",
    {
      hint: `Run \`opscrew provision${flags}\`, merge its pull request and let the deploy pass, then run \`opscrew provision${flags}\` once more: it removes the server's set. Then run the command again. Or put \`secrets: server\` back under environment in the plan.`,
    },
  );
}

/**
 * Removes the deploy secrets from the app's server, by a host plan approved by its hash, and forgets
 * that this computer wrote them: the last step of a move back.
 * @throws OpsCrewError `APPROVAL_REFUSED`; the server keeps them.
 */
export async function removeServerSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: Pick<ServerSecretsWrite, "command" | "phase" | "services">,
): Promise<void> {
  const { command, phase, services } = input;
  const { remote, privilege } = await secretsShell(deps, plan, services);
  const look = await readDeploySecrets(remote, plan.app.name, {}, privilege);
  if (look.state !== "none" || look.left === true) {
    const step: HostPlanStep = {
      plan: planDeploySecretsRemoval(
        plan.app.name,
        look,
        privilege === undefined ? "login" : "root",
      ),
      remote,
      apply: boundHostAdapter(services?.host).apply,
      verifyLogin: async () => true,
      title: "Remove the app's deploy secrets from its own server",
      intro: [
        "The deploys read them at the Git host again, so the server's set has no use any more. The app keeps running with the settings its last deploy gave it.",
      ],
      server: "the server",
      planOf: "the app's deploy secrets",
      upToDate: "The server has no deploy secrets; nothing on it changes.",
      command,
      phase,
      secrets: async () => ({}),
      applying: "Removing the app's deploy secrets from its server",
    };
    await applyApprovedHostPlan(deps, step, await approveHostPlan(deps, step));
  }
  await keepStoreVersion(deps.paths, undefined);
  await rm(pendingFile(deps), { force: true });
}

interface StoreShell {
  remote: RemoteExec;
  privilege?: "root" | "sudo";
}

/**
 * The shell that writes the store: the deploy user's own, or the user's login on a server of theirs that
 * only the tunnel reaches, which becomes the deploy user through root.
 */
async function secretsShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ServerSecretsWrite["services"],
): Promise<StoreShell> {
  const remote = services?.newServer ?? (await deployShell(deps, plan, services));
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

/** The letters and digits of a version id. */
const VERSION_LETTERS = "abcdefghijklmnopqrstuvwxyz234567";

/** 80 random bits as a version id. */
function newVersion(services: ServerSecretsWrite["services"]): string {
  return [...(services?.randomBytes ?? randomBytes)(16)]
    .map((byte) => VERSION_LETTERS[byte % VERSION_LETTERS.length])
    .join("");
}

/** The id of the next change that isn't applied yet: the one shown before, or a new one. */
async function pendingVersion(
  deps: Pick<PhaseDeps, "paths">,
  look: DeploySecretsLook,
  services: ServerSecretsWrite["services"],
): Promise<string> {
  const pending = await readPending(deps);
  const { versions } = pending;
  // The one after the store's own: a second write follows the first, and a cut command its first.
  const kept = versions[look.version === undefined ? 0 : versions.indexOf(look.version) + 1];
  if (kept !== undefined) return kept;
  const version = newVersion(services);
  await writePending(deps, { ...pending, versions: [...versions, version] });
  return version;
}
