/**
 * An edge proxy in front of a domain in OpsCrew Managed DNS (#599), the parts of `opscrew
 * provision` after its infrastructure plan and records: the certificate the server gets through
 * the domain's DNS, and the certificate an edge issues only once the names point at it, which is
 * an infrastructure plan of its own with its own approval. Before the infrastructure plan that
 * deletes an edge, its names go to the server.
 */

import {
  type AppTlsLook,
  planDnssrvAcmeTls,
  readAppTls,
  settleHostPlan,
} from "@opscrew/connector-ssh-host";
import type { ResourceChange } from "@opscrew/contracts";
import {
  errorText,
  isUserFacingError,
  listText,
  OpsCrewError,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import { EDGE_PROVIDERS, edgeProvider } from "@opscrew/edge-providers";
import {
  ACME_DNS01_HOOK_SCRIPT,
  certificateLaterHosts,
  IMAGES,
  usesCompactEdgeCidrs,
  usesDnssrvOriginCertificate,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireDnssrvAcmeToken } from "../dnssrv/acme-token";
import { DNSSRV_DEFAULT_URL, type DnssrvClient } from "../dnssrv/client";
import {
  committedInfrastructure,
  edgeHostnames,
  edgesDeleted,
  recordCertificate,
  recordClosedFor,
  recordedCertificate,
} from "../dnssrv/edge";
import { type LeftAtEdge, leftNote } from "../dnssrv/left";
import { type DnssrvRecordsOutcome, syncDnssrvRecords } from "../dnssrv/records";
import { approveAndApplyHostPlan, type HostPlanOutcome } from "../shared/host-plan";
import { lookupPublicAddresses, type PublicAddressLookup } from "../shared/public-dns";
import type { ServerAddress } from "../shared/server-record";
import { pollUntil } from "../shared/wait";
import type { NetworkServer } from "./network";
import { serverForNetwork } from "./servers";
import type { ProvisionPhase } from "./steps";
import type { ProvisionServices } from "./types";

/** How long provision waits for the names to resolve to the edge, and how often it looks. */
export const EDGE_NAMES_WAIT_MS = 10 * 60_000;
const EDGE_NAMES_INTERVAL_MS = 15_000;

/** The certificate the plan's server renews through OpsCrew Managed DNS. */
const certificateOf = (plan: DeployPlan) =>
  usesDnssrvOriginCertificate(plan) && plan.dns.domain !== undefined
    ? { domain: plan.dns.domain, www: plan.dns.www }
    : undefined;

/** The server's own answer about that renewal; undefined when it can't be asked. */
async function lookAtServer(
  server: () => Promise<NetworkServer>,
  plan: DeployPlan,
): Promise<AppTlsLook | undefined> {
  try {
    return await readAppTls((await server()).remote, plan.app.name);
  } catch {
    return undefined;
  }
}

/**
 * True when the server renews that certificate already. The server says so itself: it may have been
 * replaced, or set up, from another computer. This computer's record counts only while the server
 * can't be asked.
 */
async function certificateInstalled(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  server: () => Promise<NetworkServer>,
): Promise<boolean> {
  const wanted = certificateOf(plan);
  const look = await lookAtServer(server, plan);
  const found = look === undefined ? await recordedCertificate(deps.paths) : look.renews;
  return found !== undefined && wanted?.domain === found.domain && wanted.www === found.www;
}

/** The app's server as provision reaches it before its own steps have run. */
const cloudServer = (deps: PhaseDeps, plan: DeployPlan, services: ProvisionServices) => () =>
  serverForNetwork(
    deps,
    { plan, services, phase: "provision", ownRun: undefined, extraOwn: [] },
    APP_SERVER,
  );

const need = (plan: DeployPlan) =>
  `behind ${edgeProvider(plan.dns.edge ?? "").displayName}, which answers Let's Encrypt's HTTP check itself, the server gets its certificate through the domain's DNS, which needs`;

/**
 * Before anything is created: the ACME token the server's certificate needs, unless the server
 * renews it already.
 */
export async function preflightOriginCertificate(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  command: string,
): Promise<void> {
  const wanted = certificateOf(plan);
  if (wanted === undefined) return;
  const given = (deps.env.OPSCREW_DNSSRV_ACME_TOKEN?.trim() ?? "") !== "";
  if (!given && plan.deployment.lastApplyAt !== undefined) {
    if (await certificateInstalled(deps, plan, cloudServer(deps, plan, services))) return;
  }
  requireDnssrvAcmeToken(deps, wanted.domain, need(plan), command);
}

/**
 * Before an infrastructure plan that makes the app's server, or a new one in its place, is
 * approved: the token its certificate needs, since the old server's stays with that one.
 */
export function requireTokenForNewServer(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  plan: DeployPlan,
  command: string,
): void {
  const wanted = certificateOf(plan);
  if (wanted === undefined) return;
  requireDnssrvAcmeToken(
    deps,
    wanted.domain,
    `this plan makes a new server, which has no certificate yet; ${need(plan)}`,
    command,
  );
}

/** The edges of a domain in OpsCrew Managed DNS that `changes` delete, by name; "" for none. */
const leavingEdges = (plan: DeployPlan, changes: readonly ResourceChange[]): string =>
  plan.dns.provider !== "dnssrv" || plan.dns.domain === undefined
    ? ""
    : listText(edgesDeleted(changes, plan.dns.edge).map((id) => edgeProvider(id).displayName));

/** How long nobody reaches the app once its names leave the edge `leaving`. */
function outageNote(plan: DeployPlan, leaving: string): string {
  const until =
    plan.dns.edge === undefined
      ? "the deploy that follows this run has finished"
      : `they point at ${edgeProvider(plan.dns.edge).displayName} and the deploy that follows this run has finished`;
  return `The app is unreachable at ${listText(edgeHostnames(plan))} from the change of its names until ${until}: until then the server answers only requests from ${leaving}. Pick a quiet time, and merge the pull request right after this run.`;
}

/**
 * What the approval of the infrastructure plan says of an edge it deletes, or adds to an app that
 * people use (#599): when the app stops answering, and until when; and of the names an edit of the
 * plan leaves at the edge (`left`).
 */
export function edgeApprovalNotes(
  plan: DeployPlan,
  changes: readonly ResourceChange[],
  left?: LeftAtEdge,
): string[] {
  return [
    ...(left === undefined ? [] : [leftNote(left)]),
    ...managedEdgeNotes(plan, changes, left),
  ];
}

/** True when the app's names now have nothing to do with the ones at the edge that goes. */
const allLeft = (plan: DeployPlan, left: LeftAtEdge | undefined): boolean =>
  left?.whole === true && !edgeHostnames(plan).includes(`www.${left.domain}`);

function managedEdgeNotes(
  plan: DeployPlan,
  changes: readonly ResourceChange[],
  left: LeftAtEdge | undefined,
): string[] {
  if (plan.dns.provider !== "dnssrv" || plan.dns.domain === undefined) return [];
  const leaving = leavingEdges(plan, changes);
  if (leaving !== "" && allLeft(plan, left)) return [];
  if (leaving !== "") {
    return [
      `This plan deletes ${leaving}. Before that, OpsCrew points the names at the server through a records plan it shows next; if you refuse that one, nothing changes. ${outageNote(plan, leaving)}`,
    ];
  }
  const added = changes.some(
    ({ action, address }) => action === "create" && address.startsWith("module.edge."),
  );
  if (!added || plan.deployment.lastApplyAt === undefined || !usesCompactEdgeCidrs(plan)) return [];
  const { displayName } = edgeProvider(plan.dns.edge ?? "");
  return [
    `Once this plan is applied, the server takes web traffic from ${displayName} only, so nobody reaches the app at ${listText(edgeHostnames(plan))} until its names point at ${displayName} and the deploy that follows this run has finished. Pick a quiet time, approve the records plan that comes next, and merge the pull request right after this run.`,
  ];
}

/** What a stop before the records are written says of a server that takes the edge's traffic only. */
export function closedServerNote(plan: DeployPlan): string {
  if (plan.dns.edge === undefined || !usesCompactEdgeCidrs(plan)) return "";
  const { displayName } = edgeProvider(plan.dns.edge);
  return ` The server takes web traffic from ${displayName} only now, so nobody reaches the app until the names point at ${displayName} and the deploy that follows has finished.`;
}

/** The app as if no edge stood in front of it: its names at the server. */
export function withoutEdge(plan: DeployPlan): DeployPlan {
  const { edge: _edge, ...dns } = plan.dns;
  return { ...plan, dns: { ...dns, proxied: false } };
}

/**
 * Right before the approved infrastructure plan `changes` deletes an edge: points the app's names
 * at the server, through a records plan of its own, so none is left at an edge that is gone. A
 * refusal stops the run with the edge and the app as they were. Also notes that the server may
 * still renew a certificate for that edge, which this computer may not know. Undefined with no edge
 * to delete.
 */
export async function namesBeforeEdgeGoes(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    changes: readonly ResourceChange[];
    client: DnssrvClient;
    address: () => Promise<ServerAddress | undefined>;
    command: string;
    phase: ProvisionPhase;
    /** The app's server, asked whether it renews a certificate for the edge. */
    server: () => Promise<NetworkServer>;
    /** The names the plan leaves at that edge: with all of them left, none goes to the server. */
    left?: LeftAtEdge | undefined;
    planOnly?: boolean;
  },
): Promise<DnssrvRecordsOutcome | undefined> {
  const { plan, command } = input;
  const leaving = leavingEdges(plan, input.changes);
  if (leaving === "") return undefined;
  if (input.planOnly !== true) await noteCertificate(deps, plan, input.server);
  if (allLeft(plan, input.left)) return undefined;
  const address = await input.address();
  if (address === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew doesn't know the server's address, so it can't point the app's names at it before ${leaving} is deleted. Nothing was changed.`,
      {
        hint: `Put ${leaving} back in dns.edge and run \`${command}\`, which finds the server's address; then remove the edge again.`,
      },
    );
  }
  const outcome = await syncDnssrvRecords(deps, {
    client: input.client,
    plan: withoutEdge(plan),
    address,
    planOnly: input.planOnly === true,
    command,
    phase: input.phase,
    purpose: `Point the OpsCrew Managed DNS records of ${plan.app.name} at the server before ${leaving} is deleted`,
    notes: [outageNote(plan, leaving)],
    unchanged: `Nothing was changed: ${leaving} is still in front of the app, which keeps working.`,
  });
  if (input.planOnly !== true) await recordClosedFor(deps.paths, leaving);
  return outcome;
}

