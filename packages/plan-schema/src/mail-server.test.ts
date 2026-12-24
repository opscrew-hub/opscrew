import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allPublicPortsOf,
  DeclaredAppSchema,
  DeployPlanSchema,
  firewallPortsOf,
  MAIL_SERVER_PORTS,
  MailServerSchema,
  mailServerEnabled,
  serverPublicPortsOf,
} from "./index";
import { setMailServerEnabledForTests } from "./testing";

const MAIL = {
  runtime: "mailcow",
  hostname: "mail.example.com",
  domain: "example.com",
  timezone: "Europe/Berlin",
};

const HETZNER = {
  provider: "hetzner",
  mode: "vps-compose",
  location: "fsn1",
  serverType: "cx32",
  backups: true,
};
const BUILD = {
  builder: "own-dockerfile",
  chosen: "auto",
  reason: "The repository has a Dockerfile.",
  runtime: { language: "other" },
  probe: "none",
};
const OWN = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };

function mailPlan(edit: Record<string, unknown> = {}, app: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    app: { name: "mail", env: [], healthCheck: { kind: "process" }, ...app },
    target: HETZNER,
    dns: { provider: "cloudflare", domain: "mail.example.com", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    deploy: { strategy: "recreate" },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-23T00:00:00.000Z",
    },
    mailServer: MAIL,
    ...edit,
  };
}

/** The plan's issues as `path: message`. */
function issues(value: unknown): string[] {
  return (DeployPlanSchema.safeParse(value).error?.issues ?? []).map(
    (issue) => `${issue.path.join(".")}: ${issue.message}`,
  );
}

describe("the mail server's release gate", () => {
  it("is open: this release takes a plan with mailServer", () => {
    expect(mailServerEnabled()).toBe(true);
    expect(issues(mailPlan())).toEqual([]);
  });

  it("refuses any plan with mailServer once closed", () => {
    const restore = setMailServerEnabledForTests(false);
    try {
      const found = issues(mailPlan());
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^mailServer: isn't available in this version of OpsCrew yet/);
    } finally {
      restore();
    }
  });

  it("leaves a plan without mailServer as it is (SC-10304)", () => {
    const { mailServer: _mail, ...rest } = mailPlan({ dns: { provider: "none", proxied: false } });
    const plan = DeployPlanSchema.parse(rest);
    expect(plan).not.toHaveProperty("mailServer");
    expect(allPublicPortsOf(plan)).toEqual([]);
  });
});

