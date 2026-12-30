// Issue #492: secops allows only the tunnel routes OpsCrew renders for a deploy plan, from its own
// copy of the rendering rules (secops can't import this package). This test renders every root
// kind with a tunnel and checks that copy against the routes the roots really give each tunnel.
import { readdir, readFile } from "node:fs/promises";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import {
  expectedTunnelIngress,
  OTHER_ROOT_CLOUDFLARE_TYPES,
  TUNNEL_ROOT_CLOUDFLARE_TYPES,
  type TunnelRoute,
} from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { testTarget } from "../__fixtures__/layouts";
import { CF_RANGES, testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { BESZEL_SUBDOMAIN, observabilityPlan } from "../addons/__fixtures__/plans";
import { MODULE_FILES } from "../generated/modules";
import { portainerTestPlan, previewGateTestPlan } from "../portainer-target/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import type { RenderContext, RenderedFile } from "../types";
import { accountVariables } from "./cloudflare-move";
import { moveLayout, renderInfra } from "./index";

/** Portainer's address as the CLI passes it (TF_VAR_portainer_origin): a documentation address. */
const PORTAINER_ORIGIN = "https://192.0.2.44:9443";

const PORTAINER = {
  access: "subdomain",
  hostname: "portainer.example.com",
  allowedEmails: ["ops@example.com"],
} as const;

/**
 * Account A, as every other test renders, with sshd's port from inspection when given and the
 * case's own context (`extra`).
 */
const ctxA = (sshPort?: number, extra: Partial<RenderContext> = {}): RenderContext =>
  testContext({
    cloudflare: testCloudflareAccount(),
    cloudflareRanges: CF_RANGES,
    ...(sshPort === undefined ? {} : { sshPort }),
    ...extra,
  });

/** An app in the user's cluster, its domain on Cloudflare. */
function clusterPlan(tunnel?: "cloudflare"): DeployPlan {
  const base = testPlan({ postgres: false, domain: "example.com", www: true });
  const { snapshots: _snapshots, ...deploy } = base.deploy;
  return DeployPlanSchema.parse({
    ...base,
    deploy,
    services: [],
    security: { ...base.security, httpAllowedFrom: "any" },
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop",
      clusterKind: "k3s",
      ...(tunnel === undefined ? {} : { tunnel }),
    },
  });
}

/** Account B, the other side of a Cloudflare move (its zone not active yet). */
const ctxB = (extra: Partial<RenderContext> = {}): RenderContext =>
  testContext({
    cloudflare: {
      zoneId: "b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0",
      accountId: "b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1",
      oneTimePinIdentityProviderId: "b2b2b2b2-b2b2-b2b2-b2b2-b2b2b2b2b2b2",
    },
    cloudflareRanges: CF_RANGES,
    ...extra,
  });

