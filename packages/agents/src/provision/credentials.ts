import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CloudflareDnsRecord,
  cloudflareConnector,
  OPSCREW_MANAGED_COMMENT,
} from "@opscrew/connector-cloudflare";
import { type GitClient, githubConnector } from "@opscrew/connector-github";
import type { CredentialRequirement, VpsProviderId } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  addressUpdaterName,
  hasPreviewGate,
  kubernetesCloudflare,
  managesPortainerRecords,
  portainerHostname,
  portainerWebhookHostname,
  previewGateHostname,
  tunnelMode,
  usesTunnel,
} from "@opscrew/iac-templates";
import {
  cloudflareAccessAdminPortsOf,
  type DeployPlan,
  hasPublicAdminPorts,
  isKubernetesTarget,
  publicAdminPortsOf,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { cloudflareTokenHint } from "../domain/common";
import { UPDATER_RECORD_COMMENT } from "../home/records";
import {
  credentialsNotSet,
  type ProviderProfile,
  providerProfile,
  vpsConnector,
} from "../providers";
import {
  githubClientFromToken,
  githubCoordinates,
  readServerAddresses,
  serverAddress,
} from "../shared";
import {
  ownServerLogin,
  ownServerNotSetUp,
  readOwnServerRecord,
  requireOwnServerKey,
} from "../shared/own-server";
import { createdTarget } from "./created";
import type { CloudflareApi, GitHubApi, ProvisionServices } from "./types";
import { accessTokenPermissions, tunnelTokenPermissions } from "./zero-trust";

/** Cloudflare facts the render context needs. */
export interface CloudflareSetup {
  zoneId: string;
  zoneName: string;
  ipRanges?: { ipv4: string[]; ipv6: string[] };
  /**
   * The account that holds the zone: tunnels, Access and OpsCrew's shared Zero Trust pieces
   * belong to it.
   */
  accountId: string;
  /**
   * A/AAAA/CNAME records at the app's hostnames that OpsCrew did not create; only collected when
   * `setupCloudflare` runs with `foreignRecords: "report"` (otherwise they stop the run).
   */
  foreignRecords?: { type: string; name: string; content: string }[];
  /**
   * CAA records at the app's domain that OpsCrew did not create: left as they are, and reported
   * where OpsCrew publishes its own (FR-1431).
   */
  foreignCaa?: { name: string; content: string }[];
}

export interface GitHubSetup {
  api: GitHubApi;
  owner: string;
  repo: string;
  defaultBranch: string;
}

/** The stop when no `service` token was found, naming its variables and what it needs. */
export function missing(service: string, requirement: CredentialRequirement): OpsCrewError {
  return new OpsCrewError(
    "CREDENTIALS_MISSING",
    `No ${service} token found: set ${requirement.envVars.join(" or ")}.`,
    {
      hint: `${requirement.description} It needs: ${requirement.scopes.join(", ")}. Create one at ${requirement.createUrl}`,
    },
  );
}

/**
 * The stop when a provider whose credentials are a set (`tokenMode: all`) lacks some of them:
 * names the missing ones; the requirement's description says what they are and what they reach.
 */
function incomplete(
  profile: ProviderProfile,
  requirement: CredentialRequirement,
  env: PhaseDeps["env"],
): OpsCrewError {
  return new OpsCrewError("CREDENTIALS_MISSING", `${credentialsNotSet(profile, env)}.`, {
    hint: `${requirement.description} Create them at ${requirement.createUrl}`,
  });
}

/** What a token needs, in words: `the Read & Write permission` or `these scopes (…, …)`. */
export function neededScopes(requirement: Pick<CredentialRequirement, "scopes">): string {
  return requirement.scopes.length === 1
    ? `the ${requirement.scopes[0]} permission`
    : `these scopes (${requirement.scopes.join(", ")})`;
}

/**
 * The token was rejected. The connector's message often names the service and the scopes and
 * links the token page already; the message and hint add only what it does not say.
 */
function invalid(service: string, message: string, requirement: CredentialRequirement) {
  const brand = service.split(" ")[0] ?? service;
  const text = message.includes(brand) ? message : `${service}: ${message}`;
  const scopesSaid = requirement.scopes.every((scope) => message.includes(scope));
  const create = message.includes(requirement.createUrl)
    ? "Replace the token as described"
    : `Create a new one at ${requirement.createUrl}`;
  return new OpsCrewError("CREDENTIALS_INVALID", text, {
    hint: `${scopesSaid ? "" : `The token needs ${neededScopes(requirement)}. `}${create}, then try again.`,
  });
}

/** The token works, but the account cannot be used yet (locked, or its email is not verified). */
function accountBlocked(profile: ProviderProfile, message: string) {
  return new OpsCrewError(
    "CREDENTIALS_INVALID",
    `The ${profile.displayName} API token works, but the account cannot be used yet. ${message}`,
    {
      hint: `Resolve this on your ${profile.displayName} account page (${profile.accountUrl}), then try again.`,
    },
  );
}

/**
 * How OpsCrew reaches a server the user owns, for hints: never an API token, always the SSH login
 * from the interview and the host key.
 */
export const OWN_SERVER_CONNECT_HINT =
  "No API token is needed for your own server: OpsCrew connects over SSH with the login from `opscrew interview` (the server's address, SSH port, user, and your key file or `agent` for the SSH agent; never a password) and asks you to confirm the server's host key on the first connection (`--host-key SHA256:…` in scripts). Run `opscrew interview` to fix the login, then try again.";

/**
 * A server the user owns: its SSH login must be recorded (`.opscrew/server.json` → `own`) and its
 * key file on this computer. The connection and the host key are checked when OpsCrew connects. A
 * server OpsCrew creates (`plan`'s `target.created`) has no login until its first apply created it
 * and it answered SSH; its creator's credentials are checked before every engine run instead.
 */
async function checkOwnServer(
  deps: PhaseDeps,
  services: Pick<ProvisionServices, "provider" | "own">,
  plan?: Pick<DeployPlan, "target">,
): Promise<void> {
  if (services.provider !== undefined) {
    const result = await services.provider.verify();
    if (result.ok) return;
    throw new OpsCrewError("PHASE_PRECONDITION", result.message, {
      hint: OWN_SERVER_CONNECT_HINT,
    });
  }
  const connection = await readOwnServerRecord(deps.paths);
  if (connection === undefined && plan !== undefined && createdTarget(plan) !== undefined) return;
  if (connection === undefined) throw ownServerNotSetUp();
  await requireOwnServerKey(connection, deps.env, services.own?.homeDir, undefined, deps.paths);
  const check = await vpsConnector("own", deps, {
    ownLogin: ownServerLogin(connection),
  }).verifyCredentials();
  if (!check.ok) {
    throw new OpsCrewError("PHASE_PRECONDITION", check.message, { hint: OWN_SERVER_CONNECT_HINT });
  }
}

/**
 * Stops unless the provider's token (for example `HCLOUD_TOKEN`) is set and works. A server the
 * user owns has no token: its SSH login must be recorded instead (for one OpsCrew creates, once it
 * exists: `plan`'s `target.created`), and the hints say how to connect (interview answers, host
 * key), never to replace a token.
 */
export async function checkProvider(
  deps: PhaseDeps,
  provider: VpsProviderId,
  services: Pick<ProvisionServices, "provider" | "own">,
  plan?: Pick<DeployPlan, "target">,
): Promise<void> {
  if (provider === "own") return checkOwnServer(deps, services, plan);
  const connector = vpsConnector(provider, deps);
  const profile = providerProfile(provider);
  const check = services.provider ?? {
    configured: connector.configured,
    verify: () => connector.verifyCredentials(),
  };
  if (!check.configured) {
    throw profile.tokenMode === "all"
      ? incomplete(profile, connector.credentials, deps.env)
      : missing(profile.displayName, connector.credentials);
  }
  const result = await check.verify();
  if (result.ok) return;
  if (result.identity !== undefined) throw accountBlocked(profile, result.message);
  throw invalid(profile.displayName, result.message, connector.credentials);
}

/** Record types that clash with (or split traffic away from) OpsCrew's A/AAAA/CNAME records. */
const CLASHING_RECORD_TYPES = new Set(["A", "AAAA", "CNAME"]);

/** Canonical form of an address so `2001:DB8:0::1` matches `2001:db8::1`. */
function canonicalAddress(value: string): string {
  const text = value.trim().toLowerCase();
  if (!text.includes(":")) return text;
  try {
    return new URL(`http://[${text}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return text;
  }
}

/**
 * The addresses of the servers OpsCrew deployed for this project (from its local state): the one
 * that receives traffic and, during a move, both servers.
 */
async function knownServers(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const local = await readServerAddresses(deps.paths);
  return [await serverAddress(deps, plan), local.retarget?.from, local.retarget?.next].flatMap(
    (address) => (address === undefined ? [] : [address.ipv4, address.ipv6 ?? ""]),
  );
}

/**
 * Records at the app's hostnames that OpsCrew did not create (no OpsCrew comment): A, AAAA and
 * CNAME records not pointing at a server OpsCrew already deployed (`clashing`), and CAA records
 * (`caa`). A server at home's address updater keeps the A and AAAA records at `updaterName`
 * (the app's domain) with its own comment, so those are not foreign either, also while the server
 * leaves home. Doubles as the
 * DNS-read permission check.
 */
async function foreignDnsRecords(
  api: CloudflareApi,
  zoneId: string,
  servers: readonly string[],
  hosts: readonly string[],
  updaterName?: string,
): Promise<{ clashing: CloudflareDnsRecord[]; caa: CloudflareDnsRecord[] }> {
  const known = new Set(servers.filter((ip) => ip !== "").map(canonicalAddress));
  const clashing: CloudflareDnsRecord[] = [];
  const caa: CloudflareDnsRecord[] = [];
  for (const host of hosts) {
    for (const record of await api.listDnsRecords(zoneId, { name: host })) {
      if (record.comment?.trim() === OPSCREW_MANAGED_COMMENT) continue;
      const type = record.type.toUpperCase();
      if (type === "CAA") caa.push(record);
      if (!CLASHING_RECORD_TYPES.has(type)) continue;
      const updaters = type === "A" || type === "AAAA";
      if (updaters && record.name === updaterName && record.comment === UPDATER_RECORD_COMMENT) {
        continue;
      }
      if (known.has(canonicalAddress(record.content))) continue;
      clashing.push(record);
    }
  }
  return { clashing, caa };
}

/**
 * The stop when the app moves from `www.<domain>` to `<domain>` with `dns.www` on, while the
 * address updater of a server at home still keeps the records at `www.` (#607): OpsCrew's own record
 * there can't be made next to them, and they go once the updater keeps `<domain>`.
 */
function updaterKeepsWww(
  records: readonly CloudflareDnsRecord[],
  domain: string,
  www: string,
): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    [
      `The address updater of a server at home keeps the DNS records of ${www}:`,
      ...records.map((record) => `  ${record.type} ${record.name}`),
      `OpsCrew can't add its own record for ${www} next to them. Nothing was created.`,
    ].join("\n"),
    {
      hint: `If ${www} was this app's domain, set dns.www to false in opscrew/plan.yaml and run \`opscrew provision\`: OpsCrew then deletes the updater's records at ${www}. Then set dns.www to true and run it again. If another app uses ${www}, leave dns.www false.`,
    },
  );
}

/**
 * The tunnel's other hostnames in the zone: the SSH hostname in tunnel mode (`ssh-<app>.<zone>`)
 * and Portainer's subdomain when opted in. Their records must not exist unless OpsCrew made them.
 */
function tunnelHosts(plan: DeployPlan, zone: string): string[] {
  const portainer = portainerHostname(plan);
  return [
    ...(tunnelMode(plan) ? [`ssh-${plan.app.name}.${zone}`] : []),
    ...(portainer !== undefined ? [portainer] : []),
  ];
}

/**
 * The plain stop when `CLOUDFLARE_API_TOKEN` is needed and not set, with the token's permissions
 * (the user's Portainer: removing an earlier setup's tunnels and Access).
 */
export function cloudflareTokenMissing(
  deps: Pick<PhaseDeps, "env" | "fetch" | "redactor" | "version">,
): OpsCrewError {
  const requirement = cloudflareConnector(deps).credentials;
  const error = missing("Cloudflare", requirement);
  return new OpsCrewError(error.code, `${error.message} Nothing was changed.`, {
    hint: cloudflareTokenHint(tunnelTokenPermissions(), "Then try again."),
  });
}

/**
 * What the Cloudflare root of the user's Portainer holds: the app's tunnel (web mode `tunnel`)
 * and the tunnel and Access in front of Portainer's webhook (redeploy mode `cloudflare`), each
 * only with a domain on Cloudflare (a preview environment's is `previews.domain`, which the tunnel
 * serves with the preview gate's address). `undefined` for any other target. Without either, a Portainer
 * plan has no Cloudflare resources: OpsCrew creates no DNS record for web modes `proxy` and
 * `caddy` (the user does). `originTls`: the stack's Caddy serves the domain behind Cloudflare's
 * proxy (web mode `caddy`), so the app's origin TLS is set up at Cloudflare.
 */
export function portainerCloudflare(
  plan: Pick<DeployPlan, "target" | "dns"> & Partial<Pick<DeployPlan, "security" | "environment">>,
):
  | {
      appTunnel: boolean;
      webhook: boolean;
      originTls: boolean;
      records: boolean;
      appAccess: boolean;
    }
  | undefined {
  const { target, dns } = plan;
  if (target.provider !== "portainer") return undefined;
  const cloudflare =
    dns.provider === "cloudflare" &&
    (dns.domain !== undefined || plan.environment?.previews !== undefined);
  return {
    appTunnel: cloudflare && target.web.mode === "tunnel",
    webhook: cloudflare && target.redeploy === "cloudflare",
    originTls: cloudflare && target.web.mode === "caddy" && dns.proxied,
    // The app's records, which OpsCrew manages since a move adopted them.
    records: cloudflare && managesPortainerRecords(target),
    appAccess: cloudflare && target.swarm === true && plan.security?.cloudflareAccess !== undefined,
  };
}

/**
 * The account that holds the zone, which owns the tunnel, Access and OpsCrew's shared Zero Trust
 * pieces: the one Cloudflare names with the zone, else the token's only account.
 */
async function zoneAccount(
  api: CloudflareApi,
  zone: { name: string; accountId?: string },
  tunnels: boolean,
): Promise<string> {
  if (zone.accountId !== undefined && zone.accountId !== "") return zone.accountId;
  const accounts = await api.listAccounts();
  const only = accounts.length === 1 ? accounts[0] : undefined;
  if (only !== undefined) return only.id;
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    `Cloudflare did not say which account holds ${zone.name}, and the token ${accounts.length === 0 ? "sees no account" : "sees several accounts"}, so OpsCrew cannot tell ${tunnels ? "where to create the Cloudflare Tunnel" : "which account OpsCrew's shared Cloudflare rules belong to"}.`,
    {
      hint: `Create a token for the account that holds ${zone.name} with ${tunnelTokenPermissions()}, set CLOUDFLARE_API_TOKEN to it, then run the command again.`,
    },
  );
}

