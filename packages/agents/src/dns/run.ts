import { OpsCrewError, toPosixRelative } from "@opscrew/core";
import {
  type DeployPlan,
  readArtifact,
  readOptionalArtifact,
  webProcessOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readServedNames } from "../dnssrv/edge";
import { parseHostName } from "../domain/common";
import { insideDomain, recordRequirements } from "../domain/project";
import { commandFlags } from "../environments/choice";
import { requireNoMoveInProgress } from "../provision/guard";
import { requireOfferedRuntime } from "../provision/offered-runtime";
import { runPhaseFlow } from "../provision/run";
import type { ProvisionOptions, ProvisionResult } from "../provision/types";
import { hasDeployment, hidesServerAddress, writePlan } from "../shared";
import { withHostKey } from "../shared/host-keys";
import { refuseMailServer } from "../shared/mail-server";
import { refuseOnCloud } from "../shared/managed-cloud";

export interface DnsOptions extends ProvisionOptions {
  /** New or changed domain, for example `app.example.com`. Defaults to the plan's domain. */
  domain?: string;
}

/**
 * `opscrew dns`: puts the app behind a Cloudflare domain (proxied records, host-scoped TLS strict,
 * WAF probe rules, web ports limited to Cloudflare) by updating the plan's DNS settings and running
 * the same plan → policies → approval → apply flow as provisioning. Deploy secrets are only set
 * again when no server exists yet. Stops with `PHASE_PRECONDITION` before changing anything while
 * `opscrew retarget` is moving the deployment.
 */
