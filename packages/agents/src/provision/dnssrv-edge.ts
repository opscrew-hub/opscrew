/**
 * A third-party edge proxy in front of an app (#599, #607), the parts of `opscrew provision` after
 * its infrastructure plan and records: the certificate the server gets through the domain's DNS,
 * and the certificate an edge issues only once the names point at it, which is an infrastructure
 * plan of its own with its own approval. Before the infrastructure plan that deletes an edge, the
 * names in OpsCrew Managed DNS go to the server.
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
  acmeDns01ProviderHook,
  certificateLaterHosts,
  edgeCertificateNeedsDns,
  IMAGES,
  lacksOriginCertificate,
  proxyingEdge,
  rootMainFile,
  usesCompactEdgeCidrs,
  usesDns01OriginCertificate,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireDnssrvAcmeToken, requireProviderAcmeToken } from "../dnssrv/acme-token";
import { DNSSRV_DEFAULT_URL, type DnssrvClient } from "../dnssrv/client";
import {
  committedFile,
  committedInfrastructure,
  edgeHostnames,
  edgesDeleted,
  readServedNames,
  recordCertificate,
  recordClosedFor,
  recordedCertificate,
} from "../dnssrv/edge";
import { type LeftAtEdge, leftNote } from "../dnssrv/left";
import { type DnssrvRecordsOutcome, syncDnssrvRecords } from "../dnssrv/records";
import { approveAndApplyHostPlan, type HostPlanOutcome } from "../shared/host-plan";
import { lookupPublicAddresses, type PublicAddressLookup } from "../shared/public-dns";
import { committableUrl, serverAddress } from "../shared/server-address";
import type { ServerAddress } from "../shared/server-record";
import { pollUntil } from "../shared/wait";
import type { NetworkServer } from "./network";
import { follows } from "./plan-steps";
import { serverForNetwork } from "./servers";
import type { ProvisionPhase } from "./steps";
import type { LaterPlan, ProvisionServices } from "./types";

/** How long provision waits for the names to resolve to the edge, and how often it looks. */
export const EDGE_NAMES_WAIT_MS = 10 * 60_000;
const EDGE_NAMES_INTERVAL_MS = 15_000;

/** The zone of the domain at a DNS provider, as provision looked it up. */
export interface EdgeZone {
  id: number;
  name: string;
}

/** The certificate the plan's server renews through the domain's DNS (`dns`: not Managed DNS). */
function certificateOf(plan: DeployPlan) {
  const { domain, www, provider } = plan.dns;
  if (!usesDns01OriginCertificate(plan) || domain === undefined) return undefined;
  return { domain, www, ...(provider === "dnssrv" ? {} : { dns: provider }) };
}

/** Who has the domain's DNS, as the texts name it. */
const dnsName = (plan: DeployPlan) =>
  plan.dns.provider === "dnssrv"
    ? "OpsCrew Managed DNS"
    : edgeProvider(plan.dns.provider).displayName;

/** The edge in front of the plan's domain, as the texts name it. */
const edgeName = (plan: DeployPlan) => edgeProvider(proxyingEdge(plan) ?? "").displayName;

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
export async function certificateInstalled(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  server: () => Promise<NetworkServer>,
): Promise<boolean> {
  const wanted = certificateOf(plan);
  const look = await lookAtServer(server, plan);
  const found = look === undefined ? await recordedCertificate(deps.paths) : look.renews;
  return (
    found !== undefined &&
    wanted?.domain === found.domain &&
    wanted.www === found.www &&
    wanted.dns === found.dns
  );
}

/** True behind an edge that has the server get its certificate through the domain's DNS. */
function renewsBehind(edge: string): boolean {
  const { originAuth, originCertificate } = edgeProvider(edge).capabilities;
  return originAuth === "shared-header" && originCertificate !== "any";
}

/** The app's server as provision reaches it before its own steps have run. */
const cloudServer = (deps: PhaseDeps, plan: DeployPlan, services: ProvisionServices) => () =>
  serverForNetwork(
    deps,
    { plan, services, phase: "provision", ownRun: undefined, extraOwn: [] },
    APP_SERVER,
  );

const need = (plan: DeployPlan) =>
  `behind ${edgeName(plan)}, which answers Let's Encrypt's HTTP check itself, the server gets its certificate through the domain's DNS, which needs`;

