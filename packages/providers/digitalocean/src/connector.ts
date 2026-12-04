import { X509Certificate } from "node:crypto";
import type {
  AppServer,
  ComputeCatalog,
  CredentialCheck,
  CredentialRequirement,
  FetchLike,
  LoadBalancerApi,
  ProviderRedactor,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
  VpsConnector,
} from "@opscrew/contracts";
import { errorText, OpsCrewError, Redactor, realSleep } from "@opscrew/core";
import { DigitalOceanCatalog, StaticDigitalOceanCatalog } from "./catalog";
import {
  DIGITALOCEAN_SCOPES,
  DIGITALOCEAN_TOKEN_URL,
  type DigitalOceanAccount,
  DigitalOceanClient,
  type DigitalOceanSnapshot,
  SCOPE_HINT,
} from "./client";

/** Credentials OpsCrew needs for DigitalOcean: one custom-scoped API token. */
export const DIGITALOCEAN_CREDENTIALS: CredentialRequirement = {
  envVars: ["DIGITALOCEAN_TOKEN", "DIGITALOCEAN_ACCESS_TOKEN"],
  description:
    "A DigitalOcean personal access token with custom scopes (only the ones listed), created in the team that should hold your Droplets.",
  scopes: [...DIGITALOCEAN_SCOPES],
  createUrl: DIGITALOCEAN_TOKEN_URL,
};

/** Tag every OpsCrew-created Droplet carries. */
const MANAGED_TAG = "managed-by:opscrew";
/** Tag naming the app a Droplet belongs to. */
const appTag = (app: string) => `opscrew-app:${app}`;
const ACCOUNT_URL = "https://cloud.digitalocean.com/account";
/** How the names of the snapshots OpsCrew takes start (DigitalOcean has no labels on them). */
const SNAPSHOT_PREFIX = "opscrew-";
/** Default wait for a snapshot or a rebuild to finish (15 minutes). */
const ACTION_TIMEOUT_MS = 15 * 60_000;
/** How long a graceful shutdown may take before OpsCrew stops waiting (it never forces one). */
const SHUTDOWN_TIMEOUT_MS = 5 * 60_000;
/** Extra reads of the snapshot list after the action completes (the list can lag behind). */
const SNAPSHOT_LOOKUP_RETRIES = 3;
const SNAPSHOT_LOOKUP_POLL_MS = 5_000;

