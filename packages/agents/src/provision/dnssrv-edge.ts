/**
 * An edge proxy in front of a domain in OpsCrew Managed DNS (#599), the parts of `opscrew
 * provision` after its infrastructure plan and records: the certificate the server gets through
 * the domain's DNS, and the certificate an edge issues only once the names point at it, which is
 * an infrastructure plan of its own with its own approval.
 */

import { planDnssrvAcmeTls, settleHostPlan } from "@opscrew/connector-ssh-host";
import {
  errorText,
  isUserFacingError,
  listText,
  OpsCrewError,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  ACME_DNS01_HOOK_SCRIPT,
  certificateLaterHosts,
  IMAGES,
  usesDnssrvOriginCertificate,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireDnssrvAcmeToken } from "../dnssrv/acme-token";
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

/** The certificate the plan's server renews through OpsCrew Managed DNS. */
const certificateOf = (plan: DeployPlan) =>
  usesDnssrvOriginCertificate(plan) && plan.dns.domain !== undefined
    ? { domain: plan.dns.domain, www: plan.dns.www }
    : undefined;

/** True when the server renews that certificate already, as recorded here. */
async function certificateInstalled(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan) {
  const [wanted, recorded] = [certificateOf(plan), await recordedCertificate(deps.paths)];
  return wanted?.domain === recorded?.domain && wanted?.www === recorded?.www;
}

const need = (plan: DeployPlan) =>
  `behind ${edgeProvider(plan.dns.edge ?? "").displayName}, which answers Let's Encrypt's HTTP check itself, the server gets its certificate through the domain's DNS, which needs`;

/**
 * Before anything is created: the ACME token the server's certificate needs, unless the server
 * renews it already.
 */
export async function preflightOriginCertificate(
  deps: Pick<PhaseDeps, "env" | "redactor" | "paths">,
  plan: DeployPlan,
  command: string,
): Promise<void> {
  const wanted = certificateOf(plan);
  if (wanted === undefined) return;
  const given = (deps.env.OPSCREW_DNSSRV_ACME_TOKEN?.trim() ?? "") !== "";
  if (!given && plan.deployment.lastApplyAt !== undefined) {
    if (await certificateInstalled(deps, plan)) return;
  }
  requireDnssrvAcmeToken(deps, wanted.domain, need(plan), command);
}

/**
 * The host plan of the server's certificate through OpsCrew Managed DNS: installed for an edge that
 * answers Let's Encrypt's HTTP check itself, removed once the plan doesn't need it. Without the
 * token in the environment the installed renewal stays as it is. Undefined with nothing to do.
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
      if (input.planOnly !== true) await recordCertificate(deps.paths, undefined);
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
  if (!deps.env.OPSCREW_DNSSRV_ACME_TOKEN?.trim() && (await certificateInstalled(deps, plan))) {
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
  const { edge } = plan.dns;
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