/** A stop of {@link namesBeforeEdgeGoes} after the records of the older `names` were deleted. */
export function afterOlderNames(error: unknown, names: readonly string[]): unknown {
  if (!(error instanceof OpsCrewError)) return error;
  const deleted = `Only the records of ${listText(names)} were deleted`;
  const message = error.message.replace(
    /Nothing(?: in OpsCrew Managed DNS)? was changed(?=[.:])/g,
    deleted,
  );
  return new OpsCrewError(
    error.code,
    message.includes(deleted) ? message : `${message} ${deleted}.`,
    { ...(error.hint === undefined ? {} : { hint: error.hint }), cause: error },
  );
}

/**
 * Records a certificate that the server renews for a leaving edge and that this computer doesn't
 * know of, so that {@link originCertificateStep} removes it: only what the server itself shows.
 */
async function noteCertificate(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  server: () => Promise<NetworkServer>,
): Promise<void> {
  if ((await recordedCertificate(deps.paths)) !== undefined) return;
  const look = await lookAtServer(server, plan);
  const { domain, www } = plan.dns;
  const found =
    look?.renews ?? (look?.left === true && domain !== undefined ? { domain, www } : undefined);
  if (found !== undefined) await recordCertificate(deps.paths, found);
}

/**
 * What every stop says after the app's names left an edge and before a run finished: `closed` is
 * the edge whose requests alone the server answers.
 */