/**
 * Cloudflare checks for a plan with a Cloudflare domain: token, zone, existing DNS records at the
 * app's hostnames (and the tunnel's SSH and Portainer hostnames; stops when records OpsCrew did
 * not create are there), the edge IP ranges when proxied, and the zone's account. OpsCrew's
 * shared rules in the zone are planned afterwards (`planSharedCloudflare`).
 *
 * The user's Portainer ({@link portainerCloudflare}) needs Cloudflare only for its tunnels and an
 * R2 bucket (it belongs to the zone's account): `undefined` without them; the token needs the
 * tunnel permissions only with a tunnel. The app's hostnames are checked only in web mode `tunnel`
 * (in `proxy` and `caddy` mode the user's own record there is expected), the webhook's hostname
 * (`portainer-<app>.<zone>`) in redeploy mode `cloudflare`.
 *
 * A preview environment (`environment.previews`, its zone and no domain) checks its wildcard
 * `*.<zone>` in its preview zone, and in the user's Portainer the preview gate's own name there.
 *
 * With `accountId` the zone is looked up in that account only (a move's other account, through
 * its client in `services.cloudflare`). A zone Cloudflare shows as moved to another account stops
 * before any change.
 */
export async function setupCloudflare(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  options: { foreignRecords?: "stop" | "report"; accountId?: string } = {},
): Promise<CloudflareSetup | undefined> {
  const previews = plan.environment?.previews;
  const domain =
    previews?.domain ?? plan.dns.domain ?? (hasPublicAdminPorts(plan) ? plan.dns.zone : undefined);
  if (plan.dns.provider !== "cloudflare" || domain === undefined) return undefined;
  const portainer = portainerCloudflare(plan);
  // In the user's Portainer only a tunnel, the stack Caddy's origin TLS or an R2 bucket, the app's
  // or the off-server copies' (it belongs to the zone's account), needs it.
  const r2 =
    plan.storage?.objectStorage?.provider === "r2" || snapshotOffsiteOf(plan)?.provider === "r2";
  if (
    portainer !== undefined &&
    !portainer.appTunnel &&
    !portainer.webhook &&
    !portainer.originTls &&
    !portainer.records &&
    !portainer.appAccess &&
    !r2
  ) {
    return undefined;
  }
  /** A Cloudflare Tunnel is part of the plan, so the token needs the tunnel permissions. */
  const cluster = isKubernetesTarget(plan.target);
  const tunnels =
    usesTunnel(plan) ||
    kubernetesCloudflare(plan) === "tunnel" ||
    (portainer !== undefined && (portainer.appTunnel || portainer.webhook));
  const appAccess =
    plan.security.cloudflareAccess !== undefined || cloudflareAccessAdminPortsOf(plan).length > 0;
  const connector = cloudflareConnector(deps);
  const requirement = connector.credentials;
  const api: CloudflareApi | null =
    services.cloudflare === undefined ? (connector.client ?? null) : services.cloudflare;
  if (api === null) throw missing("Cloudflare", requirement);

  const check = await api.verifyToken();
  if (!check.ok) throw invalid("Cloudflare", check.message, requirement);
  try {
    const zone =
      options.accountId === undefined
        ? await api.findZone(domain)
        : await api.findZone(domain, { accountId: options.accountId });
    if (zone?.status === "moved") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${zone.name} moved to another Cloudflare account: set CLOUDFLARE_API_TOKEN to that account's token, then run the command again. Nothing was changed.`,
      );
    }
    if (!zone) {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        `Cloudflare: no zone for ${domain} is visible to this token.`,
        {
          hint: `Add the domain to Cloudflare (and point its nameservers there), or give the token access to that zone with: ${requirement.scopes.join(", ")}.`,
        },
      );
    }
    const appHosts =
      previews !== undefined
        ? [`*.${domain}`, ...(hasPreviewGate(plan) ? [previewGateHostname(plan)] : [])]
        : plan.dns.domain === undefined
          ? []
          : plan.dns.www
            ? [plan.dns.domain, `www.${plan.dns.domain}`]
            : [plan.dns.domain];
    const adminPageHosts = publicAdminPortsOf(plan).map((page) => page.public.hostname);
    const hosts =
      portainer === undefined
        ? [...appHosts, ...adminPageHosts, ...tunnelHosts(plan, zone.name)]
        : [
            ...(portainer.appTunnel ? appHosts : []),
            ...(portainer.webhook
              ? [portainerWebhookHostname({ ...plan, dns: { ...plan.dns, zone: zone.name } })]
              : []),
          ].filter((host): host is string => host !== undefined);
    // The user's Portainer or cluster has no server whose records OpsCrew could have made.
    const servers = portainer === undefined && !cluster ? await knownServers(deps, plan) : [];
    // The address updater's own records at the domain: at home, and while the server leaves home
    // (`own.home` still recorded), where the plan names no updater yet the server's still keeps
    // them until the switch removes it and then its records.
    const leavingHome = (await readServerAddresses(deps.paths)).own?.home !== undefined;
    const found = await foreignDnsRecords(
      api,
      zone.id,
      servers,
      hosts,
      addressUpdaterName(plan) ?? (leavingHome ? domain : undefined),
    );
    const foreign = found.clashing;
    const reportForeign = options.foreignRecords === "report";
    if (foreign.length > 0 && !reportForeign) {
      const www = `www.${domain}`;
      const kept = ({ name, type, comment }: CloudflareDnsRecord) =>
        name === www && type !== "CNAME" && comment === UPDATER_RECORD_COMMENT;
      if (plan.dns.www && foreign.every(kept)) throw updaterKeepsWww(foreign, domain, www);
      // By type and name only: a record's content may be an address that must stay private.
      const lines = foreign.map((r) => `  ${r.type} ${r.name}`);
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        deps.redactor.redact(
          [
            `Cloudflare already has DNS records for ${hosts.join(" and ")} that OpsCrew did not create:`,
            ...lines,
            cluster
              ? "Adding the app's records next to them would fail, or split visitors between the old host and your cluster. Nothing was changed."
              : portainer === undefined
                ? "Adding the app's records next to them would fail after the server is created, or split visitors between the old host and the new one. Nothing was created."
                : "The Cloudflare Tunnel's records there would fail next to them, or split visitors between the old host and the new one. Nothing was created.",
          ].join("\n"),
        ),
        {
          hint: `Delete these records in the Cloudflare dashboard (DNS → Records) if they belong to a host you no longer use, or ${previews !== undefined ? "use a preview domain used for nothing else (environment.previews.domain and dns.zone in the environment's plan.yaml)" : "pick another hostname with `opscrew dns --domain <hostname>`"}, then run OpsCrew again.`,
        },
      );
    }

    const accountId = options.accountId ?? (await zoneAccount(api, zone, tunnels));
    const setup: CloudflareSetup = {
      zoneId: zone.id,
      zoneName: zone.name,
      accountId,
      ...(reportForeign && foreign.length > 0
        ? {
            foreignRecords: foreign.map((r) => ({
              type: r.type,
              name: r.name,
              content: deps.redactor.redact(r.content),
            })),
          }
        : {}),
      ...(found.caa.length > 0
        ? {
            foreignCaa: found.caa.map((r) => ({
              name: r.name,
              content: deps.redactor.redact(r.content),
            })),
          }
        : {}),
    };
    // Cloudflare's ranges fill a server's web filter and the edge's real-IP settings, which every
    // app on the server shares, so each app on a server reads them; a Portainer stack and a cluster
    // have neither.
    if (portainer === undefined && !cluster) setup.ipRanges = await api.getIpRanges();
    return setup;
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "CREDENTIALS_INVALID") {
      const needs = tunnels
        ? tunnelTokenPermissions()
        : appAccess
          ? accessTokenPermissions()
          : requirement.scopes.join(", ");
      throw new OpsCrewError("CREDENTIALS_INVALID", error.message, {
        hint: `The Cloudflare token needs: ${needs}. Create one at ${requirement.createUrl}`,
      });
    }
    throw error;
  }
}

