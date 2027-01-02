import {
  type AppBuild,
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { RenderContext } from "../types";

/**
 * The `app.build.probe` design records for `builder` and `language` (agents' `probeFor`, for a
 * stack other than a static site, whose generated image gets `wget`).
 */
export function designProbe(
  builder: AppBuild["builder"],
  language: AppBuild["runtime"]["language"],
): NonNullable<AppBuild["probe"]> {
  switch (builder) {
    case "own-dockerfile":
      return "none";
    case "generated-dockerfile":
      if (language === "python" || language === "ruby") return language;
      if (language === "elixir") return "bash";
      return "node";
    case "buildpacks":
      return language === "ruby" ? "ruby" : "bash";
    case "railpack":
      return language === "ruby" ? "ruby" : language === "php" ? "php" : "bash";
  }
}

/** Cloudflare edge ranges used by the tests (a short, fixed subset, IPv4 then IPv6). */
export const CF_RANGES = ["173.245.48.0/20", "103.21.244.0/22", "2400:cb00::/32"];

export const PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE opscrew-deploy";

export interface TestPlanOptions {
  provider?: CloudProvider | "own";
  /** Own servers only: how the internet reaches the server (default public). */
  access?: "public" | "tunnel";
  /** Own servers only (default amd64). */
  arch?: "amd64" | "arm64";
  /** `plan.portainer`; absent means none. */
  portainer?: {
    access?: "local" | "subdomain";
    hostname?: string;
    allowedEmails?: readonly string[];
  };
  domain?: string;
  www?: boolean;
  backups?: boolean;
  postgres?: boolean;
}

/** The provider's fixture server, its monthly price and whether the price includes VAT. */
function fixtureTarget(provider: CloudProvider) {
  const { samples, offering } = cloudProvider(provider);
  return {
    location: samples.location,
    serverType: samples.serverType,
    image: offering.defaultImage,
    amount: samples.monthly,
    currency: offering.currency,
    pricesIncludeVat: samples.pricesIncludeVat,
  };
}

/** The services design writes for an app on PostgreSQL (`db`) and one on Redis (`cache`). */
export function testServices(o: { postgres?: boolean; redis?: boolean }): PlanService[] {
  return [
    ...(o.postgres
      ? [
          {
            name: "db",
            kind: "postgres",
            version: "17",
            memoryMb: 512,
            enabled: true,
            options: {},
            reason: "The app uses PostgreSQL.",
            licence: "PostgreSQL",
          } as const,
        ]
      : []),
    ...(o.redis
      ? [
          {
            name: "cache",
            kind: "valkey",
            version: "8",
            memoryMb: 128,
            enabled: true,
            options: { mode: "cache" },
            reason: "The app uses Redis.",
            licence: "BSD-3-Clause",
          } as const,
        ]
      : []),
  ];
}

/** A valid deploy plan for `shop` on the given provider (Hetzner by default). */
export function testPlan(o: TestPlanOptions = {}): DeployPlan {
  const provider = o.provider ?? "hetzner";
  const t = fixtureTarget(provider === "own" ? "hetzner" : provider);
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/api/health", env: [] },
    target:
      provider === "own"
        ? { provider, mode: "vps-compose", arch: o.arch ?? "amd64", access: o.access ?? "public" }
        : {
            provider,
            mode: "vps-compose",
            location: t.location,
            serverType: t.serverType,
            image: t.image,
            backups: o.backups ?? cloudProvider(provider).offering.providerBackups,
          },
    services: testServices({ postgres: o.postgres ?? true }),
    externalServices: o.postgres === false ? ["supabase"] : [],
    cost: {
      monthly: { amount: t.amount, currency: t.currency },
      breakdown: [{ item: "server", monthly: { amount: t.amount, currency: t.currency } }],
      pricesIncludeVat: t.pricesIncludeVat,
      source: "static",
      asOf: "2026-10-12T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: o.domain
      ? {
          provider: "cloudflare",
          domain: o.domain,
          zone: "example.com",
          proxied: true,
          www: o.www ?? false,
        }
      : { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
    ...(o.portainer === undefined
      ? {}
      : { portainer: { enabled: true, version: "2.33.1", ...o.portainer } }),
  });
}

export interface HomePlanOptions {
  /** `target.home.ipv4` (default true). */
  ipv4?: boolean;
  /** Behind Cloudflare's proxy (default true); DNS only otherwise. */
  proxied?: boolean;
  /** The DNS is elsewhere (`dns.provider: none`), so DNS only. */
  dnsElsewhere?: boolean;
  /** `environment.runner` (default `server`); `host` is the runner machine `builder`. */
  runner?: "server" | "host";
  /** Default `shop.example.com`. */
  domain?: string;
  www?: boolean;
}

/** `shop` on a server at the user's home (`target.home`). */
export function homePlan(o: HomePlanOptions = {}): DeployPlan {
  const domain = o.domain ?? "shop.example.com";
  const plan = testPlan({ provider: "own", domain });
  const proxied = (o.proxied ?? true) && o.dnsElsewhere !== true;
  const www = o.www ?? false;
  return DeployPlanSchema.parse({
    ...plan,
    target: { ...plan.target, home: { ipv4: o.ipv4 ?? true } },
    dns: o.dnsElsewhere
      ? { provider: "none", domain, proxied: false, www }
      : { ...plan.dns, proxied, www },
    security: { ...plan.security, httpAllowedFrom: proxied ? "edge" : "any" },
    environment:
      o.runner === "host"
        ? { runner: "host", runnerHost: { name: "builder", arch: "amd64" } }
        : { runner: "server" },
  });
}

export interface NoWebPlanOptions {
  provider?: CloudProvider | "own";
  healthCheck?:
    | { kind: "process" }
    | { kind: "command"; command: string; startPeriodSeconds?: number | undefined }
    | { kind: "linuxgsm"; installSeconds?: number | undefined };
  builder?: AppBuild["builder"];
  postgres?: boolean;
}

/** A valid deploy plan without a web process (`app.healthCheck`, feature 068). */
export function noWebPlan(o: NoWebPlanOptions = {}): DeployPlan {
  const provider = o.provider ?? "hetzner";
  const t = fixtureTarget(provider === "own" ? "hetzner" : provider);
  const healthCheck = o.healthCheck ?? { kind: "process" };
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: {
      name: "bot",
      healthCheck,
      ...(o.builder === undefined
        ? {}
        : {
            build: {
              builder: o.builder,
              chosen: "auto",
              reason: "Test builder",
              probe: "none",
              runtime: { language: "python", version: "3.12" },
            },
          }),
      env: [],
    },
    target:
      provider === "own"
        ? { provider, mode: "vps-compose", arch: "amd64", access: "public" }
        : {
            provider,
            mode: "vps-compose",
            location: t.location,
            serverType: t.serverType,
            image: t.image,
            backups: cloudProvider(provider).offering.providerBackups,
          },
    deploy: { strategy: "recreate", drainSeconds: 30 },
    services: testServices({ postgres: o.postgres ?? false }),
    externalServices: [],
    cost: {
      monthly: { amount: t.amount, currency: t.currency },
      breakdown: [{ item: "server", monthly: { amount: t.amount, currency: t.currency } }],
      pricesIncludeVat: t.pricesIncludeVat,
      source: "static",
      asOf: "2026-10-12T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
  });
}