/** Every root kind, the context it needs beyond the account (`ctx`), and the tunnels it holds. */
const CASES: {
  name: string;
  plan: () => DeployPlan;
  sshPort?: number;
  ctx?: (plan: DeployPlan) => Partial<RenderContext>;
  tunnels: string[];
}[] = [
  {
    name: "a cloud server with Portainer at a subdomain",
    plan: () => testPlan({ domain: "shop.example.com", portainer: PORTAINER }),
    tunnels: ["tunnel"],
  },
  {
    name: "a cloud server with Beszel's hub at a subdomain",
    plan: () => observabilityPlan({ beszel: BESZEL_SUBDOMAIN }, { domain: "shop.example.com" }),
    tunnels: ["tunnel"],
  },
  {
    name: "a cloud server with Portainer and Beszel at subdomains",
    plan: () =>
      observabilityPlan(
        { beszel: BESZEL_SUBDOMAIN },
        { domain: "example.com", www: true, portainer: PORTAINER },
      ),
    tunnels: ["tunnel"],
  },
  {
    name: "an own server through a tunnel, with SSH alone",
    plan: () => testPlan({ provider: "own", access: "tunnel", domain: "shop.example.com" }),
    tunnels: ["tunnel"],
  },
  {
    name: "an own server through a tunnel, with www., Portainer, Beszel and sshd on 2222",
    plan: () =>
      observabilityPlan(
        { beszel: BESZEL_SUBDOMAIN },
        {
          provider: "own",
          access: "tunnel",
          domain: "example.com",
          www: true,
          portainer: PORTAINER,
        },
      ),
    sshPort: 2222,
    tunnels: ["tunnel"],
  },
  {
    name: "an own server through a tunnel, with the app's own Access (security.cloudflareAccess)",
    plan: () => {
      const base = testPlan({
        provider: "own",
        access: "tunnel",
        domain: "example.com",
        www: true,
      });
      return DeployPlanSchema.parse({
        ...base,
        security: { ...base.security, cloudflareAccess: { allowedEmails: ["ops@example.com"] } },
      });
    },
    tunnels: ["tunnel"],
  },
  {
    name: "a move between two cloud servers (ctx.layout), with Portainer at a subdomain",
    plan: () => testPlan({ domain: "shop.example.com", portainer: PORTAINER }),
    ctx: (plan) => ({ layout: moveLayout("both", testTarget("digitalocean"), plan.target) }),
    tunnels: ["tunnel"],
  },
  {
    name: "an own server, public",
    plan: () => testPlan({ provider: "own", domain: "example.com", www: true }),
    tunnels: [],
  },
  {
    name: "Portainer, web mode tunnel, the updater redeploys",
    plan: () => portainerTestPlan({ web: { mode: "tunnel" }, www: true, domain: "example.com" }),
    tunnels: ["tunnel"],
  },
  {
    name: "Portainer, web mode tunnel, Cloudflare redeploys",
    plan: () => portainerTestPlan({ web: { mode: "tunnel" }, redeploy: "cloudflare" }),
    tunnels: ["tunnel", "portainer_tunnel"],
  },
  {
    name: "Portainer, web mode proxy, Cloudflare redeploys",
    plan: () => portainerTestPlan({ web: { mode: "proxy", port: 8080 }, redeploy: "cloudflare" }),
    tunnels: ["portainer_tunnel"],
  },
  {
    name: "Portainer, Caddy with records, the updater redeploys",
    plan: () =>
      portainerTestPlan({ web: { mode: "caddy", records: true }, www: true, proxied: false }),
    tunnels: [],
  },
  {
    name: "Portainer, Caddy with records, Cloudflare redeploys",
    plan: () =>
      portainerTestPlan({ web: { mode: "caddy", records: true }, redeploy: "cloudflare" }),
    tunnels: ["portainer_tunnel"],
  },
  {
    name: "a Kubernetes cluster with a tunnel in the namespace",
    plan: () => clusterPlan("cloudflare"),
    tunnels: ["tunnel"],
  },
  {
    name: "a Kubernetes cluster with a record at its Ingress controller",
    plan: () => clusterPlan(),
    tunnels: [],
  },
  { name: "previews", plan: () => previewPlan(), tunnels: [] },
  {
    name: "previews behind the preview gate in Portainer",
    plan: () => previewGateTestPlan(),
    tunnels: ["tunnel"],
  },
];

function rootFile(files: readonly RenderedFile[], name: string): string | undefined {
  return files.find((f) => !f.path.includes("/modules/") && f.path.endsWith(`/${name}`))?.content;
}

/** A route's HCL value: a string (with `${var.<name>}` in it), `var.<name>`, `true` or `false`. */
function evaluate(expression: string, vars: Readonly<Record<string, unknown>>): unknown {
  const variable = (name: string) => {
    if (!(name in vars)) throw new Error(`the root has no value for var.${name}`);
    return vars[name];
  };
  if (expression === "true" || expression === "false") return expression === "true";
  const reference = /^var\.(\w+)$/.exec(expression)?.[1];
  if (reference !== undefined) return variable(reference);
  if (!expression.startsWith('"')) throw new Error(`unexpected route value ${expression}`);
  const literal: unknown = JSON.parse(expression);
  if (typeof literal !== "string") throw new Error(`unexpected route value ${expression}`);
  return literal.replace(/\$\{var\.(\w+)\}/g, (_match, name: string) => String(variable(name)));
}

const ROUTE_ATTRIBUTES = new Set(["hostname", "path", "service", "no_tls_verify", "protected"]);

/**
 * The ingress each `cloudflare-tunnel` module call in a root's `main.tf` gives its tunnel config, by
 * the config's address: its `routes` with the root's variables, as the module writes them (checked
 * below), then the catch-all.
 */
function renderedIngress(
  main: string,
  vars: Readonly<Record<string, unknown>>,
): Map<string, TunnelRoute[]> {
  const tunnels = new Map<string, TunnelRoute[]>();
  const calls = main.matchAll(
    /^module "([\w-]+)" \{\n {2}source = "\.\.\/modules\/cloudflare-tunnel"\n([\s\S]*?)^\}$/gm,
  );
  for (const [, name, body = ""] of calls) {
    const routes = /^ {2}routes = \[\n([\s\S]*?)^ {2}\]$/m.exec(body)?.[1];
    if (routes === undefined) throw new Error(`module "${name}" has no routes`);
    const ingress: TunnelRoute[] = [];
    for (const [, object = ""] of routes.matchAll(/\{((?:"(?:[^"\\]|\\.)*"|[^{}"])*)\}/g)) {
      const attributes = new Map<string, unknown>();
      for (const [, key = "", value = ""] of object.matchAll(
        /(\w+)\s*=\s*("(?:[^"\\]|\\.)*"|[\w.]+)/g,
      )) {
        if (!ROUTE_ATTRIBUTES.has(key)) throw new Error(`a route of "${name}" sets ${key}`);
        attributes.set(key, evaluate(value, vars));
      }
      const textOf = (key: string): string => {
        const value = attributes.get(key);
        if (typeof value !== "string") throw new Error(`a route of "${name}" has no ${key}`);
        return value;
      };
      ingress.push({
        hostname: textOf("hostname"),
        path: attributes.has("path") ? textOf("path") : null,
        service: textOf("service"),
        origin_request: attributes.get("no_tls_verify") === true ? { no_tls_verify: true } : null,
      });
    }
    ingress.push({ hostname: null, path: null, service: "http_status:404", origin_request: null });
    tunnels.set(`module.${name}.cloudflare_zero_trust_tunnel_cloudflared_config.this`, ingress);
  }
  return tunnels;
}