export const unreachableNote = (closed: string, command: string): string =>
  `The app's names left ${closed}, and nobody reaches the app, because the server still answers only requests from ${closed}: run \`${command}\` again to finish, then merge its pull request, whose deploy opens the server.`;

/**
 * The host plan of the server's certificate through OpsCrew Managed DNS: installed for an edge that
 * answers Let's Encrypt's HTTP check itself, removed once the plan doesn't need it. Without the
 * token in the environment the renewal the server has stays as it is. Undefined with nothing to do.
 */
export async function originCertificateStep(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    server: () => Promise<NetworkServer>;
    command: string;
    phase: ProvisionPhase;
    planOnly?: boolean;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan, command, phase } = input;
  const app = plan.app.name;
  const wanted = certificateOf(plan);
  const planOnly = input.planOnly === true ? { planOnly: true } : {};
  if (wanted === undefined) {
    if ((await recordedCertificate(deps.paths)) === undefined) return undefined;
    const server = await input.server();
    const removal = await settleHostPlan(
      server.remote,
      planDnssrvAcmeTls({ names: "app", app, remove: true }),
      { rootImage: IMAGES.caddy.ref },
    );
    if (!removal.steps.some(({ state }) => state === "change")) {
      // Its files stay while the deployed site still uses them; the record brings a later run back.
      const look = await lookAtServer(async () => server, plan);
      if (input.planOnly !== true && look?.left === false) {
        await recordCertificate(deps.paths, undefined);
      }
      return undefined;
    }
    return approveAndApplyHostPlan(deps, {
      plan: removal,
      remote: server.remote,
      apply: server.apply,
      verifyLogin: server.verifyLogin,
      title: `Remove the renewal of ${app}'s certificate through OpsCrew Managed DNS from the server`,
      server: "the server",
      planOf: "the server",
      upToDate: "The server renews no certificate through OpsCrew Managed DNS.",
      command,
      phase,
      ...planOnly,
      intro: [
        "The app's site gets its certificate another way now. The certificate's files stay until the deploy has changed the site; the provision after it removes them. Revoke the ACME token in the OpsCrew dashboard.",
      ],
      secrets: async () => ({}),
      applying: "Removing the certificate's renewal and its token from the server",
    });
  }
  if (
    !deps.env.OPSCREW_DNSSRV_ACME_TOKEN?.trim() &&
    (await certificateInstalled(deps, plan, input.server))
  ) {
    if (input.planOnly !== true) await recordCertificate(deps.paths, wanted);
    deps.reporter.info(
      "The server keeps renewing its certificate through OpsCrew Managed DNS; OPSCREW_DNSSRV_ACME_TOKEN is not set, so OpsCrew didn't check that setup.",
    );
    return undefined;
  }
  const token = requireDnssrvAcmeToken(deps, wanted.domain, need(plan), command);
  const acmeEmail = deps.env.OPSCREW_ACME_EMAIL?.trim() || undefined;
  const server = await input.server();
  const names = listText(edgeHostnames(plan));
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: await settleHostPlan(
      server.remote,
      planDnssrvAcmeTls({
        names: "app",
        app,
        domain: wanted.domain,
        www: wanted.www,
        dnssrvUrl: deps.env.OPSCREW_DNSSRV_URL?.trim() || DNSSRV_DEFAULT_URL,
        ...(acmeEmail === undefined ? {} : { acmeEmail }),
        tokenSha256: sha256Hex(token),
        hookScript: ACME_DNS01_HOOK_SCRIPT,
      }),
      { rootImage: IMAGES.caddy.ref },
    ),
    remote: server.remote,
    apply: server.apply,
    verifyLogin: server.verifyLogin,
    title: `Get the server's certificate for ${names} through OpsCrew Managed DNS`,
    server: "the server",
    planOf: "the server",
    upToDate: `The server renews its certificate for ${names} through OpsCrew Managed DNS already.`,
    command,
    phase,
    ...planOnly,
    intro: [
      `${edgeProvider(plan.dns.edge ?? "").displayName} connects to the server over HTTPS and checks its certificate. The server gets and renews it from Let's Encrypt by a TXT record at _acme-challenge.${wanted.domain}.`,
      "OPSCREW_DNSSRV_ACME_TOKEN, which can write only that record, is kept on the server in a file only root can read. It never goes to GitHub Actions or into the app's containers.",
    ],
    secrets: async () => ({ dnssrvAcmeToken: token }),
    applying: `Getting the server's certificate for ${names}`,
  });
  if (input.planOnly !== true) await recordCertificate(deps.paths, wanted);
  return outcome;
}