export interface DigitalOceanConnectorOptions {
  env: Record<string, string | undefined>;
  fetch?: FetchLike;
  /** Shared redactor; a private one is created when omitted. The token is always registered. */
  redactor?: ProviderRedactor;
  baseUrl?: string;
  version?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/** The DigitalOcean connector plus access to its client. */
export interface DigitalOceanConnector extends VpsConnector {
  readonly id: "digitalocean";
  /** Typed API client, or `undefined` when no token is set. */
  readonly client: DigitalOceanClient | undefined;
}

/**
 * Creates the DigitalOcean connector: credential check, live (or dated static) catalogue, and
 * Droplet lookup and snapshots. The token comes from `DIGITALOCEAN_TOKEN`, else
 * `DIGITALOCEAN_ACCESS_TOKEN`, and is registered with the redactor.
 */
export function digitaloceanConnector(
  options: DigitalOceanConnectorOptions,
): DigitalOceanConnector {
  const found = readToken(options.env);
  const redactor = options.redactor ?? new Redactor();
  if (found !== undefined) redactor.addLiteral(found.token, found.envVar);
  const now = options.now ?? (() => new Date());
  const client =
    found === undefined
      ? undefined
      : new DigitalOceanClient({
          token: found.token,
          ...(options.fetch && { fetch: options.fetch }),
          ...(options.baseUrl && { baseUrl: options.baseUrl }),
          ...(options.version && { version: options.version }),
          ...(options.sleep && { sleep: options.sleep }),
          now: () => now().getTime(),
        });

  let catalog: ComputeCatalog | undefined;

  return {
    id: "digitalocean",
    displayName: "DigitalOcean",
    credentials: DIGITALOCEAN_CREDENTIALS,
    configured: client !== undefined,
    client,
    servers:
      client === undefined
        ? undefined
        : serverApi(client, options.sleep ?? realSleep, () => now().getTime()),
    loadBalancers: client === undefined ? undefined : loadBalancerApi(client),
    catalog: () => {
      catalog ??=
        client === undefined
          ? new StaticDigitalOceanCatalog()
          : new DigitalOceanCatalog(client, options.now ? { now: options.now } : {});
      return catalog;
    },
    async verifyCredentials(): Promise<CredentialCheck> {
      if (client === undefined) {
        return {
          ok: false,
          message: `DIGITALOCEAN_TOKEN is not set. ${SCOPE_HINT}`,
        };
      }
      let account: DigitalOceanAccount;
      try {
        account = await client.getAccount();
      } catch (error) {
        const message = errorText(error, "Could not check the DigitalOcean API token.");
        return { ok: false, message: redactor.redact(message) };
      }
      return redactor.redactDeep(accountCheck(account));
    },
  };
}

function readToken(
  env: Record<string, string | undefined>,
): { token: string; envVar: string } | undefined {
  for (const envVar of DIGITALOCEAN_CREDENTIALS.envVars) {
    const token = env[envVar]?.trim();
    if (token) return { token, envVar };
  }
  return undefined;
}

/** Turns the account into a credential check; never mentions the account's email address. */
function accountCheck(account: DigitalOceanAccount): CredentialCheck {
  const identity = identityOf(account);
  const status = withoutEmail(account.status_message?.trim() ?? "", account.email);
  const reason = status ? `: ${status}` : ".";
  if (account.status === "locked") {
    return {
      ok: false,
      identity,
      message: `The DigitalOcean account is locked${reason} Resolve it in the DigitalOcean control panel (${ACCOUNT_URL}), then try again.`,
    };
  }
  if (account.email_verified === false) {
    return {
      ok: false,
      identity,
      message: `The DigitalOcean account's email address is not verified. Verify it from DigitalOcean's email or the control panel (${ACCOUNT_URL}), then try again.`,
    };
  }
  if (account.status === "active") {
    return { ok: true, identity, message: "The DigitalOcean API token works." };
  }
  if (account.status === "warning") {
    return {
      ok: true,
      identity,
      message: `The DigitalOcean API token works, but DigitalOcean shows a warning on the account${reason} Check ${ACCOUNT_URL}.`,
    };
  }
  return {
    ok: true,
    identity,
    message: `The DigitalOcean API token works; DigitalOcean reports the account status "${account.status}"${reason} Check ${ACCOUNT_URL} if provisioning fails.`,
  };
}

/** The team name, or a neutral label; never the email address. */
function identityOf(account: DigitalOceanAccount): string {
  const team = account.team?.name?.trim();
  if (team && !team.includes("@")) return team;
  return account.team ? "team account" : "personal account";
}

function withoutEmail(text: string, email: string | null | undefined): string {
  return email ? text.split(email).join("your email address") : text;
}

/** Droplet lookup by OpsCrew's tags, and snapshots and rebuilds through Droplet actions. */
function serverApi(
  client: DigitalOceanClient,
  sleep: (ms: number) => Promise<void>,
  now: () => number,
): ServerSnapshotApi {
  return {
    async findAppServers(app: string): Promise<AppServer[]> {
      const droplets = await client.listDropletsByTag(appTag(app));
      return droplets
        .filter((droplet) => droplet.tags?.includes(MANAGED_TAG) === true)
        .map((droplet) => ({ id: droplet.id, name: droplet.name, status: droplet.status }));
    },

    async snapshotServer(
      serverId: string,
      request: SnapshotRequest,
    ): Promise<{ snapshotId: string }> {
      const action = await client.snapshotDroplet(numericId(serverId, "Droplet"), request.name);
      const done = await client.waitForAction(action.id, {
        timeoutMs: request.timeoutMs ?? ACTION_TIMEOUT_MS,
      });
      const startedAt = Date.parse(done.started_at ?? action.started_at ?? "");
      let snapshot: DigitalOceanSnapshot | undefined;
      for (let attempt = 0; ; attempt++) {
        const snapshots = await client.listDropletSnapshots(serverId);
        snapshot = newest(
          snapshots.filter(
            (s) => s.name === request.name && !createdBefore(s.created_at, startedAt),
          ),
        );
        if (snapshot !== undefined || attempt >= SNAPSHOT_LOOKUP_RETRIES) break;
        await sleep(SNAPSHOT_LOOKUP_POLL_MS);
      }
      if (snapshot === undefined) {
        // The action completed, so the snapshot most likely exists (and is billed). Taking another
        // one would add a second snapshot, so the hint never suggests simply trying again.
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `DigitalOcean finished the snapshot of Droplet ${serverId}, but OpsCrew could not find a snapshot named "${request.name}" in the Droplet's snapshot list. The snapshot was most likely created.`,
          {
            hint: "Check the Droplet's Snapshots tab in the DigitalOcean control panel (https://cloud.digitalocean.com/droplets) before taking another snapshot.",
          },
        );
      }
      return { snapshotId: snapshot.id };
    },
    async listSnapshots(serverId: string): Promise<ServerSnapshot[]> {
      const snapshots = await client.listDropletSnapshots(numericId(serverId, "Droplet"));
      return snapshots
        .filter((snapshot) => snapshot.name.startsWith(SNAPSHOT_PREFIX))
        .map((snapshot) => ({
          id: snapshot.id,
          createdAt: snapshot.created_at ?? "",
          ...(typeof snapshot.size_gigabytes === "number" && {
            sizeGb: snapshot.size_gigabytes,
          }),
        }))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    },
    async deleteSnapshot(snapshotId: string): Promise<void> {
      await client.deleteSnapshot(numericId(snapshotId, "snapshot"));
    },
    async rebuild(serverId: string, snapshotId: string): Promise<void> {
      const action = await client.rebuildDroplet(
        numericId(serverId, "Droplet"),
        Number(numericId(snapshotId, "snapshot")),
      );
      await client.waitForAction(action.id, { timeoutMs: ACTION_TIMEOUT_MS });
    },
    async powerOff(serverId: string): Promise<void> {
      const id = numericId(serverId, "Droplet");
      // One deadline for the shutdown's action and the Droplet's status after it.
      const since = now();
      const action = await client.powerDroplet(id, "shutdown");
      await client.waitForAction(action.id, { timeoutMs: SHUTDOWN_TIMEOUT_MS });
      await client.waitForDropletStatus(id, "off", { timeoutMs: SHUTDOWN_TIMEOUT_MS, since });
    },
    async powerOn(serverId: string): Promise<void> {
      const action = await client.powerDroplet(numericId(serverId, "Droplet"), "power_on");
      await client.waitForAction(action.id, { timeoutMs: ACTION_TIMEOUT_MS });
    },
    async restart(serverId: string): Promise<void> {
      const action = await client.powerDroplet(numericId(serverId, "Droplet"), "reboot");
      await client.waitForAction(action.id, { timeoutMs: ACTION_TIMEOUT_MS });
    },
    async reinstall(serverId: string, request: { image: string }): Promise<void> {
      // DigitalOcean keeps the user data the Droplet was created with for its new first boot.
      const action = await client.rebuildDroplet(numericId(serverId, "Droplet"), request.image);
      await client.waitForAction(action.id, { timeoutMs: ACTION_TIMEOUT_MS });
    },
  };
}