/** mailcow on a server of its own (feature 103); the release's gate must be open. */
export function mailServerPlan(
  o: { provider?: CloudProvider | "own"; dns?: "cloudflare" | "none" } = {},
): DeployPlan {
  const plan = noWebPlan({ provider: o.provider ?? "hetzner" });
  const hostname = "mail.example.com";
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, name: "post" },
    dns:
      o.dns === "none"
        ? { provider: "none", domain: hostname, proxied: false }
        : { provider: "cloudflare", domain: hostname, zone: "example.com", proxied: false },
    mailServer: {
      runtime: "mailcow",
      hostname,
      domain: "example.com",
      timezone: "Europe/Berlin",
    },
  });
}

/** Fixture plan without a web process using the `process` health check (T6803). */
export function noWebProcessPlan(o: Omit<NoWebPlanOptions, "healthCheck"> = {}): DeployPlan {
  return noWebPlan({ ...o, healthCheck: { kind: "process" } });
}

/** Fixture plan without a web process using the `command` health check (T6803). */
export function noWebCommandPlan(
  command = "python -m bot.health",
  o: Omit<NoWebPlanOptions, "healthCheck"> & { startPeriodSeconds?: number | undefined } = {},
): DeployPlan {
  const { startPeriodSeconds, ...rest } = o;
  return noWebPlan({
    ...rest,
    healthCheck: {
      kind: "command",
      command,
      ...(startPeriodSeconds === undefined ? {} : { startPeriodSeconds }),
    },
  });
}

/** Render context with the fixed test deploy key. */
export function testContext(overrides: Partial<RenderContext> = {}): RenderContext {
  return {
    opscrewVersion: "0.1.0",
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: `${PUBLIC_KEY}\n`,
    ...overrides,
  };
}

/** Cloudflare render context for a zone. */
export function testCloudflare(): NonNullable<RenderContext["cloudflare"]> {
  return { zoneId: "0123456789abcdef0123456789abcdef" };
}

/** Cloudflare account id used by the tunnel and Access tests. */
export const ACCOUNT_ID = "fedcba9876543210fedcba9876543210";

/** Id of the account's one-time PIN login method used by the Portainer Access tests. */
export const ONE_TIME_PIN_ID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

/**
 * {@link testCloudflare} with the account id the tunnel and Access need, and the one-time PIN
 * login method Portainer's Access needs.
 */
export function testCloudflareAccount(
  overrides: Partial<NonNullable<RenderContext["cloudflare"]>> = {},
): NonNullable<RenderContext["cloudflare"]> {
  return {
    ...testCloudflare(),
    accountId: ACCOUNT_ID,
    oneTimePinIdentityProviderId: ONE_TIME_PIN_ID,
    ...overrides,
  };
}

/** What a container runs of a manifest's command or argument: Kubernetes' own `$(NAME)` and `$$`. */
export function asKubernetesRuns(text: string, env: Readonly<Record<string, string>> = {}): string {
  return text.replace(/\$(\$|\([^)]*\))/g, (all, next: string) =>
    next === "$" ? "$" : (env[next.slice(1, -1)] ?? all),
  );
}