describe("mailServer with the gate open (103)", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setMailServerEnabledForTests(true);
  });
  afterEach(() => restore());

  it.each([
    ["a server OpsCrew creates", {}],
    ["a server the user owns", { target: OWN }],
    ["DNS the user manages", { dns: { provider: "none", domain: MAIL.hostname, proxied: false } }],
  ])("takes %s, with mailcow's documented ports", (_what, edit) => {
    const plan = DeployPlanSchema.parse(mailPlan(edit));
    expect(plan.mailServer).toEqual(MAIL);
    expect(plan.app.build).toBeUndefined();
    const ports = [25, 80, 110, 143, 443, 465, 587, 993, 995, 4190];
    expect(MAIL_SERVER_PORTS.map(({ port }) => port)).toEqual(ports);
    expect(allPublicPortsOf(plan)).toEqual(MAIL_SERVER_PORTS);
    // The web rules every server has already open 80 and 443.
    const firewall = ports.filter((port) => port !== 80 && port !== 443);
    expect(firewallPortsOf(plan).map(({ port }) => port)).toEqual(firewall);
    expect(serverPublicPortsOf(plan)).toEqual(firewallPortsOf(plan));
  });

  it.each([
    ["a shared server", { target: { ...OWN, shares: { app: "shop", provider: "hetzner" } } }],
    ["a tunnel", { target: { ...OWN, access: "tunnel" } }],
    ["a server at home", { target: { ...OWN, home: { ipv4: true } } }],
    ["a Docker Swarm", { target: { ...OWN, swarm: true } }],
    [
      "another app's port",
      { target: { ...HETZNER, sharedPorts: [{ app: "game", port: 2001, protocol: "udp" }] } },
    ],
    ["another app's website", { target: { ...HETZNER, sharedWeb: "cloudflare" } }],
    [
      "the server's CI runner",
      { environment: { name: "staging", deploySource: { from: "main" }, runner: "server" } },
    ],
    [
      "a portainer",
      {
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 1,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "proxy", port: 8080 },
        },
      },
    ],
  ])("refuses %s, saying a mail server needs its own server", (_what, edit) => {
    const found = issues(mailPlan(edit)).filter((issue) => issue.includes("mail server"));
    expect(found.length).toBeGreaterThan(0);
  });

  it.each([
    ["build", { build: BUILD }, "app.build"],
    ["public ports", { publicPorts: [{ port: 2525, protocol: "tcp" }] }, "app.publicPorts"],
    ["a web process", { port: 3000, healthCheck: undefined }, "app.port"],
  ])("refuses an app with %s", (_what, app, path) => {
    expect(issues(mailPlan({}, app)).some((issue) => issue.startsWith(`${path}: `))).toBe(true);
  });

  it.each([
    [
      "a service",
      {
        services: [
          { name: "db", kind: "postgres", version: "17", memoryMb: 512, reason: "x", licence: "x" },
        ],
      },
      "services",
    ],
    ["storage", { storage: { files: { dir: "uploads" } } }, "storage"],
    ["the scheduled check", { observability: { check: { enabled: true } } }, "observability.check"],
    ["restore drills", { snapshots: { drills: {} } }, "snapshots.drills"],
    ["a proxied record", { dns: { ...mailPlan().dns, proxied: true } }, "dns.proxied"],
    ["another domain", { dns: { ...mailPlan().dns, domain: "www.example.com" } }, "dns.domain"],
    [
      "a zone without the mail domain",
      { dns: { ...mailPlan().dns, zone: "mail.example.com" } },
      "dns.zone",
    ],
    ["web traffic from an edge only", { security: { httpAllowedFrom: "edge" } }, "security"],
  ])("refuses %s", (_what, edit, path) => {
    expect(issues(mailPlan(edit)).some((issue) => issue.startsWith(path))).toBe(true);
  });
});

describe("the mail server's settings (FR-10301)", () => {
  const problem = (edit: Record<string, unknown>) =>
    MailServerSchema.safeParse({ ...MAIL, ...edit }).error?.issues[0]?.path.join(".");

  it.each([
    ["another runtime", { runtime: "postfix" }, "runtime"],
    ["a host outside the mail domain", { hostname: "mail.example.net" }, "hostname"],
    ["the mail domain itself as the host", { hostname: "example.com" }, "hostname"],
    ["a host name mailcow needs", { hostname: "autodiscover.example.com" }, "hostname"],
    ["an unknown time zone", { timezone: "Mars/Olympus" }, "timezone"],
    ["a time zone in the wrong case", { timezone: "europe/berlin" }, "timezone"],
    ["an offset", { timezone: "+01:00" }, "timezone"],
  ])("refuses %s", (_what, edit, path) => {
    expect(problem(edit)).toBe(path);
  });

  it.each(["UTC", "Etc/UTC", "America/Argentina/Buenos_Aires", "Asia/Kolkata"])(
    "takes the time zone %s",
    (timezone) => expect(problem({ timezone })).toBeUndefined(),
  );
});

describe("a declared mail server (FR-10301)", () => {
  it("needs nothing else, also with the gate closed", () => {
    const declared = { schemaVersion: 1, mailServer: MAIL };
    expect(DeclaredAppSchema.parse(declared)).toEqual(declared);
  });

  it.each([
    ["app", { app: { port: 3000 } }],
    ["services", { services: [{ kind: "postgres" }] }],
    ["game", { game: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } } }],
    ["storage", { storage: { files: { dir: "uploads" } } }],
  ])("refuses %s beside it", (field, more) => {
    const found = DeclaredAppSchema.safeParse({ schemaVersion: 1, mailServer: MAIL, ...more });
    expect(found.error?.issues.map((issue) => issue.path[0])).toEqual([field]);
    expect(found.error?.issues[0]?.message).toContain("mailServer");
  });
});