export async function runDns(given: PhaseDeps, options: DnsOptions = {}): Promise<ProvisionResult> {
  const deps = await withHostKey(given, options.hostKey);
  const { domain: requested, ...rest } = options;
  let plan = await readArtifact("plan", deps.paths.files.plan);
  refuseMailServer(
    plan,
    "opscrew dns",
    "`opscrew provision` manages its DNS records with the server",
    `Run \`opscrew provision\`. When ${plan.mailServer?.domain} is not on Cloudflare yet, \`opscrew domain connect <domain>\`, with the domain that holds ${plan.mailServer?.domain}, moves it there first.`,
  );
  refuseOnCloud(
    plan,
    "change an app's domain with `opscrew dns`",
    `Set dns.domain (and dns.provider) in ${toPosixRelative(deps.paths.root, deps.paths.files.plan)}, then run \`opscrew provision${await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app)}\`: it shows the records and the certificate, and asks before it changes any.`,
  );
  if (webProcessOf(plan) === undefined) {
    const planPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "opscrew dns cannot add a domain to an app without a web process: there is no web site to point a domain at. Nothing was changed.",
      {
        hint: `If the app serves HTTP, replace app.healthCheck with app.port in ${planPath}, then run \`opscrew dns${flags}\` again.`,
      },
    );
  }
  requireNoMoveInProgress(plan);
  requireOfferedRuntime(plan, {
    command: "opscrew dns",
    flags: await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app),
  });
  const previews = plan.environment?.previews;
  if (previews !== undefined) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${deps.paths.environment} environment is a preview environment, which has no hostname of its own: its previews are at pr-<number>-<random>.${previews.domain}, under the proxied wildcard record \`opscrew provision${flags}\` manages. Nothing was changed.`,
      {
        hint: `To move the previews to another domain of their own, a Cloudflare zone used only for previews, set environment.previews.domain and dns.zone to it in ${toPosixRelative(deps.paths.root, deps.paths.files.plan)}, then run \`opscrew provision${flags}\`.`,
      },
    );
  }
  const raw = requested ?? plan.dns.domain;
  if (!raw?.trim()) {
    throw new OpsCrewError("INVALID_INPUT", "No domain to set up.", {
      hint: "Pass the hostname the app should use, for example `opscrew dns --domain app.example.com`.",
    });
  }
  const domain = parseHostName(raw, "app.example.com");
  // `opscrew dns` puts a domain on Cloudflare: it never moves one off OpsCrew Managed DNS (#187).
  if (plan.dns.provider === "dnssrv") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "opscrew dns puts the app behind a Cloudflare domain, and this app's domain is in OpsCrew Managed DNS (dns.provider: dnssrv), so OpsCrew did not change it. Nothing was changed.",
      {
        hint: 'To change the domain in OpsCrew Managed DNS, set dns.domain in opscrew/plan.yaml and run `opscrew provision`. To move it to Cloudflare, set dns.provider to "cloudflare" first.',
      },
    );
  }

  // A running deployment served on its address, or on a domain without the proxy: the address
  // may already be known, which the flow says once the proxy goes on.
  const addressWasPublic = hasDeployment(plan) && !hidesServerAddress(plan);
  const changed = plan.dns.provider !== "cloudflare" || plan.dns.domain !== domain;
  if (changed) {
    const { zone, registration, ...rest } = plan.dns;
    // A recorded registration (and its zone) stays only while the new name is inside the
    // registered domain; otherwise both would describe another domain.
    const keep = registration !== undefined && zone !== undefined && insideDomain(domain, zone);
    const dns = keep ? { ...rest, zone, registration } : rest;
    plan = {
      ...plan,
      updatedAt: deps.clock.now().toISOString(),
      dns: { ...dns, provider: "cloudflare", domain, proxied: true },
      security: { ...plan.security, httpAllowedFrom: "edge" },
    };
  }
  const updated = plan;
  const running = hasDeployment(plan);
  // Its names in OpsCrew Managed DNS, as this computer wrote them: Cloudflare isn't in front yet.
  const managedDns = (await readServedNames(deps.paths)) !== undefined;
  const switching = running && switchesRunningServer(plan, domain, changed || managedDns);

  /** Saves the plan change once the flow's checks passed (a stop leaves the files as they were). */
  const ready = async (): Promise<void> => {
    if (changed) {
      await writePlan(deps, deps.paths.files.plan, updated);
      deps.reporter.info(`The plan now serves the app at https://${domain} through Cloudflare.`);
      const requirements = await readOptionalArtifact(
        "requirements",
        deps.paths.files.requirements,
      );
      if (requirements) await recordRequirements(deps, requirements, domain);
    }
    if (switching) deps.reporter.warn(runningServerNote(domain, updated.app.name));
  };

  const approvalNotes = switching
    ? [`Warning: ${runningServerNote(domain, updated.app.name)}`]
    : [];
  return runPhaseFlow(
    deps,
    "dns",
    { ...rest, secrets: rest.secrets ?? !running },
    { approvalNotes, plan: updated, ready, addressWasPublic },
  );
}

/** The warning when the running server goes behind Cloudflare before the app's new site deploys. */
function runningServerNote(domain: string, app: string): string {
  return `The server is already running. Once this plan is applied, ports 80 and 443 accept only Cloudflare's addresses and ${domain} points at the server through Cloudflare, but the server keeps its current web configuration: the app is unreachable (by its domain and by the server's IP address) until the pull request with the app's new Caddy site file (opscrew/runtime/edge/sites/${app}.caddy) is merged and deployed.`;
}

/**
 * True when applying moves the running server behind Cloudflare (or to a new domain): this run
 * changed the domain, or the recorded URL is not yet the domain's (an earlier `--plan-only` run
 * changed it; without a domain no URL is recorded), or the last apply left the server open to
 * others than Cloudflare: the URL is recorded for a domain without Cloudflare too.
 */
function switchesRunningServer(plan: DeployPlan, domain: string, changed: boolean): boolean {
  if (!plan.dns.proxied || plan.security.httpAllowedFrom !== "edge") return false;
  const { url, webPortsOpenTo = "cloudflare" } = plan.deployment;
  return changed || url !== `https://${domain}` || webPortsOpenTo !== "cloudflare";
}