/**
 * `opscrew rotate dnssrv-acme`: puts the new token from `OPSCREW_DNSSRV_ACME_TOKEN` on the server
 * through the host plan of its certificate, whose hash names the new token's SHA-256.
 */
export async function replaceOriginCertificateToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  command: string,
): Promise<void> {
  const phase = "provision";
  await originCertificateStep(deps, {
    plan,
    server: cloudServer(deps, plan, services),
    command,
    phase,
  });
}

/**
 * The edge that proxied the app's names in the infrastructure as last committed, or as it is on
 * disk without a commit: a run that only planned has written the files already.
 */
export async function deployedEdge(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
): Promise<string | undefined> {
  const { lastApplyAt, destroyedAt } = plan.deployment;
  if (lastApplyAt === undefined || destroyedAt !== undefined) return undefined;
  const { main, values } = await committedInfrastructure(deps, plan);
  // DNS only: the edge's module is there, and no visitor goes through it.
  if (/"[a-z]+_proxied": false/.test(values ?? "")) return undefined;
  const module = /module "edge" \{\s+source = "\.\.\/modules\/([a-z0-9-]+)"/.exec(main ?? "")?.[1];
  // Some edges have no module of their own: without one in the file there is no edge.
  if (module === undefined) return undefined;
  return EDGE_PROVIDERS.find(({ terraform }) => terraform.module?.name === module)?.id;
}

/**
 * `plan` with only the names that still count in `deployment.edgeNames`: none after a teardown,
 * without the edge or behind another one, whose certificates went with it, and no hostname the
 * plan doesn't serve any more.
 */
export function withServedEdgeNames(plan: DeployPlan): DeployPlan {
  const { edgeNames, ...deployment } = plan.deployment;
  if (edgeNames === undefined) return plan;
  const later = certificateLaterHosts(plan);
  const served = plan.dns.provider === "dnssrv" && edgeNames.edge === plan.dns.edge;
  const hostnames = served
    ? edgeNames.hostnames.filter(
        (host) => edgeHostnames(plan).includes(host) && !later.includes(host),
      )
    : [];
  return {
    ...plan,
    deployment:
      hostnames.length === 0
        ? deployment
        : { ...deployment, edgeNames: { ...edgeNames, hostnames } },
  };
}

/** `plan` after an apply (or with nothing to apply): the certificates it asked for are applied. */
export function withAppliedEdgeNames(plan: DeployPlan, now: string): DeployPlan {
  const { edgeNames } = plan.deployment;
  if (edgeNames === undefined || edgeNames.at !== undefined) return plan;
  return {
    ...plan,
    deployment: { ...plan.deployment, edgeNames: { ...edgeNames, at: now } },
  };
}

/** True once every host has public addresses and none of them is the server's. */
async function resolvesToEdge(
  lookup: (host: string) => Promise<PublicAddressLookup>,
  hosts: readonly string[],
  server: ServerAddress | undefined,
): Promise<true | undefined> {
  const ours = [server?.ipv4, server?.ipv6];
  for (const host of hosts) {
    const found = await lookup(host);
    if (found.state !== "found") return undefined;
    const addresses = [...(found.ipv4 ?? []), ...(found.ipv6 ?? [])];
    if (addresses.length === 0 || addresses.some((address) => ours.includes(address))) {
      return undefined;
    }
  }
  return true;
}

/** The stop of {@link requireOnlyEdge}: the rest of the run goes on without the second plan. */
class SecondPlanStopped extends OpsCrewError {}

/**
 * The second infrastructure plan may only create and update the edge's own resources: anything
 * else, or a deletion, belongs in a run's first plan, which looks at the servers, the disks and the
 * other apps before it is approved.
 */
export function requireOnlyEdge(changes: readonly ResourceChange[], command: string): void {
  const others = changes.filter(
    ({ action, address }) =>
      action === "delete" || action === "replace" || !address.startsWith("module.edge."),
  );
  if (others.length === 0) return;
  throw new SecondPlanStopped(
    "PHASE_PRECONDITION",
    `the plan for the certificate would also change something else (${listText(others.map(({ action, address }) => `${action} ${address}`))}), so OpsCrew did not ask for its approval.`,
    { hint: `Run \`${command}\` again.` },
  );
}

/**
 * The certificates of the names that point at the edge since this run (Bunny.net's): waits, up to
 * {@link EDGE_NAMES_WAIT_MS}, until they resolve to it, then `apply` makes and applies a second
 * infrastructure plan with its own hash and approval. `save` records the names first, so a run that
 * stops between the two goes on there: the next infrastructure plan asks for the certificates.
 * What can't be done now is a warning, and the rest of the run goes on.
 */
export async function edgeCertificateStep(
  deps: Pick<PhaseDeps, "reporter" | "fetch" | "clock" | "redactor">,
  input: {
    plan: DeployPlan;
    address: ServerAddress | undefined;
    services: Pick<ProvisionServices, "sleep" | "now" | "resolveName">;
    command: string;
    /** When resolvers have let go of what this run replaced (`services.now`); unset: nothing. */
    settledAt?: number;
    /** Changes the run's plan and saves it; the plan as it is then. */
    save: (change: (plan: DeployPlan) => DeployPlan) => Promise<DeployPlan>;
    /** Makes and applies the infrastructure plan of `plan`, recording its approval in the run's. */
    apply: (plan: DeployPlan, notes: readonly string[]) => Promise<unknown>;
  },
): Promise<void> {
  const { plan, services, command } = input;
  const later = certificateLaterHosts(plan);
  const { edge } = plan.dns;
  if (later.length === 0 || edge === undefined) return;
  const { displayName } = edgeProvider(edge);
  const hosts = listText(later);
  const notReady = `HTTPS isn't ready yet at ${displayName} for ${hosts}`;
  deps.reporter.step(
    `Waiting until ${hosts} resolves to ${displayName}, which issues the certificate only then (up to 10 minutes)`,
  );
  // An answer from before, such as another edge's address, would pass for this edge's.
  const now = services.now ?? Date.now;
  const old = (input.settledAt ?? 0) - now();
  if (old > 0) {
    deps.reporter.info(
      `Resolvers may answer with the old records for up to ${Math.ceil(old / 60_000)} more minutes; OpsCrew looks after that.`,
    );
    await (services.sleep ?? realSleep)(old);
  }
  const lookup =
    services.resolveName ?? ((host: string) => lookupPublicAddresses(deps.fetch, host));
  const pointed = await pollUntil(() => resolvesToEdge(lookup, later, input.address), {
    timeoutMs: EDGE_NAMES_WAIT_MS,
    intervalMs: EDGE_NAMES_INTERVAL_MS,
    sleep: services.sleep ?? realSleep,
    ...(services.now === undefined ? {} : { now: services.now }),
  });
  if (pointed === undefined) {
    deps.reporter.warn(
      `${notReady}: after 10 minutes a public resolver doesn't answer with ${displayName}'s addresses. Check in the OpsCrew dashboard that the zone is active, then run \`${command}\` again: it goes on with the certificate.`,
    );
    return;
  }
  const asked = await input.save((current) => ({
    ...current,
    deployment: { ...current.deployment, edgeNames: { edge, hostnames: edgeHostnames(plan) } },
  }));
  try {
    await input.apply(asked, [
      `${hosts} now points at ${displayName}: this plan asks it for the certificate and turns HTTPS on there (plan 2 of 2).`,
    ]);
  } catch (error) {
    if (
      !(error instanceof SecondPlanStopped) &&
      (!(error instanceof OpsCrewError) ||
        !isUserFacingError(error) ||
        !["APPROVAL_REFUSED", "ENGINE_FAILED"].includes(error.code))
    ) {
      throw error;
    }
    deps.reporter.warn(
      deps.redactor.redact(
        `${notReady}: ${errorText(error)} Run \`${command}\` again: its infrastructure plan asks for the certificate.`,
      ),
    );
    return;
  }
  await input.save((current) => withAppliedEdgeNames(current, deps.clock.now().toISOString()));
  deps.reporter.success(`${displayName} has the certificate of ${hosts}: HTTPS works there.`);
}