function loadBalancerApi(client: DigitalOceanClient): LoadBalancerApi {
  return {
    /**
     * DigitalOcean's `/v2/load_balancers/:id` endpoint reports only the balancer's provisioning
     * status (`new`, `active`, `errored`), not per-Droplet health-check results. Each target entry
     * reflects that provisioning status; real end-to-end target health is verified by
     * `probeLoadBalancerHttps` before DNS cutover.
     */
    async health(loadBalancerId: string) {
      const lb = await client.getLoadBalancer(loadBalancerId);
      const active = lb.status === "active";
      const targets = lb.droplet_ids.map((id) => ({
        targetId: id,
        healthy: active,
        status: lb.status,
      }));
      return {
        id: lb.id,
        status: lb.status,
        allHealthy: active && targets.length > 0,
        targets,
      };
    },
    async uploadCertificate(input) {
      const existing = await client.listCertificatesByName(input.name);
      const match = existing.find((c) => c.name === input.name);
      if (match !== undefined) {
        if (!digitalOceanCertificateMatches(match.sha1_fingerprint, input.certificate)) {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `DigitalOcean already has a certificate named "${input.name}" (id ${match.id}), but its SHA-1 fingerprint does not match this app's Cloudflare Origin CA certificate. OpsCrew refused to reuse it.`,
            {
              hint: `Delete or rename certificate "${input.name}" in the DigitalOcean control panel (https://cloud.digitalocean.com/account/security) and run \`opscrew provision\` again.`,
            },
          );
        }
        return { id: match.id, name: match.name };
      }
      const created = await client.createCustomCertificate(input);
      return { id: created.id, name: created.name };
    },
    async deleteCertificate(idOrName: string) {
      let id = idOrName;
      const existing = await client.listCertificatesByName(idOrName);
      const match = existing.find((c) => c.name === idOrName || c.id === idOrName);
      if (match !== undefined) id = match.id;
      try {
        await client.deleteCertificate(id);
        return true;
      } catch (error) {
        if (error instanceof Error && error.message.includes("HTTP 404")) return false;
        throw error;
      }
    },
  };
}

