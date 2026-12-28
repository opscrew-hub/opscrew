/**
 * mailcow on the mail server as it is now (feature 103), read over the deploy login: what `status`
 * shows, and what verify, drift and provision read it with. Nothing here changes the server.
 */
import {
  applyHostPlan,
  askMailcowPassword,
  type DesiredMailcowSnapshots,
  type HostPrivilege,
  inspectMailcow,
  MAILCOW_DIR,
  type MailcowFacts,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { errorText, listText, OpsCrewError } from "@opscrew/core";
import { IMAGES, snapshotScript } from "@opscrew/iac-templates";
import { type DeployPlan, type MailServer, snapshotScheduleOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { mailcowSecretsFile, readMailcowSecrets } from "../provision/mailcow-secrets";
import type { ProvisionServices } from "../provision/types";
import type { HostAdapterApi } from "../shared";
import type { OwnServerDeps } from "../shared/own-server";
import { deployShell } from "./certificates";

/** A shell on the mail server, and how a script becomes root there. */
export interface MailServerShell {
  remote: RemoteExec;
  privilege: HostPrivilege;
  rootImage?: string;
  apply: HostAdapterApi["apply"];
  /** `your server` or `the server`. */
  words: string;
}

/** True when OpsCrew created the server, so its setup may add swap and turn ufw off. */
export function createdByOpsCrew(plan: Pick<DeployPlan, "target">): boolean {
  return plan.target.provider !== "own" || plan.target.created !== undefined;
}

/** What the plan's snapshots need on the mail server, without the off-server copy's key. */
export function mailSnapshotsOf(plan: DeployPlan, mail: MailServer): DesiredMailcowSnapshots {
  return {
    app: plan.app.name,
    hostname: mail.hostname,
    script: `${snapshotScript(plan).join("\n")}\n`,
    schedule: snapshotScheduleOf(plan) !== undefined,
  };
}

/** How a restore that stopped halfway goes on; `flags` for the commands it names. */
export function unfinishedRestoreText(
  restoring: NonNullable<MailcowFacts["restoring"]>,
  flags: string,
): string {
  const { id, safety } = restoring;
  const back =
    safety === undefined || safety === id
      ? ""
      : `, or \`opscrew restore ${safety}${flags}\` to go back to what was there before`;
  return `A restore of the snapshot ${id} stopped halfway, so mailcow's ports are only on the server itself and nobody reaches it. Run \`opscrew restore ${id}${flags}\` to start it over${back}.`;
}

/** The deploy login's shell, root through Docker; none while no server is recorded. */
export async function deployMailShell(
  deps: OwnServerDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote" | "own"> = {},
): Promise<MailServerShell | undefined> {
  const remote = await deployShell(deps, plan, services);
  if (remote === undefined) return undefined;
  const host = services.own?.host;
  return {
    remote,
    privilege: "docker",
    rootImage: IMAGES.caddy.ref,
    apply: host === undefined ? applyHostPlan : (...input) => host.apply(...input),
    words: plan.target.provider === "own" ? "your server" : "the server",
  };
}

/** What mailcow on the server says now, read-only and audited. */
export async function readMailcow(
  deps: Pick<PhaseDeps, "audit">,
  shell: Pick<MailServerShell, "remote" | "privilege" | "rootImage">,
  plan: DeployPlan,
  mail: MailServer,
): Promise<MailcowFacts> {
  const facts = await inspectMailcow(shell.remote, {
    app: plan.app.name,
    hostname: mail.hostname,
    domain: mail.domain,
    created: createdByOpsCrew(plan),
    privilege: shell.privilege,
    ...(shell.rootImage === undefined ? {} : { rootImage: shell.rootImage }),
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect mailcow and what it needs on the server (read-only)",
    target: plan.target.provider === "own" ? "own server" : "server",
    decision: "allow",
  });
  return facts;
}

/**
 * True when mailcow no longer accepts the admin password OpsCrew saved, because someone changed it
 * in mailcow; asked only while mailcow refuses its published one, and false when nothing is saved
 * or the answer isn't clear.
 */
export async function savedPasswordChanged(
  deps: Pick<PhaseDeps, "audit" | "paths" | "redactor">,
  shell: Pick<MailServerShell, "remote" | "privilege" | "rootImage">,
  plan: DeployPlan,
  mail: MailServer,
  facts: Pick<MailcowFacts, "running" | "published">,
): Promise<boolean> {
  if (!facts.running || facts.published !== "refused") return false;
  const secrets = await readMailcowSecrets(deps);
  if (secrets === undefined) return false;
  const answer = await askMailcowPassword(shell.remote, {
    app: plan.app.name,
    hostname: mail.hostname,
    password: secrets.adminPassword,
    privilege: shell.privilege,
    ...(shell.rootImage === undefined ? {} : { rootImage: shell.rootImage }),
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "ask mailcow whether it still accepts the admin password OpsCrew saved (read-only)",
    target: plan.target.provider === "own" ? "own server" : "server",
    decision: "allow",
  });
  return answer === "refused";
}

/** What a changed admin password means for OpsCrew's copy of it. */
export function savedPasswordText(paths: Pick<PhaseDeps["paths"], "projectHomeDir">): string {
  return `mailcow no longer accepts the admin password OpsCrew saved in ${mailcowSecretsFile(paths)}: someone changed it in mailcow. The mail server is still set up, and OpsCrew doesn't set the password back. Keep the new one yourself, or put it in that file as adminPassword (20 to 128 letters and digits) so the recovery copy holds it too.`;
}

/** mailcow's facts over the deploy login, for the commands that only read. */
export async function readDeployedMailcow(
  deps: PhaseDeps,
  plan: DeployPlan,
  mail: MailServer,
  services?: Pick<ProvisionServices, "remote" | "own">,
): Promise<MailcowFacts & { savedPasswordChanged?: boolean }> {
  const shell = await deployMailShell(deps, plan, services);
  if (shell === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew has no login to the mail server on this computer, so it could not read mailcow.",
      {
        hint: "Run the command on the computer that ran `opscrew provision`, or bring its secrets here with `opscrew secrets restore`.",
      },
    );
  }
  const facts = await readMailcow(deps, shell, plan, mail);
  return {
    ...facts,
    ...((await savedPasswordChanged(deps, shell, plan, mail, facts))
      ? { savedPasswordChanged: true }
      : {}),
  };
}

/** The containers that don't run or aren't healthy, as `postfix-mailcow (exited)`. */
export function unwellContainers(facts: Pick<MailcowFacts, "containers">): {
  down: string[];
  starting: string[];
} {
  const down: string[] = [];
  const starting: string[] = [];
  for (const { service, state, health } of facts.containers) {
    if (state !== "running") down.push(`${service} (${state})`);
    else if (health === "unhealthy") down.push(`${service} (unhealthy)`);
    else if (health === "starting") starting.push(service);
  }
  return { down, starting };
}

const RELEASES = "https://api.github.com/repos/mailcow/mailcow-dockerized/releases/latest";

/** A mailcow release's place in time (`2026-12a`), or `undefined` for another text. */
function releaseOrder(tag: string): string | undefined {
  const match = /^(\d{4})-(\d{2})([a-z]?)$/.exec(tag);
  return match === null ? undefined : `${match[1]}${match[2]}${match[3] || " "}`;
}

/** True when the release `a` came out after `b`; `undefined` when either isn't a release's name. */
export function newerMailcow(a: string, b: string): boolean | undefined {
  const [left, right] = [releaseOrder(a), releaseOrder(b)];
  return left === undefined || right === undefined ? undefined : left > right;
}

/** mailcow's newest release, from its GitHub page; `undefined` when it can't be read. */
export async function latestMailcow(deps: Pick<PhaseDeps, "fetch">): Promise<string | undefined> {
  try {
    const response = await deps.fetch(RELEASES, {
      headers: { accept: "application/vnd.github+json", "user-agent": "opscrew" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    const tag = (body as { tag_name?: unknown } | null)?.tag_name;
    return typeof tag === "string" && releaseOrder(tag) !== undefined ? tag : undefined;
  } catch {
    return undefined;
  }
}

/** What `status` says of the ports and the published password; none when both are as they should. */
function exposureLines(facts: MailcowFacts, again: string): string[] {
  if (facts.published === "accepted") {
    return [
      facts.ports === "closed" || facts.ports === "none"
        ? `  mailcow still accepts its published admin password, so its ports are closed. Run \`${again}\` to finish the setup.`
        : `  Anyone can sign in: mailcow accepts its published admin password and its ports are open. Change it at once on its web page, or run \`${again}\`.`,
    ];
  }
  if (facts.published === "unknown") {
    return ["  mailcow did not say clearly whether it refuses its published admin password."];
  }
  if (facts.ports === "open") return [];
  return [
    `  Its ports are ${facts.ports === "mixed" ? "only partly open" : "not open to the internet"}. Run \`${again}\` to finish the setup.`,
  ];
}

/** A mail server's `status`: mailcow's release, its containers and whether a newer one is out. */
export async function mailServerStatusLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  mail: MailServer,
  options: {
    services?: Pick<ProvisionServices, "remote" | "own"> | undefined;
    check?: (() => Promise<void>) | undefined;
    /** ` --env <name>` for the commands it names. */
    flag: string;
  },
): Promise<string[]> {
  const title = `Mail server: mailcow at https://${mail.hostname}, first mail domain ${mail.domain}`;
  if (plan.deployment.lastApplyAt === undefined || plan.deployment.destroyedAt !== undefined) {
    return [title];
  }
  let facts: Awaited<ReturnType<typeof readDeployedMailcow>>;
  try {
    await options.check?.();
    facts = await readDeployedMailcow(deps, plan, mail, options.services);
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    return [
      title,
      deps.redactor.redact(`  OpsCrew could not check whether it runs. ${errorText(error)}`),
    ];
  }
  const again = `opscrew provision${options.flag}`;
  if (!facts.installed) return [title, `  mailcow is not installed. Run \`${again}\`.`];
  if (facts.restoring !== undefined) {
    return [title, `  ${unfinishedRestoreText(facts.restoring, options.flag)}`];
  }
  const { down, starting } = unwellContainers(facts);
  const total = facts.containers.length;
  const latest = await latestMailcow(deps);
  const version = facts.version ?? "a release its web page does not name";
  return [
    title,
    `  Version: ${version}`,
    ...(latest !== undefined && facts.version !== undefined && newerMailcow(latest, facts.version)
      ? [
          `  mailcow ${latest} is out. Take a snapshot or a copy of the mail first, then run mailcow's own updater on the server: \`cd ${MAILCOW_DIR} && ./update.sh\`, as root.`,
        ]
      : []),
    down.length === 0
      ? `  Containers: ${total} of ${total} running${starting.length > 0 ? `; still starting: ${listText(starting)}` : ""}`
      : `  Containers: ${total - down.length} of ${total} running; not well: ${listText(down)}. Read their logs on the server: \`cd ${MAILCOW_DIR} && docker compose logs --tail 100 <name>\`.`,
    ...exposureLines(facts, again),
    ...(facts.savedPasswordChanged === true ? [`  ${savedPasswordText(deps.paths)}`] : []),
  ].map((line) => deps.redactor.redact(line));
}
