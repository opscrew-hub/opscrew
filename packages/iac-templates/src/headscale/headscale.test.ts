import { readFile } from "node:fs/promises";
import path from "node:path";
import { DeployPlanSchema, HeadscaleSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  HEADSCALE_DATA_VOLUME,
  HEADSCALE_EDGE_ALIAS,
  HEADSCALE_PROJECT,
  HEADSCALE_UPSTREAM,
  IMAGES,
  renderHeadscaleAddonCompose,
  renderHeadscaleAddonConfig,
  renderHeadscaleProxySite,
} from "../index";

const PLAN_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../plan-schema/src/__fixtures__/plan.yaml",
);

async function basePlan(edge: "caddy" | "nginx" | "openlitespeed" = "caddy") {
  const raw = parse(await readFile(PLAN_FIXTURE, "utf8")) as Record<string, unknown>;
  const target = raw.target as Record<string, unknown>;
  return DeployPlanSchema.parse({
    ...raw,
    target: { ...target, edge },
  });
}

describe("self-hosted Headscale coordinator templates", () => {
  it("renders hardened v0.29.8 config.yaml with SQLite WAL, loopback gRPC/metrics, and zero secrets", () => {
    const settings = HeadscaleSchema.parse({
      enabled: true,
      version: "0.29.8",
      hostname: "hs.example.com",
      baseDomain: "tail.internal",
    });
    const config = renderHeadscaleAddonConfig(settings);
    const parsed = parse(config) as Record<string, unknown>;
    expect(parsed.server_url).toBe("https://hs.example.com");
    expect(parsed.listen_addr).toBe("0.0.0.0:8080");
    expect(parsed.metrics_listen_addr).toBe("127.0.0.1:9090");
    expect(parsed.grpc_listen_addr).toBe("127.0.0.1:50443");
    expect(parsed.grpc_allow_insecure).toBe(false);
    expect(parsed.tls_cert_path).toBe("");
    expect(parsed.tls_key_path).toBe("");
    expect(parsed.database).toEqual({
      type: "sqlite",
      sqlite: {
        path: "/var/lib/headscale/db.sqlite",
        write_ahead_log: true,
        wal_autocheckpoint: 1000,
      },
    });
    expect(parsed.policy).toEqual({
      mode: "file",
      path: "/etc/headscale/policy.hujson",
    });
    expect(parsed.dns).toEqual({
      magic_dns: true,
      base_domain: "tail.internal",
      override_local_dns: false,
    });
    expect(parsed.auto_update).toEqual({ enabled: false });
    expect(config).not.toMatch(/hskey-|tskey-|BEGIN PRIVATE KEY/);
  });

  it("renders digest-pinned hardened Compose file on opscrew-edge with no public ports", async () => {
    const plan = await basePlan();
    const settings = HeadscaleSchema.parse({
      enabled: true,
      version: "0.29.8",
      hostname: "hs.example.com",
    });
    const compose = renderHeadscaleAddonCompose(plan, settings);
    const doc = parse(compose) as {
      name: string;
      services: {
        headscale: {
          image: string;
          read_only: boolean;
          cap_drop: string[];
          security_opt: string[];
          ports?: unknown;
          volumes: string[];
          tmpfs: string[];
          environment: Record<string, string>;
          healthcheck: { test: string[] };
          networks: Record<string, { aliases?: string[] }>;
        };
      };
      volumes: Record<string, object>;
      networks: Record<string, { external?: boolean }>;
    };
    expect(doc.name).toBe(HEADSCALE_PROJECT);
    expect(doc.services.headscale.image).toBe(IMAGES.headscale.ref);
    expect(doc.services.headscale.read_only).toBe(true);
    expect(doc.services.headscale.cap_drop).toEqual(["ALL"]);
    expect(doc.services.headscale.security_opt).toEqual(["no-new-privileges:true"]);
    expect(doc.services.headscale.ports).toBeUndefined();
    expect(doc.services.headscale.volumes).toEqual([
      "./config:/etc/headscale:ro",
      `${HEADSCALE_DATA_VOLUME}:/var/lib/headscale`,
    ]);
    expect(doc.services.headscale.tmpfs).toEqual(["/var/run/headscale"]);
    expect(doc.services.headscale.environment.GOMEMLIMIT).toBe("204MiB");
    expect(doc.services.headscale.healthcheck.test).toEqual(["CMD", "headscale", "health"]);
    expect(doc.services.headscale.networks["opscrew-edge"]?.aliases).toEqual([
      HEADSCALE_EDGE_ALIAS,
    ]);
    expect(doc.networks["opscrew-edge"]).toEqual({ external: true });
    expect(doc.volumes[HEADSCALE_DATA_VOLUME]).toEqual({});
  });

  it("falls back to exact semver tag with comment note when upgraded beyond shipped digest pin", async () => {
    const plan = await basePlan();
    const settings = HeadscaleSchema.parse({
      enabled: true,
      version: "0.30.0",
      hostname: "hs.example.com",
    });
    const compose = renderHeadscaleAddonCompose(plan, settings);
    expect(compose).toContain("image: ghcr.io/juanfont/headscale:v0.30.0");
    expect(compose).toContain("pinned by exact semver tag only");
    expect(compose).not.toContain(":latest");
  });

  it("renders reverse proxy site files for Caddy, nginx, and OpenLiteSpeed", async () => {
    const settings = HeadscaleSchema.parse({
      enabled: true,
      version: "0.29.8",
      hostname: "hs.example.com",
    });
    const caddyFiles = renderHeadscaleProxySite(await basePlan("caddy"), settings);
    expect(caddyFiles).toHaveLength(1);
    expect(caddyFiles[0]?.filename).toBe("opscrew-headscale.caddy");
    expect(caddyFiles[0]?.content).toContain("hs.example.com");
    expect(caddyFiles[0]?.content).toContain(`reverse_proxy ${HEADSCALE_UPSTREAM}`);
    expect(caddyFiles[0]?.content).toContain("Strict-Transport-Security");

    const nginxFiles = renderHeadscaleProxySite(await basePlan("nginx"), settings);
    expect(nginxFiles).toHaveLength(1);
    expect(nginxFiles[0]?.filename).toBe("opscrew-headscale.conf");
    expect(nginxFiles[0]?.content).toContain("hs.example.com");
    expect(nginxFiles[0]?.content).toContain(HEADSCALE_UPSTREAM);
    expect(nginxFiles[0]?.content).toContain("Strict-Transport-Security");

    const olsFiles = renderHeadscaleProxySite(await basePlan("openlitespeed"), settings);
    expect(olsFiles.length).toBeGreaterThan(0);
    const olsCombined = olsFiles.map((f) => f.content).join("\n");
    expect(olsCombined).toContain("hs.example.com");
    expect(olsCombined).toContain(HEADSCALE_UPSTREAM);
  });
});