/** True only when DigitalOcean's returned `sha1_fingerprint` matches `expectedPem`'s leaf cert. */
function digitalOceanCertificateMatches(
  actualSha1: string | null | undefined,
  expectedPem: string,
): boolean {
  if (typeof actualSha1 !== "string" || actualSha1.trim() === "") return false;
  try {
    const expectedSha1 = new X509Certificate(expectedPem).fingerprint
      .replace(/[^0-9a-fA-F]/g, "")
      .toLowerCase();
    return actualSha1.replace(/[^0-9a-fA-F]/g, "").toLowerCase() === expectedSha1;
  } catch {
    return false;
  }
}

/** `value` when it is a numeric DigitalOcean id; anything else is refused before calling the API. */
function numericId(value: string, what: "Droplet" | "snapshot"): string {
  if (!/^\d+$/.test(value)) {
    throw new OpsCrewError("INVALID_INPUT", `Not a DigitalOcean ${what} id: ${value}.`, {
      hint: `Pass the numeric ${what} id shown in the DigitalOcean control panel.`,
    });
  }
  return value;
}

/** True when both times are known and the snapshot was created before the action started. */
function createdBefore(createdAt: string | null | undefined, startedAt: number): boolean {
  const created = Date.parse(createdAt ?? "");
  return !Number.isNaN(created) && !Number.isNaN(startedAt) && created < startedAt;
}

/** The most recently created snapshot (the last listed one when dates are missing). */
function newest(snapshots: DigitalOceanSnapshot[]): DigitalOceanSnapshot | undefined {
  let best: DigitalOceanSnapshot | undefined;
  let bestTime = Number.NEGATIVE_INFINITY;
  for (const snapshot of snapshots) {
    const time = Date.parse(snapshot.created_at ?? "");
    const value = Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
    if (best === undefined || value >= bestTime) {
      best = snapshot;
      bestTime = value;
    }
  }
  return best;
}