/** The environment variable of the token the server's certificate needs. */
const tokenVariable = (plan: DeployPlan) =>
  plan.dns.provider === "dnssrv"
    ? "OPSCREW_DNSSRV_ACME_TOKEN"
    : (edgeProvider(plan.dns.provider).acmeDns01?.envVar ?? "");

function requireToken(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  plan: DeployPlan,
  zone: EdgeZone | undefined,
  command: string,
  because = need(plan),
): string {
  const { domain = "", provider } = plan.dns;
  if (provider === "dnssrv") return requireDnssrvAcmeToken(deps, domain, because, command);
  return requireProviderAcmeToken(deps, {
    id: provider,
    zone: zone?.name ?? plan.dns.zone ?? domain,
    need: because,
    command,
  });
}

/**
 * Before anything is created: a way for the server to get the certificate its edge checks (#607),
 * and the token that needs, unless the server renews it already. An app that ran behind that edge
 * already keeps running as it did, so there the missing way is a warning.
 */
export async function preflightOriginCertificate(
  deps: PhaseDeps,
  plan: DeployPlan,
  zone: EdgeZone | undefined,
  services: ProvisionServices,
  command: string,
): Promise<void> {
  const deployed =
    plan.deployment.lastApplyAt !== undefined && plan.deployment.destroyedAt === undefined;
  if (lacksOriginCertificate(plan)) {
    const edge = edgeName(plan);
    const problem = `${edge} connects to the server only when it has a publicly trusted certificate, and OpsCrew can't get one for ${plan.dns.domain} there: ${edge} answers Let's Encrypt's HTTP check itself, and with dns.provider "none" OpsCrew can't write the domain's DNS.`;
    const hosts = EDGE_PROVIDERS.filter(({ acmeDns01 }) => acmeDns01 !== undefined).map(
      ({ id, displayName }) => `${displayName} (dns.provider "${id}")`,
    );
    const fix = `Move the domain's DNS to ${[...hosts, 'OpsCrew Managed DNS (dns.provider "dnssrv")'].join(", ").replace(/, ([^,]*)$/, " or $1")}, or use another edge.`;
    if ((await deployedEdge(deps, plan)) === proxyingEdge(plan)) {
      deps.reporter.warn(
        `${problem} Once the server's certificate ends, visitors get an error. ${fix}`,
      );
      return;
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${problem} Visitors would get an error. Nothing was changed.`,
      { hint: `${fix} Then run \`${command}\` again.` },
    );
  }
  if (certificateOf(plan) === undefined) return;
  const given = (deps.env[tokenVariable(plan)]?.trim() ?? "") !== "";
  if (!given && deployed) {
    if (await certificateInstalled(deps, plan, cloudServer(deps, plan, services))) return;
  }
  requireToken(deps, plan, zone, command);
}

/**
 * Before an infrastructure plan that makes the app's server, or a new one in its place, is
 * approved: the token its certificate needs, since the old server's stays with that one.
 */
