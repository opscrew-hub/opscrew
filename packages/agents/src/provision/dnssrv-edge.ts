/**
 * A third-party edge proxy in front of an app (#599, #607), the parts of `opscrew provision` after
 * its infrastructure plan and records: the certificate the server gets through the domain's DNS,
 * and the certificate an edge issues only once the names point at it, which is an infrastructure
 * plan of its own with its own approval.
 */

import { join } from "node:path";
import { planDnssrvAcmeTls, settleHostPlan } from "@opscrew/connector-ssh-host";
import {
  errorText,
  isUserFacingError,
  listText,
  OpsCrewError,
  readTextIfExists,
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
  usesDns01OriginCertificate,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireDnssrvAcmeToken, requireProviderAcmeToken } from "../dnssrv/acme-token";
import { DNSSRV_DEFAULT_URL } from "../dnssrv/client";
import { edgeHostnames, recordCertificate, recordedCertificate } from "../dnssrv/edge";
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

/** True when the server renews that certificate already, as recorded here. */
async function certificateInstalled(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan) {
  const [wanted, recorded] = [certificateOf(plan), await recordedCertificate(deps.paths)];
  return (
    wanted?.domain === recorded?.domain &&
    wanted?.www === recorded?.www &&
    wanted?.dns === recorded?.dns
  );
}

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
): string {
  const { domain = "", provider } = plan.dns;
  if (provider === "dnssrv") return requireDnssrvAcmeToken(deps, domain, need(plan), command);
  return requireProviderAcmeToken(deps, {
    id: provider,
    zone: zone?.name ?? plan.dns.zone ?? domain,
    need: need(plan),
    command,
  });
}

/**
 * Before anything is created: a way for the server to get the certificate its edge checks (#607),
 * and the token that needs, unless the server renews it already. An app that is deployed already
 * keeps running as it did, so there the missing way is a warning.
 */
export async function preflightOriginCertificate(
  deps: Pick<PhaseDeps, "env" | "redactor" | "paths" | "reporter">,
  plan: DeployPlan,
  zone: EdgeZone | undefined,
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
    if (deployed) {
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
  if (!given && deployed && (await certificateInstalled(deps, plan))) return;
  requireToken(deps, plan, zone, command);
}

/**
 * The host plan of the server's certificate through the domain's DNS: installed for an edge that
 * answers Let's Encrypt's HTTP check itself, removed once the plan doesn't need it. Without the
 * token in the environment the installed renewal stays as it is. Undefined with nothing to do.
 */
export async function originCertificateStep(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    /** The domain's zone, when its DNS isn't OpsCrew Managed DNS. */
    zone?: EdgeZone | undefined;
    server: () => Promise<NetworkServer>;
    command: string;
    phase: ProvisionPhase;
    planOnly?: boolean;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan, zone, command, phase } = input;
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
      if (input.planOnly !== true) await recordCertificate(deps.paths, undefined);
      return undefined;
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
  if (!deps.env[variable]?.trim() && (await certificateInstalled(deps, plan))) {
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
      `${variable}${elsewhere === undefined ? ", which can write only that record," : ""} is kept on the server in a file only root can read. It never goes to GitHub Actions or into the app's containers.${elsewhere === undefined ? "" : ` ${elsewhere.reach} When it expires, set a new one and run \`opscrew provision\`.`}`,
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
    server: () =>
      serverForNetwork(
        deps,
        { plan, services, phase, ownRun: undefined, extraOwn: [] },
        APP_SERVER,
      ),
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
  const mainFile = rootMainFile(plan);
  const read = async (path: string) => {
    const { root } = deps.paths;
    const shown = await deps.runner
      .run("git", ["show", `HEAD:${path}`], { cwd: root })
      .catch(() => undefined);
    return shown?.exitCode === 0 ? shown.stdout : await readTextIfExists(join(root, path));
  };
  const [main, values] = [
    await read(mainFile),
    await read(mainFile.replace(/main\.tf$/, "terraform.tfvars.json")),
  ];
  // DNS only: the edge's module is there, and no visitor goes through it.
  if (/"[a-z]+_proxied": false/.test(values ?? "")) return undefined;
  const module = /module "edge" \{\s+source = "\.\.\/modules\/([a-z0-9-]+)"/.exec(main ?? "")?.[1];
  return EDGE_PROVIDERS.find(({ terraform }) => terraform.module?.name === module)?.id;
}

/**
 * What the infrastructure approval says when an app leaves an edge that proves itself with a header
 * (#607): the server serves the site only to that edge, behind Gcore with a certificate it signed
 * itself, until the deploy that follows. Undefined when the next edge gets through all the same.
 */
export function leavesEdgeNote(plan: DeployPlan, before: string | undefined): string | undefined {
  const now = proxyingEdge(plan);
  if (before === undefined || now === before) return undefined;
  const { capabilities: left, displayName } = edgeProvider(before);
  if (left.originAuth !== "shared-header") return undefined;
  const next = now === undefined ? undefined : edgeProvider(now).capabilities;
  if (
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
      !(error instanceof OpsCrewError) ||
      !isUserFacingError(error) ||
      !["APPROVAL_REFUSED", "ENGINE_FAILED"].includes(error.code)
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