/** Reads `cloudflare_account_id` from a plan's committed `terraform.tfvars.json`, if present. */
async function committedAccountId(
  root: string,
  plan: Pick<DeployPlan, "infra">,
): Promise<string | undefined> {
  try {
    const raw = await readFile(join(root, plan.infra.dir, "terraform.tfvars.json"), "utf8");
    const parsed = JSON.parse(raw) as { cloudflare_account_id?: unknown };
    return typeof parsed.cloudflare_account_id === "string" &&
      parsed.cloudflare_account_id.length > 0
      ? parsed.cloudflare_account_id
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Cloudflare account check for a plan with no Cloudflare zone (for example a Cloudflare Workers
 * static site served on `*.workers.dev` with `dns.provider: "none"`): verifies the token and
 * resolves the account from `options.accountId`, `CLOUDFLARE_ACCOUNT_ID`, the plan's committed
 * `terraform.tfvars.json` (`cloudflare_account_id`), or the single account the token sees.
 */
export async function setupCloudflareAccount(
  deps: PhaseDeps,
  services: ProvisionServices,
  options: { accountId?: string; plan?: Pick<DeployPlan, "infra"> } = {},
): Promise<{ accountId: string }> {
  const connector = cloudflareConnector(deps);
  const requirement = connector.credentials;
  const api: CloudflareApi | null =
    services.cloudflare === undefined ? (connector.client ?? null) : services.cloudflare;
  if (api === null) throw missing("Cloudflare", requirement);
  const check = await api.verifyToken();
  if (!check.ok) throw invalid("Cloudflare", check.message, requirement);
  const envAccountId = deps.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const tfvarsAccountId =
    options.plan !== undefined
      ? await committedAccountId(deps.paths.root, options.plan)
      : undefined;
  if (
    options.accountId === undefined &&
    envAccountId !== undefined &&
    envAccountId !== "" &&
    tfvarsAccountId !== undefined &&
    envAccountId !== tfvarsAccountId
  ) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      "CLOUDFLARE_ACCOUNT_ID does not match cloudflare_account_id in terraform.tfvars.json. Nothing was changed.",
      {
        hint: "Set CLOUDFLARE_ACCOUNT_ID to the account that holds this Worker, or unset it to use the account recorded in terraform.tfvars.json.",
      },
    );
  }
  const pinned = options.accountId?.trim() || envAccountId || tfvarsAccountId;
  if (pinned) return { accountId: pinned };
  const accounts = await api.listAccounts();
  const only = accounts.length === 1 ? accounts[0] : undefined;
  if (only !== undefined) return { accountId: only.id };
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    `Your Cloudflare token ${accounts.length === 0 ? "sees no account" : "sees several accounts"}, so OpsCrew cannot tell which Cloudflare account should hold the Worker.`,
    {
      hint: `Set CLOUDFLARE_ACCOUNT_ID to the target account id, or create a token scoped to one Cloudflare account with Account → Account Settings → Read and Account → Workers Scripts → Edit at ${requirement.createUrl}, set CLOUDFLARE_API_TOKEN to it, then run the command again.`,
    },
  );
}

/** GitHub token, repository from the `origin` remote, push access and default branch. */
export async function setupGitHub(
  deps: PhaseDeps,
  git: GitClient,
  services: ProvisionServices,
): Promise<GitHubSetup> {
  const coordinates = await githubCoordinates(git, deps.env);
  const requirement = githubConnector({ token: undefined, fetch: deps.fetch }).credentials;
  let api: GitHubApi | null | undefined = services.github;
  if (api === undefined) api = (await githubClientFromToken(deps)) ?? null;
  if (api === null) throw missing("GitHub", requirement);
  const repo = await api.getRepo(coordinates.owner, coordinates.repo);
  if (!repo.canPush) {
    throw invalid(
      "GitHub",
      `the token cannot push to ${coordinates.owner}/${coordinates.repo}.`,
      requirement,
    );
  }
  return { api, ...coordinates, defaultBranch: repo.defaultBranch };
}