/** The Cloudflare resource types the HCL in `texts` declares, sorted. */
function cloudflareTypes(texts: Iterable<string>): string[] {
  const types = [...texts].flatMap((text) =>
    [...text.matchAll(/\bresource "(cloudflare_\w+)"/g)].map(([, type = ""]) => type),
  );
  return [...new Set(types)].sort();
}

describe("secops's Cloudflare types match what OpsCrew renders (#492, round 5, N2)", () => {
  it("lists every type a module or a root renderer declares, and no other", async () => {
    const here = new URL("./", import.meta.url);
    const renderers = (await readdir(here)).filter(
      (f) => f.endsWith(".ts") && !f.includes(".test."),
    );
    const sources = await Promise.all(renderers.map((f) => readFile(new URL(f, here), "utf8")));
    expect(cloudflareTypes([...Object.values(MODULE_FILES), ...sources])).toEqual(
      [...TUNNEL_ROOT_CLOUDFLARE_TYPES, ...OTHER_ROOT_CLOUDFLARE_TYPES].sort(),
    );
  });

  it("allows beside a tunnel every type a root with one declares", () => {
    const types = CASES.filter(({ tunnels }) => tunnels.length > 0).flatMap(
      ({ plan, sshPort, ctx }) => {
        const deployPlan = plan();
        const files = renderInfra(deployPlan, ctxA(sshPort, ctx?.(deployPlan) ?? {}));
        return cloudflareTypes(files.map((file) => file.content));
      },
    );
    expect(types).toContain("cloudflare_zero_trust_tunnel_cloudflared");
    expect([...new Set(types)].filter((type) => !TUNNEL_ROOT_CLOUDFLARE_TYPES.has(type))).toEqual(
      [],
    );
  });
});

describe("secops's tunnel routes match what every root renders (#492)", () => {
  it("reads the module's ingress as the module writes it: each route, then the 404 catch-all", () => {
    const config =
      /resource "cloudflare_zero_trust_tunnel_cloudflared_config" "this" \{\n {2}account_id = var\.account_id\n {2}tunnel_id {2}= cloudflare_zero_trust_tunnel_cloudflared\.this\.id\n\n {2}config = \{\n(?: {4}#.*\n)*( {4}ingress = concat\([\s\S]*?\n {4}\)\n) {2}\}\n\}/.exec(
        MODULE_FILES["cloudflare-tunnel/main.tf"] ?? "",
      );
    expect(config?.[1]).toBe(
      [
        "    ingress = concat(",
        "      [",
        "        for route in var.routes : {",
        "          hostname       = route.hostname",
        "          path           = route.path",
        "          service        = route.service",
        "          origin_request = route.no_tls_verify ? { no_tls_verify = true } : null",
        "        }",
        "      ],",
        "      [",
        "        {",
        "          hostname       = null",
        "          path           = null",
        '          service        = "http_status:404"',
        "          origin_request = null",
        "        },",
        "      ],",
        "    )",
        "",
      ].join("\n"),
    );
  });

  for (const { name, plan, sshPort, ctx: caseCtx, tunnels } of CASES) {
    it(`expects exactly the routes of ${name}, in its account and after a move`, () => {
      const deployPlan = plan();
      const extra = caseCtx?.(deployPlan) ?? {};
      for (const [account, ctx] of [
        ["A", ctxA(sshPort, extra)],
        ["B", ctxB(extra)],
      ] as const) {
        const files = renderInfra(deployPlan, ctx);
        const tfvars: Record<string, unknown> = JSON.parse(
          rootFile(files, "terraform.tfvars.json") ?? "{}",
        );
        const vars: Record<string, unknown> = {
          ...tfvars,
          ...(account === "B" ? accountVariables(tfvars, ctx, { pendingZone: true }) : {}),
          portainer_origin: PORTAINER_ORIGIN,
        };
        const rendered = renderedIngress(rootFile(files, "main.tf") ?? "", vars);
        expect([...rendered.keys()], account).toEqual(
          tunnels.map(
            (module) => `module.${module}.cloudflare_zero_trust_tunnel_cloudflared_config.this`,
          ),
        );
        const expected = expectedTunnelIngress(deployPlan, (variable) => vars[variable]);
        expect(Object.fromEntries(expected), account).toStrictEqual(Object.fromEntries(rendered));
      }
    });
  }
});
