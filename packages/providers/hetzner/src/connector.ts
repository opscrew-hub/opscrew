import { X509Certificate } from "node:crypto";
import type {
  ComputeCatalog,
  ControllerTokenForeignResource,
  ControllerTokenProbeInput,
  ControllerTokenProbeResult,
  CredentialCheck,
  CredentialRequirement,
  FetchLike,
  LoadBalancerApi,
  ProviderRedactor,
  ServerSnapshotApi,
  VpsConnector,
} from "@opscrew/contracts";
import { errorText, OpsCrewError, Redactor } from "@opscrew/core";
import { HetznerCatalog, StaticHetznerCatalog } from "./catalog";
import { HETZNER_TOKEN_HINT, HetznerClient } from "./client";
import { hetznerServerApi } from "./servers";

/** Credentials OpsCrew needs for Hetzner Cloud. */
export const HETZNER_CREDENTIALS: CredentialRequirement = {
  envVars: ["HCLOUD_TOKEN"],
  description:
    "A Hetzner Cloud project API token with Read & Write permission, created in the project that should hold your servers.",
  scopes: ["Read & Write"],
  createUrl: "https://console.hetzner.cloud/",
};

export interface HetznerConnectorOptions {
  env: Record<string, string | undefined>;
  fetch?: FetchLike;
  /** Shared redactor; a private one is created when omitted. The token is always registered. */
  redactor?: ProviderRedactor;
  baseUrl?: string;
  version?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

/** The Hetzner connector plus access to its client and catalogue. */
export interface HetznerConnector extends VpsConnector {
  readonly id: "hetzner";
  /** True when `HCLOUD_TOKEN` is set (it may still be invalid). */
  readonly configured: boolean;
  /** Server lookup and snapshots, or `undefined` when `HCLOUD_TOKEN` is not set. */
  readonly servers: ServerSnapshotApi | undefined;
  /** Typed API client, or `undefined` when `HCLOUD_TOKEN` is not set. */
  readonly client: HetznerClient | undefined;
  /** Live catalogue when a token is set, otherwise the dated static catalogue. */
  catalog(): ComputeCatalog;
}

/** Creates the Hetzner Cloud connector: credential check, catalogue and server API. */
export function hetznerConnector(options: HetznerConnectorOptions): HetznerConnector {
  const token = options.env.HCLOUD_TOKEN?.trim() || undefined;
  const redactor = options.redactor ?? new Redactor();
  if (token !== undefined) redactor.addLiteral(token, "HCLOUD_TOKEN");
  const client =
    token === undefined
      ? undefined
      : new HetznerClient({
          token,
          ...(options.fetch && { fetch: options.fetch }),
          ...(options.baseUrl && { baseUrl: options.baseUrl }),
          ...(options.version && { version: options.version }),
          ...(options.sleep && { sleep: options.sleep }),
          now: () => (options.now ?? (() => new Date()))().getTime(),
        });
  let catalog: ComputeCatalog | undefined;

  return {
    id: "hetzner",
    displayName: "Hetzner Cloud",
    credentials: HETZNER_CREDENTIALS,
    configured: client !== undefined,
    client,
    servers: client === undefined ? undefined : hetznerServerApi(client),
    loadBalancers: client === undefined ? undefined : hetznerLoadBalancerApi(client),
    catalog: () => {
      catalog ??=
        client === undefined
          ? new StaticHetznerCatalog()
          : new HetznerCatalog(client, options.now ? { now: options.now } : {});
      return catalog;
    },
    async verifyCredentials(): Promise<CredentialCheck> {
      if (client === undefined) {
        return { ok: false, message: `HCLOUD_TOKEN is not set. ${HETZNER_TOKEN_HINT}` };
      }
      try {
        await client.verifyToken();
        return { ok: true, message: "The Hetzner Cloud API token works." };
      } catch (error) {
        const message = errorText(error, "Could not check the Hetzner Cloud API token.");
        return { ok: false, message: redactor.redact(message) };
      }
    },
    async probeControllerToken(
      input: ControllerTokenProbeInput,
    ): Promise<ControllerTokenProbeResult> {
      const candidate = input.token.trim();
      if (candidate !== "") redactor.addLiteral(candidate, "OPSCREW_CONTROLLER_HCLOUD_TOKEN");
      if (candidate === "") {
        return {
          ok: false,
          reason: "The Hetzner Cloud pool controller token is empty.",
          foreignResources: [],
        };
      }
      const provToken = (input.provisioningToken ?? token)?.trim();
      if (provToken !== undefined && provToken !== "" && candidate === provToken) {
        return {
          ok: false,
          sameAsProvisioningToken: true,
          reason:
            "The controller token is identical to OpsCrew's provisioning token (HCLOUD_TOKEN). Create a separate Hetzner Cloud project holding only this app's autoscaling pool and issue a dedicated token for that project.",
          foreignResources: [],
        };
      }
      const probeClient = new HetznerClient({
        token: candidate,
        ...(options.fetch && { fetch: options.fetch }),
        ...(options.baseUrl && { baseUrl: options.baseUrl }),
        ...(options.version && { version: options.version }),
        ...(options.sleep && { sleep: options.sleep }),
        now: () => (options.now ?? (() => new Date()))().getTime(),
      });
      try {
        await probeClient.verifyToken();
      } catch (error) {
        return {
          ok: false,
          reason: redactor.redact(
            errorText(error, "Could not authenticate the Hetzner Cloud pool controller token."),
          ),
          foreignResources: [],
        };
      }

      const isPoolLabeled = (labels: Record<string, string> | undefined): boolean =>
        labels?.["managed-by"] === "opscrew" && labels?.["opscrew-pool"] === input.app;
      const allowedServers = new Set(input.poolServerNames);
      const foreignResources: ControllerTokenForeignResource[] = [];

      const [
        servers,
        volumes,
        networks,
        firewalls,
        sshKeys,
        snapshots,
        backups,
        loadBalancers,
        primaryIps,
        floatingIps,
        certificates,
        placementGroups,
      ] = await Promise.all([
        probeClient.listServers(),
        probeClient.listVolumes(),
        probeClient.listNetworks(),
        probeClient.listFirewalls(),
        probeClient.listSshKeys(),
        probeClient.listProjectImages("snapshot"),
        probeClient.listProjectImages("backup"),
        probeClient.listLoadBalancers(),
        probeClient.listPrimaryIps(),
        probeClient.listFloatingIps(),
        probeClient.listCertificates(),
        probeClient.listPlacementGroups(),
      ]);

      for (const s of servers) {
        if (!isPoolLabeled(s.labels) || !allowedServers.has(s.name)) {
          foreignResources.push({ kind: "server", id: String(s.id), name: s.name });
        }
      }
      for (const v of volumes) {
        if (!isPoolLabeled(v.labels)) {
          foreignResources.push({ kind: "volume", id: v.id, name: v.name ?? v.id });
        }
      }
      for (const n of networks) {
        if (!isPoolLabeled(n.labels)) {
          foreignResources.push({ kind: "network", id: n.id, name: n.name ?? n.id });
        }
      }
      for (const fw of firewalls) {
        if (!isPoolLabeled(fw.labels)) {
          foreignResources.push({ kind: "firewall", id: fw.id, name: fw.name ?? fw.id });
        }
      }
      for (const k of sshKeys) {
        if (!isPoolLabeled(k.labels)) {
          foreignResources.push({ kind: "ssh-key", id: k.id, name: k.name ?? k.id });
        }
      }
      for (const snap of snapshots) {
        if (!isPoolLabeled(snap.labels)) {
          foreignResources.push({
            kind: "snapshot",
            id: snap.id,
            name: snap.name ?? snap.description ?? snap.id,
          });
        }
      }
      for (const img of backups) {
        if (!isPoolLabeled(img.labels)) {
          foreignResources.push({
            kind: "image",
            id: img.id,
            name: img.name ?? img.description ?? img.id,
          });
        }
      }
      for (const lb of loadBalancers) {
        if (!isPoolLabeled(lb.labels)) {
          foreignResources.push({ kind: "load-balancer", id: lb.id, name: lb.name });
        }
      }
      for (const ip of primaryIps) {
        if (!isPoolLabeled(ip.labels)) {
          foreignResources.push({ kind: "primary-ip", id: ip.id, name: ip.name ?? ip.id });
        }
      }
      for (const fip of floatingIps) {
        if (!isPoolLabeled(fip.labels)) {
          foreignResources.push({
            kind: "floating-ip",
            id: fip.id,
            name: fip.name ?? fip.description ?? fip.id,
          });
        }
      }
      for (const cert of certificates) {
        if (!isPoolLabeled(cert.labels)) {
          foreignResources.push({ kind: "certificate", id: cert.id, name: cert.name ?? cert.id });
        }
      }
      for (const pg of placementGroups) {
        if (!isPoolLabeled(pg.labels)) {
          foreignResources.push({
            kind: "placement-group",
            id: pg.id,
            name: pg.name ?? pg.id,
          });
        }
      }

      if (foreignResources.length > 0) {
        const summary = foreignResources
          .slice(0, 10)
          .map((r) => `${r.kind} "${r.name}" (id ${r.id})`)
          .join(", ");
        const more = foreignResources.length > 10 ? ` (+${foreignResources.length - 10} more)` : "";
        return {
          ok: false,
          foreignResources,
          reason: `The Hetzner Cloud controller token can access resources outside "${input.app}"'s autoscaling pool: ${summary}${more}. Use a dedicated Hetzner Cloud project holding only this app's pool.`,
        };
      }
      return { ok: true, foreignResources: [] };
    },
  };
}

function hetznerLoadBalancerApi(client: HetznerClient): LoadBalancerApi {
  return {
    async health(loadBalancerId: string) {
      const lb = await client.getLoadBalancer(loadBalancerId);
      const targets = lb.targets
        .filter((t) => t.server !== undefined)
        .map((t) => {
          const checks = t.health_status ?? [];
          const healthy = checks.length > 0 && checks.every((c) => c.status === "healthy");
          const status =
            checks.length === 0
              ? "unknown"
              : (checks.find((c) => c.status !== "healthy")?.status ?? "healthy");
          return {
            targetId: t.server?.id ?? "",
            healthy,
            status,
          };
        });
      return {
        id: lb.id,
        status: "running",
        allHealthy: targets.length > 0 && targets.every((t) => t.healthy),
        targets,
      };
    },
    async uploadCertificate(input) {
      const existing = await client.listCertificatesByName(input.name);
      const match = existing.find((c) => c.name === input.name);
      if (match !== undefined) {
        if (!hetznerCertificateMatches(match, input.certificate)) {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Hetzner Cloud already has a certificate named "${input.name}" (id ${match.id}), but its fingerprint does not match this app's Cloudflare Origin CA certificate. OpsCrew refused to reuse it.`,
            {
              hint: `Delete or rename certificate "${input.name}" in the Hetzner Cloud Console (https://console.hetzner.cloud/) and run \`opscrew provision\` again.`,
            },
          );
        }
        return { id: match.id, name: match.name };
      }
      const created = await client.createUploadedCertificate(input);
      return { id: created.id, name: created.name };
    },
    async deleteCertificate(idOrName: string) {
      let id = idOrName;
      if (!/^\d+$/.test(idOrName)) {
        const existing = await client.listCertificatesByName(idOrName);
        const match = existing.find((c) => c.name === idOrName);
        if (match === undefined) return false;
        id = match.id;
      }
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

/** Normalizes a colon-separated or plain hex certificate fingerprint to lowercase hex. */
function normalizeFingerprint(value: string): string {
  return value.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

/**
 * True only when an existing Hetzner certificate matches `expectedPem`'s X.509 fingerprint (via
 * the returned PEM certificate or API `fingerprint`). Returns `false` if neither is present or
 * they differ, so OpsCrew never silently reuses an unrelated certificate with the same name.
 */
function hetznerCertificateMatches(
  existing: { certificate?: string | null | undefined; fingerprint?: string | null | undefined },
  expectedPem: string,
): boolean {
  let expected: X509Certificate;
  try {
    expected = new X509Certificate(expectedPem);
  } catch {
    return false;
  }
  const expectedSha256 = normalizeFingerprint(expected.fingerprint256);
  const expectedSha1 = normalizeFingerprint(expected.fingerprint);
  if (typeof existing.certificate === "string" && existing.certificate.trim() !== "") {
    try {
      const actual = new X509Certificate(existing.certificate);
      return normalizeFingerprint(actual.fingerprint256) === expectedSha256;
    } catch {
      return false;
    }
  }
  if (typeof existing.fingerprint === "string" && existing.fingerprint.trim() !== "") {
    const actual = normalizeFingerprint(existing.fingerprint);
    if (actual.length === 64) return actual === expectedSha256;
    if (actual.length === 40) return actual === expectedSha1;
  }
  return false;
}
