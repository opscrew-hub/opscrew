/**
 * What a move meets when a third-party edge or DNS provider serves the app's domain (#607): the
 * provider's API, where its origin server is, and what the new server's proxy asks of a request.
 */
import { HostFactsSchema, type HostPlan } from "@opscrew/connector-ssh-host";
import type { FetchLike, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { edgeProvider } from "@opscrew/edge-providers";
import type { DeployPlan } from "@opscrew/plan-schema";
import { FakeHostServer, freshFacts } from "./own";

/** The provider's API key (synthetic). */
export const EDGE_KEY = fakeSecret("generic-password", "move-edge-key");
/** The secret header's value that the edge and the servers have (synthetic). */
export const EDGE_ORIGIN_TOKEN = "5c".repeat(32);
/** The token the server's certificate through Bunny DNS needs (synthetic). */
export const ACME_TOKEN = `bnyscpd_${"k7".repeat(16)}`;

/**
 * How a move changes where the provider sends visitors: its origin or its records through the
 * infrastructure, or its origin through its own API.
 */
export type MoveEdgeKind = "origin" | "records" | "api";

/** The third-party provider in `dns`, and how its origin changes; undefined for the others. */
export function moveEdgeOf(
  dns: DeployPlan["dns"] | undefined,
): { id: string; kind: MoveEdgeKind } | undefined {
  if (dns === undefined) return undefined;
  const { provider, edge, proxied } = dns;
  const id =
    edge ??
    (["cloudflare", "dnssrv", "none"].includes(provider) ? undefined : (provider as string));
  if (id === undefined) return undefined;
  if (!proxied) return { id, kind: "records" };
  const { originAuth } = edgeProvider(id).capabilities;
  return { id, kind: originAuth === "mtls-client-cert" ? "api" : "origin" };
}

/**
 * The attributes that a provider's plan shows for what a switch changes (`type`), while it leads to
 * `address`: as OpsCrew's modules set them.
 */
export function edgeAttributes(type: string, address: string): Record<string, unknown> {
  switch (type) {
    case "bunnynet_pullzone":
      return {
        name: "shop",
        cache_enabled: false,
        origin: { type: "OriginUrl", url: `https://${address}`, verify_ssl: true },
        routing: { tier: "Standard" },
      };
    case "gcore_cdn_origingroup":
      return {
        name: "shop",
        use_next: true,
        origin: [{ source: address, enabled: true, backup: false }],
      };
    case "gcore_dns_zone_record":
      return { domain: "shop.example.com", ttl: 300, resource_record: [{ content: address }] };
    default:
      return { name: "shop", ttl: 300, value: address };
  }
}

/** The provider's API as a move asks it, with Fastly's service, whose backend it changes there. */
export class FakeEdgeApi {
  /** Fastly's backend: where it sends visitors. */
  address: string;
  /** Changes made through the API, in order. */
  readonly calls: string[] = [];
  /** Makes the change of Fastly's backend fail. */
  fail = false;
  /** Fastly makes the change, and its answer never arrives. */
  loseAnswer = false;
  #version = 1;
  #backend: Record<string, unknown> = {};

  constructor(address: string) {
    this.address = address;
  }

  /** The client certificate that Fastly's backend has already. */
  install(certificate: string | undefined, ca: string | undefined): void {
    this.#backend = { ssl_client_cert: certificate ?? null, ssl_ca_cert: ca ?? null };
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const answer = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (url.hostname === "api.bunny.net") {
      return answer({ Items: [{ Id: 4321, Domain: "example.com" }] });
    }
    if (url.hostname === "api.gcore.com") {
      return url.pathname.startsWith("/dns/")
        ? answer({ zones: [{ id: 4321, name: "example.com" }] })
        : answer({ count: 0, results: [] });
    }
    if (url.pathname === "/tokens/self") return answer({ id: "tok-1" });
    if (url.pathname === "/public-ip-list") {
      return answer({ addresses: ["23.235.32.0/20"], ipv6_addresses: ["2a04:4e40::/32"] });
    }
    if (method === "GET" && url.pathname.endsWith("/version")) {
      return answer([{ number: this.#version, active: true }]);
    }
    if (method === "GET" && url.pathname.includes("/backend/")) {
      return answer({ name: "opscrew_origin", address: this.address, ...this.#backend });
    }
    if (method === "PUT" && this.fail) return answer({ msg: "try again" }, 500);
    if (method === "PUT" && url.pathname.endsWith("/clone")) {
      return answer({ number: this.#version + 1 });
    }
    if (method === "PUT" && url.pathname.includes("/backend/")) {
      const body = JSON.parse(String(init?.body)) as { address?: string };
      this.#pending = body.address ?? this.address;
      return answer({ name: "opscrew_origin" });
    }
    if (method === "PUT" && url.pathname.endsWith("/activate")) {
      this.#version += 1;
      this.address = this.#pending;
      this.calls.push(`backend ${this.address}`);
      if (this.loseAnswer) throw new TypeError("fetch failed");
      return answer({ number: this.#version, active: true });
    }
    return answer({ msg: "not found" }, 404);
  };

  #pending = "";
}

/** The servers' host adapter, which tells `installed` when it set a server's certificate up. */
export class FakeCertificateHost extends FakeHostServer {
  constructor(readonly installed: (host: string) => void) {
    super(HostFactsSchema.parse(freshFacts()));
  }

  override async apply(
    remote: RemoteExec,
    plan: HostPlan,
    options: Parameters<FakeHostServer["apply"]>[2],
  ) {
    const result = await super.apply(remote, plan, options);
    if (plan.steps.some(({ id }) => id === "dnssrv-acme-tls")) this.installed(remote.host);
    return result;
  }
}