export function requireTokenForNewServer(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  plan: DeployPlan,
  zone: EdgeZone | undefined,
  command: string,
): void {
  if (certificateOf(plan) === undefined) return;
  requireToken(
    deps,
    plan,
    zone,
    command,
    `this plan makes a new server, which has no certificate yet; ${need(plan)}`,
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

/** An app that people use, and an edge in front of it that wasn't there `before`. */
const movesBehind = (plan: DeployPlan, before: string | undefined): string | undefined => {
  const { lastApplyAt, destroyedAt } = plan.deployment;
  const edge = proxyingEdge(plan);
  return lastApplyAt === undefined || destroyedAt !== undefined || edge === before
    ? undefined
    : edge;
};

/**
 * What the approval that puts an edge in front of an app people use says (#607): from when to when
 * its visitors get an error. With OpsCrew Managed DNS the names move by a records plan of their
 * own, which says it.
 */
export function newEdgeNotes(plan: DeployPlan, before?: string): string[] {
  const edge = movesBehind(plan, before);
  if (edge === undefined || plan.dns.provider === "dnssrv") return [];
  const { displayName, terraform } = edgeProvider(edge);
  const names = listText(edgeHostnames(plan));
  const pick = "Pick a quiet time";
  if (terraform.root?.edgeDnsOutputs?.tlsValidationRecords !== undefined) {
    const closed = usesCompactEdgeCidrs(plan)
      ? ` From this plan on the server takes web traffic from ${displayName} only.`
      : "";
    return [
      `This plan points ${names} at ${displayName}, which issues the certificate for visitors only once it sees its record in the domain's DNS: usually some minutes later, sometimes up to an hour.${closed} Visitors get an error until the certificate is there and the deploy that follows this run has finished. ${pick}, and merge the pull request right after this run.`,
    ];
  }
  const moves =
    plan.dns.provider === "none"
      ? `Once you point ${names} at ${displayName} at your DNS provider`
      : `Once this plan points ${names} at ${displayName}`;
  const next = edgeCertificateNeedsDns(plan)
    ? " and you have approved the second infrastructure plan, which asks for it and comes later in this run"
    : "";
  return [
    `${moves}, HTTPS fails for its visitors until ${displayName} has its certificate for them, which it gets only for a name that points at it${next}: usually some minutes, up to about half an hour. ${pick}${next === "" ? "" : " and stay until the end of the run"}.`,
  ];
}

/**
 * True when the server of an app people use can get its certificate by DNS-01 before the names move
 * to the new edge (#607): a failure then stops the run while the app still works as it did. That
 * takes a domain whose DNS is at the plan's provider already, and no record of the edge `before` at
 * the name of the check. Else the certificate follows the infrastructure plan.
 */
export async function certificateFirst(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
  before: string | undefined,
): Promise<boolean> {
  if (!usesDns01OriginCertificate(plan) || movesBehind(plan, before) === undefined) return false;
  if (
    before !== undefined &&
    edgeProvider(before).terraform.root?.edgeDnsOutputs?.tlsValidationRecords !== undefined
  ) {
    return false;
  }
  if (plan.dns.provider === "dnssrv") return true;
  const module = edgeProvider(plan.dns.provider).terraform.module?.name;
  const main = await committedFile(deps, rootMainFile(plan));
  return module !== undefined && main?.includes(`../modules/${module}"`) === true;
}

/** What a stop of {@link certificateFirst}'s host plan adds: nothing has moved yet. */
export const beforeNamesNote = (plan: DeployPlan): string =>
  `The names of ${plan.app.name} still point where they did, and the app keeps working.`;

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
    /** Where the app's names pointed before ({@link syncDnssrvRecords}). */
    ours?: readonly string[];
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
    ...(input.ours === undefined ? {} : { ours: input.ours }),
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

/**
 * A stop of the infrastructure plan after the server got its certificate for a new edge, which
 * comes before that plan's approval.
 */
export function afterCertificate(error: unknown): unknown {
  if (!(error instanceof OpsCrewError)) return error;
  const message = error.message.replace(/Nothing was changed/g, "Nothing else was changed");
  if (message !== error.message) {
    error.message = `${message} The server's new certificate and its daily renewal are on the server already, and the next run goes on with them.`;
  }
  return error;
}

/**
 * The URL the plan records as deployed: `output`, the infrastructure's, when it names a domain.
 * With the names in OpsCrew Managed DNS at the server's own address the infrastructure knows only
 * that address, so the domain is the plan's; also once the DNS moved elsewhere, while the server
 * still serves the names OpsCrew wrote. It tells every computer which name is this app's.
 */
export async function deployedUrl(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  output: string | undefined,
): Promise<string | undefined> {
  const url = committableUrl(output);
  const { domain, provider } = plan.dns;
  if (url !== undefined || domain === undefined || plan.environment?.previews !== undefined) {
    return url ?? (output === undefined ? plan.deployment.url : undefined);
  }
  const names = await readServedNames(deps.paths);
  if (provider === "dnssrv" || names?.domain === domain) return `https://${domain}`;
  return output === undefined ? plan.deployment.url : undefined;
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
 * The host plan of the server's certificate through the domain's DNS: installed for an edge that
 * answers Let's Encrypt's HTTP check itself, removed once the plan doesn't need it. Without the
 * token in the environment the renewal the server has stays as it is. Undefined with nothing to do.
 */
export async function originCertificateStep(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    /** The domain's zone, when its DNS isn't OpsCrew Managed DNS. */
    zone?: EdgeZone | undefined;
    /** The edge before this run: the server may renew a certificate this computer has no record of. */
    before?: string | undefined;
    server: () => Promise<NetworkServer>;
    command: string;
    phase: ProvisionPhase | "retarget";
    planOnly?: boolean;
    /** With `planOnly`: told what follows this plan (`ProvisionResult.later`). */
    later?: LaterPlan[];
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan, zone, command, phase } = input;
  const app = plan.app.name;
  const wanted = certificateOf(plan);
  const planOnly = input.planOnly === true ? { planOnly: true } : {};
  if (
    input.planOnly === true &&
    isCloudTarget(plan.target) &&
    (await serverAddress(deps, plan)) === undefined
  ) {
    if (wanted !== undefined) {
      follows(deps, input.later, {
        plan: "the host plan for the server's certificate",
        why: "The host plan for the server's certificate follows once the server exists: the run that creates it shows the plan and asks for its approval separately.",
      });
    }
    return undefined;
  }
  if (wanted === undefined) {
    if ((await recordedCertificate(deps.paths)) === undefined) {
      const { domain, www } = plan.dns;
      const leaves =
        input.before !== undefined &&
        input.before !== proxyingEdge(plan) &&
        renewsBehind(input.before);
      if (!leaves || domain === undefined) return undefined;
      if (input.planOnly !== true) await recordCertificate(deps.paths, { domain, www });
    }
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
    if (input.planOnly === true) {
      follows(deps, input.later, {
        plan: "the host plan that removes the old certificate's files",
        why: "The certificate's files follow in a host plan of their own once a deploy has changed the site.",
        when: "if the app's site still uses them",
      });
    }
    return approveAndApplyHostPlan(deps, {
      plan: removal,
      remote: server.remote,
      apply: server.apply,
      verifyLogin: server.verifyLogin,
      title: `Remove the renewal of ${app}'s certificate through the domain's DNS from the server`,
      server: "the server",
      planOf: "the server",
      upToDate: "The server renews no certificate through the domain's DNS.",
      command,
      phase,
      ...planOnly,
      intro: [
        "The app's site gets its certificate another way now. The certificate's files stay until the deploy has changed the site; the provision after it removes them. Delete the token it used where you created it.",
      ],
      secrets: async () => ({}),
      applying: "Removing the certificate's renewal and its token from the server",
    });
  }
  const [variable, dns] = [tokenVariable(plan), dnsName(plan)];
  if (!deps.env[variable]?.trim() && (await certificateInstalled(deps, plan, input.server))) {
    if (input.planOnly !== true) await recordCertificate(deps.paths, wanted);
    deps.reporter.info(
      `The server keeps renewing its certificate through ${dns}; ${variable} is not set, so OpsCrew didn't check that setup.`,
    );
    return undefined;
  }
  const token = requireToken(deps, plan, zone, command);
  const provider = wanted.dns === undefined ? undefined : edgeProvider(wanted.dns);
  const elsewhere = provider?.acmeDns01;
  if (provider !== undefined && (zone === undefined || elsewhere === undefined)) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `${dns} did not say which zone has ${wanted.domain}.`,
      {
        hint: `Check the domain's zone at ${dns}, then run \`${command}\` again.`,
      },
    );
  }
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
        ...(acmeEmail === undefined ? {} : { acmeEmail }),
        tokenSha256: sha256Hex(token),
        ...(provider === undefined || elsewhere === undefined || zone === undefined
          ? {
              dnssrvUrl: deps.env.OPSCREW_DNSSRV_URL?.trim() || DNSSRV_DEFAULT_URL,
              hookScript: ACME_DNS01_HOOK_SCRIPT,
            }
          : {
              dns: { id: provider.id, displayName: dns, zone: zone.name, zoneId: zone.id },
              hookScript: acmeDns01ProviderHook(provider.id, dns, elsewhere),
            }),
      }),
      { rootImage: IMAGES.caddy.ref },
    ),
    remote: server.remote,
    apply: server.apply,
    verifyLogin: server.verifyLogin,
    title: `Get the server's certificate for ${names} through ${dns}`,
    server: "the server",
    planOf: "the server",
    upToDate: `The server renews its certificate for ${names} through ${dns} already.`,
    command,
    phase,
    ...planOnly,
    intro: [
      `${edgeName(plan)} connects to the server over HTTPS and checks its certificate. The server gets and renews it from Let's Encrypt by a TXT record at _acme-challenge.${wanted.domain}.`,
      `${variable}${elsewhere === undefined ? ", which can write only that record," : ""} is kept on the server in a file of root's; whoever holds the app's deploy key can become root there and read it. It never goes to GitHub Actions or into the app's containers.${elsewhere === undefined ? "" : ` ${elsewhere.reach} When it expires, set a new one and run \`opscrew provision\`.`}`,
    ],
    secrets: async () =>
      elsewhere === undefined ? { dnssrvAcmeToken: token } : { acmeDns01Token: token },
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
 * What the infrastructure approval says when an app leaves an edge that proves itself with a header
 * or, as Fastly, with a client certificate (#607): the server serves the site only to that edge,
 * behind Gcore with a certificate it signed itself, until the deploy that follows. Undefined when
 * the next edge gets through all the same.
 */
export function leavesEdgeNote(plan: DeployPlan, before: string | undefined): string | undefined {
  const now = proxyingEdge(plan);
  // With OpsCrew Managed DNS the names move by their own plan: `edgeApprovalNotes` says it.
  if (before === undefined || now === before || plan.dns.provider === "dnssrv") return undefined;
  const { capabilities: left, displayName } = edgeProvider(before);
  if (left.originAuth === "cloudflare-aop") return undefined;
  const next = now === undefined ? undefined : edgeProvider(now).capabilities;
  if (
    left.originAuth === "shared-header" &&
    next?.originAuth === "shared-header" &&
    (next.originCertificate === "any" || left.originCertificate !== "any")
  ) {
    return undefined;
  }
  return `${plan.dns.domain} moves away from ${displayName}. Until the next deploy the server serves the site only to ${displayName}${left.originCertificate === "any" ? ", with a certificate it signed itself" : ""}, so visitors get an error once this plan is applied: merge the pull request and let the deploy run right after.`;
}

/**
 * `plan` with only the names that still count in `deployment.edgeNames`: none after a teardown,
 * without the edge or behind another one, whose certificates went with it, and no hostname the
 * plan doesn't serve any more. Without OpsCrew Managed DNS an edge that issues certificates only
 * for names that point at it is recorded with none from its first provision on; an app that was
 * behind it already (`before`, {@link deployedEdge}) had them asked for at once and has no record.
 */
export function withServedEdgeNames(plan: DeployPlan, before: string | undefined): DeployPlan {
  const { edgeNames, ...deployment } = plan.deployment;
  const edge = proxyingEdge(plan);
  const recorded =
    edge !== undefined && plan.dns.provider !== "dnssrv" && edgeCertificateNeedsDns(plan);
  if (edgeNames === undefined && (!recorded || before === edge)) return plan;
  const later = certificateLaterHosts(plan);
  const hostnames =
    edgeNames !== undefined && edgeNames.edge === edge && edgeCertificateNeedsDns(plan)
      ? edgeNames.hostnames.filter(
          (host) => edgeHostnames(plan).includes(host) && !later.includes(host),
        )
      : [];
  if (hostnames.length > 0 && edgeNames !== undefined) {
    return { ...plan, deployment: { ...deployment, edgeNames: { ...edgeNames, hostnames } } };
  }
  return {
    ...plan,
    deployment: recorded ? { ...deployment, edgeNames: { edge, hostnames: [] } } : deployment,
  };
}

/** `plan` after an apply (or with nothing to apply): the certificates it asked for are applied. */
export function withAppliedEdgeNames(plan: DeployPlan, now: string): DeployPlan {
  const { edgeNames } = plan.deployment;
  if (edgeNames === undefined || edgeNames.at !== undefined || edgeNames.hostnames.length === 0) {
    return plan;
  }
  return {
    ...plan,
    deployment: { ...plan.deployment, edgeNames: { ...edgeNames, at: now } },
  };
}

/** What to look at when the names don't point at the edge, up to "then run ...". */
function recordsCheck(plan: DeployPlan, hosts: readonly string[]): string {
  const { provider } = plan.dns;
  if (provider === "dnssrv") return "Check in the OpsCrew dashboard that the zone is active";
  if (provider === "none") {
    return `Check that ${listText(hosts)} has a CNAME record for the edge's hostname at your DNS provider`;
  }
  return `Check that the domain's registrar has ${dnsName(plan)}'s name servers`;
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
  const edge = proxyingEdge(plan);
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
      `${notReady}: after 10 minutes a public resolver doesn't answer with ${displayName}'s addresses. ${recordsCheck(plan, later)}, then run \`${command}\` again: it goes on with the certificate.`,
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
