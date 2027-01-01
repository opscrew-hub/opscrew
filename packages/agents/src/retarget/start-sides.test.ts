import { readFile } from "node:fs/promises";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { OwnServerAnswers } from "../interview/own-server";
import type { PortainerAnswers } from "../interview/portainer";
import {
  readServerAddresses,
  recordOwnServer,
  recordPortainerConnection,
  serverAddressesFile,
  updateServerAddresses,
} from "../shared";
import {
  ED25519_FINGERPRINT,
  FakeHostServer,
  fakePortainer,
  freshFacts,
  type MoveHarness,
  moveHarness,
  OLD_IPV4,
  OLD_IPV6,
  ownRunner,
  PORTAINER_CERT,
  PORTAINER_TOKEN,
  PORTAINER_URL,
  portainerServices,
  preparedServerFacts,
  ScriptedRunner,
} from "../testing";
import { NEW_IPV4, PORTAINER } from "./__fixtures__/pairs";
import { abortRetarget } from "./abort";
import { runRetarget } from "./run";
import { startMove } from "./start";
import type { RetargetOptions, RetargetServices, RetargetSummary } from "./types";

/** The move's state on this computer and in the repository: what a refusal leaves as it was. */
async function snapshot(h: MoveHarness): Promise<string> {
  const local = await readFile(serverAddressesFile(h.paths), "utf8").catch(() => "");
  return `${await readFile(h.paths.files.plan, "utf8")}\n${local}`;
}

/** The new own server's answers: reachable, served directly. */
const OWN_ANSWERS: OwnServerAnswers = {
  host: NEW_IPV4,
  port: 22,
  user: "root",
  agent: true,
  reachable: true,
  serve: "dns-only",
};

/** The new Portainer's answers: web mode caddy with the updater. */
const PORTAINER_ANSWERS: PortainerAnswers = {
  url: PORTAINER_URL,
  certFingerprint: PORTAINER_CERT.fingerprint,
  environmentId: 3,
  environmentName: "local",
  arch: "amd64",
  redeploy: "updater",
  web: { mode: "caddy" },
};

const own = (access: "public" | "tunnel") => ({
  provider: "own",
  mode: "vps-compose",
  arch: "amd64",
  access,
  edge: "caddy",
});
const portainer = (web: object) => ({
  provider: "portainer",
  mode: "portainer-stack",
  environmentId: 3,
  arch: "amd64",
  redeploy: "updater",
  web,
});

/** A copy of each snapshot off the server. */
const OFFSITE = { provider: "r2", bucket: "shop-backups", days: 90 } as const;

/** Runs `opscrew retarget` with the harness's services and `options`; the error it stops with. */
async function refused(h: MoveHarness, options: RetargetOptions): Promise<OpsCrewError> {
  const error = await runRetarget(h.deps, { services: h.services, ...options }).catch(
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe.skipIf(!findExecutable("git"))("startMove: every refusal comes before any change", () => {
  it.each([
    {
      what: "scaling",
      has: { scaling: { crashLoopRollback: { app: "shop", environment: "prod" } } },
      says: ["scaling is refused with a Portainer target", "remove scaling"],
    },
    {
      what: "a companion's public port",
      has: {
        deploy: { strategy: "recreate", drainSeconds: 30 },
        companions: [
          {
            name: "mail",
            image: {
              repository: "mailcow/postfix",
              tag: "1.76",
              digest: `sha256:${"a".repeat(64)}`,
            },
            memoryMb: 256,
            publicPorts: [{ port: 25, protocol: "tcp", purpose: "SMTP" }],
          },
        ],
      },
      says: ["target.provider is refused with", "remove companions[].publicPorts"],
    },
  ])("what the plan has and a Portainer can't take: $what", async ({ has, says }) => {
    const h = await moveHarness();
    h.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
    await writeArtifact("plan", h.paths.files.plan, DeployPlanSchema.parse({ ...h.plan, ...has }));
    const before = await snapshot(h);
    let asked = 0;
    const error = await refused(h, {
      services: { ...h.services, portainer: portainerServices(h.hosts.docker(PORTAINER)) },
      to: "portainer",
      portainer: PORTAINER_ANSWERS,
      portainerAddress: { ipv4: NEW_IPV4 },
      confirmStart: async () => {
        asked++;
        return true;
      },
    });
    expect(error.code).toBe("PHASE_PRECONDITION");
    for (const text of ["shop can't move to your Portainer", ...says, "Nothing was changed."]) {
      expect(error.message).toContain(text);
    }
    // The file is fine where the app runs now, so nothing calls it invalid.
    expect(error.message).not.toContain("is not valid");
    expect(error.hint).toContain("`opscrew provision`");
    expect(asked).toBe(0);
    expect(h.handler.requests).toEqual([]);
    expect(h.events.filter((e) => e.type === "remote")).toEqual([]);
    expect(await snapshot(h)).toBe(before);
  });

  it.each([
    {
      what: "an own old side served through a Cloudflare Tunnel",
      target: own("tunnel"),
      options: {},
      says: "is served through a Cloudflare Tunnel",
    },
    {
      what: "a Portainer old side reached through a Cloudflare Tunnel",
      target: portainer({ mode: "tunnel" }),
      options: {},
      says: "is reached through a Cloudflare Tunnel",
    },
    {
      what: "a Portainer old side behind the user's proxy with Cloudflare DNS",
      target: portainer({ mode: "proxy", port: 8080 }),
      options: {},
      says: "behind your own proxy with its DNS on Cloudflare",
    },
    {
      what: "an app with Portainer on a subdomain, through a Cloudflare Tunnel",
      addon: {
        enabled: true,
        version: "2.33.1",
        access: "subdomain",
        hostname: "portainer.example.com",
        allowedEmails: ["owner@example.com"],
      },
      options: { to: "own", ownServer: OWN_ANSWERS },
      says: "has Portainer or Beszel's hub on a subdomain, through a Cloudflare Tunnel",
    },
    {
      what: "an app behind an edge in front of OpsCrew Managed DNS (#599)",
      dns: {
        provider: "dnssrv",
        edge: "bunny",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
        www: false,
      },
      options: { to: "own", ownServer: OWN_ANSWERS },
      says: "OpsCrew can switch Bunny.net's origin server only between servers it creates at a cloud provider",
    },
    {
      what: "an app behind Gcore with its DNS elsewhere (#607)",
      dns: {
        provider: "none",
        edge: "gcore",
        domain: "shop.example.com",
        proxied: true,
        www: false,
      },
      options: { to: "own", ownServer: OWN_ANSWERS },
      says: "OpsCrew can switch Gcore's origin server only between servers it creates at a cloud provider",
    },
    {
      what: "an app whose records are at Bunny, with no edge in front (#607)",
      dns: {
        provider: "bunny",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: false,
        www: false,
      },
      open: true,
      options: { to: "own", ownServer: OWN_ANSWERS },
      says: "OpsCrew can switch them only between servers it creates at a cloud provider",
    },
    {
      what: "a new own server reached through a tunnel",
      options: { to: "own", ownServer: { ...OWN_ANSWERS, reachable: false } },
      says: "Your new server would serve the app through a Cloudflare Tunnel",
    },
    {
      what: "a new Portainer reached through a tunnel",
      options: {
        to: "portainer",
        portainer: { ...PORTAINER_ANSWERS, web: { mode: "tunnel" } },
        portainerAddress: { ipv4: NEW_IPV4 },
      },
      says: "Your Portainer would reach the app through a Cloudflare Tunnel",
    },
    {
      what: "a new Portainer behind the user's proxy with Cloudflare DNS",
      options: {
        to: "portainer",
        portainer: { ...PORTAINER_ANSWERS, web: { mode: "proxy", port: 8080 } },
        portainerAddress: { ipv4: NEW_IPV4 },
      },
      says: "behind your own proxy with its DNS on Cloudflare",
    },
    {
      what: "a Portainer Swarm old side",
      target: { ...portainer({ mode: "caddy" }), swarm: true },
      options: { to: "own", ownServer: OWN_ANSWERS },
      says: "runs on a Docker Swarm in your Portainer, and OpsCrew doesn't move an app to or from a Swarm yet",
    },
    {
      what: "a new Portainer on a Docker Swarm",
      options: {
        to: "portainer",
        portainer: { ...PORTAINER_ANSWERS, swarm: true },
        portainerAddress: { ipv4: NEW_IPV4 },
      },
      says: "The Portainer environment you picked is a Docker Swarm, and OpsCrew doesn't move an app to or from a Swarm yet",
    },
    {
      what: "a move to the user's server without its answers",
      options: { to: "own" },
      says: "OpsCrew needs the answers about your new server",
    },
    {
      what: "a move to Portainer without the address its Caddy serves on",
      options: { to: "portainer", portainer: PORTAINER_ANSWERS },
      says: "the public address of your Portainer host",
    },
    {
      what: "a move to the provider the app runs on",
      options: { to: "hetzner" },
      says: "already runs on Hetzner Cloud",
    },
  ] as const)("refuses $what, changing nothing", async ({ options, says, ...rest }) => {
    const h = await moveHarness();
    if ("target" in rest) {
      await writeArtifact(
        "plan",
        h.paths.files.plan,
        DeployPlanSchema.parse({
          ...h.plan,
          target: rest.target,
          dns: { ...h.plan.dns, proxied: false },
        }),
      );
    }
    if ("dns" in rest) {
      await writeArtifact(
        "plan",
        h.paths.files.plan,
        DeployPlanSchema.parse({
          ...h.plan,
          dns: rest.dns,
          security: { ...h.plan.security, httpAllowedFrom: "open" in rest ? "any" : "edge" },
        }),
      );
    }
    if ("addon" in rest) {
      await writeArtifact(
        "plan",
        h.paths.files.plan,
        DeployPlanSchema.parse({
          ...h.plan,
          portainer: rest.addon,
          dns: { ...h.plan.dns, zone: "example.com" },
        }),
      );
    }
    const before = await snapshot(h);
    const error = await refused(h, options as RetargetOptions);
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(says);
    expect(error.message).toContain("Nothing was changed.");
    expect(await snapshot(h)).toBe(before);
    expect(h.events).toEqual([]);
  });

  it("refuses to move an app that is closed for maintenance (107)", async () => {
    const h = await moveHarness();
    h.hosts.host(OLD_IPV4).closed = true;
    const before = await snapshot(h);
    const error = await refused(h, {});
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("The app is closed for maintenance"),
      hint: expect.stringContaining("opscrew maintenance off"),
    });
    expect(await snapshot(h)).toBe(before);
    expect(h.events.map((event) => (event.type === "remote" ? event.op : event.type))).toEqual([
      "closed?",
    ]);
  });

  it("refuses this computer, a move between two Portainers and the same own server", async () => {
    const h = await moveHarness();
    const { region: _region, ...answers } = await readArtifact(
      "requirements",
      h.paths.files.requirements,
    );
    await writeArtifact("requirements", h.paths.files.requirements, {
      ...answers,
      provider: "localhost",
    });
    expect(await refused(h, {})).toMatchObject({
      message: expect.stringContaining("This computer runs a copy of the app"),
      hint: expect.stringContaining("opscrew env add"),
    });

    const p = await moveHarness();
    await writeArtifact(
      "plan",
      p.paths.files.plan,
      DeployPlanSchema.parse({
        ...p.plan,
        target: portainer({ mode: "caddy" }),
        dns: { ...p.plan.dns, proxied: false },
      }),
    );
    await recordPortainerConnection(p.paths, {
      ...PORTAINER_ANSWERS,
      created: { stacks: [{ id: 7, name: "opscrew-shop", role: "app" }], volumes: [] },
    });
    const before = await snapshot(p);
    const two = await refused(p, {
      to: "portainer",
      portainer: { ...PORTAINER_ANSWERS, environmentId: 5 },
      portainerAddress: { ipv4: NEW_IPV4 },
    });
    expect(two.message).toContain("between two Portainer environments");
    expect(two.message).toContain("Nothing was changed.");
    expect(await snapshot(p)).toBe(before);

    const o = await moveHarness();
    await writeArtifact(
      "plan",
      o.paths.files.plan,
      DeployPlanSchema.parse({ ...o.plan, target: own("public") }),
    );
    await recordOwnServer(o.paths, { ...OWN_ANSWERS, host: OLD_IPV4 });
    await updateServerAddresses(o.paths, (current) => ({
      ...current,
      deployment: { ipv4: OLD_IPV4 },
    }));
    const kept = await snapshot(o);
    const same = await refused(o, { to: "own", ownServer: { ...OWN_ANSWERS, host: OLD_IPV4 } });
    expect(same.message).toContain("already runs on that server");
    expect(await snapshot(o)).toBe(kept);
  });

  it("refuses a move from a server at home and to one, before any change", async () => {
    const says =
      "retarget can't move an app to or from a server at home yet: destroy it there and provision the other target, or add an environment. Nothing was changed.";

    const from = await moveHarness();
    await writeArtifact(
      "plan",
      from.paths.files.plan,
      DeployPlanSchema.parse({
        ...from.plan,
        target: { ...own("public"), home: { ipv4: true } },
        environment: { ...from.plan.environment, runner: "server" },
      }),
    );
    await recordOwnServer(from.paths, { ...OWN_ANSWERS, host: OLD_IPV4 });
    const kept = await snapshot(from);
    const away = await refused(from, { to: "hetzner" });
    expect(away.code).toBe("PHASE_PRECONDITION");
    expect(away.message).toBe(says);
    expect(await snapshot(from)).toBe(kept);
    expect(from.events).toEqual([]);

    const to = await moveHarness();
    const before = await snapshot(to);
    const { reachable: _reachable, ...answers } = OWN_ANSWERS;
    const ownServer: OwnServerAnswers = { ...answers, home: {} };
    const home = await refused(to, { to: "own", ownServer });
    expect(home.code).toBe("PHASE_PRECONDITION");
    expect(home.message).toBe(says);
    expect(await snapshot(to)).toBe(before);
    expect(to.events).toEqual([]);
  });

  it("refuses an Edge Agent environment when it inspects the new side, before any change there or in the cloud", async () => {
    const h = await moveHarness();
    h.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
    const portainer = fakePortainer({ token: PORTAINER_TOKEN, environmentType: 4 });
    const services: RetargetServices = {
      ...h.services,
      portainer: portainerServices(h.hosts.docker(PORTAINER), { portainer }),
    };
    const error = await runRetarget(h.deps, {
      services,
      to: "portainer",
      portainer: PORTAINER_ANSWERS,
      portainerAddress: { ipv4: NEW_IPV4 },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("is an Edge agent environment"),
    });
    expect(portainer.mutations()).toEqual([]);
    // Only a look whether the app is closed for maintenance.
    expect(h.events.flatMap((e) => (e.type === "remote" ? [e.op] : []))).toEqual(["closed?"]);
    // Only the old server's moves-only rename in the infrastructure state was applied.
    expect(
      h.events.filter((e) => e.type === "apply").map((e) => [e.creates, e.updates, e.deletes]),
    ).toEqual([[[], [], []]]);
  });
});

describe.skipIf(!findExecutable("git"))("startMove: the new side must run the app", () => {
  it("refuses a Portainer of another architecture than the app's image, changing nothing", async () => {
    const h = await moveHarness();
    h.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
    const before = await snapshot(h);
    const error = await refused(h, {
      services: { ...h.services, portainer: portainerServices(h.hosts.docker(PORTAINER)) },
      to: "portainer",
      portainer: { ...PORTAINER_ANSWERS, arch: "arm64" },
      portainerAddress: { ipv4: NEW_IPV4 },
    });
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "Your Portainer environment runs on arm64, but the app's image is built for amd64",
      ),
      hint: expect.stringContaining("opscrew design"),
    });
    expect(error.message).toContain("Nothing was changed.");
    expect(await snapshot(h)).toBe(before);
  });

  it("refuses an own server with too little memory, as design checks it, changing nothing", async () => {
    const h = await moveHarness();
    const keys = ownRunner();
    const previous = h.deps.runner;
    h.deps.runner = new ScriptedRunner(async (command, args, options) =>
      command === "ssh-keyscan"
        ? keys.run(command, args, options)
        : previous.run(command, args, options),
    );
    const before = await snapshot(h);
    const error = await refused(h, {
      services: {
        ...h.services,
        own: { host: new FakeHostServer(freshFacts({ memoryGb: 0.25 })), homeDir: h.root },
      },
      to: "own",
      ownServer: OWN_ANSWERS,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("Your new server is too small for shop");
    expect(error.message).toContain("memory");
    expect(error.message).toContain("Nothing was changed.");
    expect(await snapshot(h)).toBe(before);
  });

  it("refuses an own server of another architecture than OpsCrew's PHP Dockerfile, saying what to remove (083)", async () => {
    const h = await moveHarness();
    const plan = await readArtifact("plan", h.paths.files.plan);
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      app: {
        ...plan.app,
        build: {
          builder: "generated-dockerfile",
          chosen: "auto",
          reason: "PHP-FPM.",
          runtime: { language: "php", version: "8.4" },
          probe: "php",
          phpRuntime: "php-fpm",
          phpVersion: "8.4",
        },
      },
    });
    const keys = ownRunner();
    const previous = h.deps.runner;
    h.deps.runner = new ScriptedRunner(async (command, args, options) =>
      command === "ssh-keyscan"
        ? keys.run(command, args, options)
        : previous.run(command, args, options),
    );
    const before = await snapshot(h);
    const error = await refused(h, {
      services: {
        ...h.services,
        own: { host: new FakeHostServer(freshFacts({ arch: "arm64" })), homeDir: h.root },
      },
      to: "own",
      ownServer: OWN_ANSWERS,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("is rendered for amd64, and the new side runs arm64");
    expect(error.hint).toBe(
      "Move the app to an amd64 server, or, before the move, remove app.build.phpRuntime and its php* settings from opscrew/plan.yaml, then run opscrew design and opscrew adapt.",
    );
    expect(await snapshot(h)).toBe(before);
  });
});

describe.skipIf(!findExecutable("git"))("startMove onto the user's own server or Portainer", () => {
  it("records the own server's answers, inspects it, and starts with the data's sizes and what starts empty", async () => {
    const h = await moveHarness();
    const services: RetargetServices = {
      ...h.services,
      own: { host: new FakeHostServer(preparedServerFacts(h.paths.projectId)), homeDir: h.root },
    };
    const keys = ownRunner();
    const previous = h.deps.runner;
    h.deps.runner = new ScriptedRunner(async (command, args, options) =>
      command === "ssh-keyscan"
        ? keys.run(command, args, options)
        : previous.run(command, args, options),
    );
    let summary: RetargetSummary | undefined;
    const declined = await runRetarget(h.deps, {
      services,
      to: "own",
      ownServer: OWN_ANSWERS,
      hostKey: ED25519_FINGERPRINT,
      confirmStart: async (s) => {
        summary = s;
        return false;
      },
    }).catch((e: unknown) => e);
    expect(declined).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(summary).toMatchObject({
      to: { provider: "own", arch: "amd64", access: "public", edge: "caddy" },
      extraMonthly: { amount: 0 },
      data: [{ owner: "db", key: "/var/lib/postgresql/data", copy: true }],
      preCopyMinutes: 8,
      expectedDowntimeMinutes: 2,
    });
    expect(summary?.steps[1]).toContain("Set up your new server for the app with a host plan");
    expect(h.reporter.text()).toContain(
      "Moving shop from Hetzner Cloud (cx23 in nbg1) to your new server",
    );
    // Declined: the answers recorded for the inspection are forgotten again.
    expect((await readServerAddresses(h.paths)).own).toBeUndefined();
    expect((await readArtifact("plan", h.paths.files.plan)).retarget).toBeUndefined();

    const session = await startMove(h.deps, h.plan, {
      services,
      to: "own",
      ownServer: OWN_ANSWERS,
      hostKey: ED25519_FINGERPRINT,
      empty: ["db"],
    });
    expect(session.plan.retarget).toMatchObject({ step: "started", empty: ["db"] });
    expect(session.plan.target).toMatchObject({ provider: "own", access: "public" });
    const recorded = await readServerAddresses(h.paths);
    expect(recorded.own).toMatchObject({ host: NEW_IPV4, hostKey: ED25519_FINGERPRINT });
    expect(recorded.retarget?.from).toEqual({ ipv4: OLD_IPV4, ipv6: OLD_IPV6 });
    expect(await readFile(h.paths.files.plan, "utf8")).not.toContain(NEW_IPV4);
    expect(h.reporter.text()).not.toContain(NEW_IPV4);
  });

  it("records the Portainer's answers and the address its records point to, with records OpsCrew manages", async () => {
    const h = await moveHarness();
    h.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
    const services: RetargetServices = {
      ...h.services,
      portainer: portainerServices(h.hosts.docker(PORTAINER)),
    };
    let summary: RetargetSummary | undefined;
    const stream = {
      name: "stream",
      kind: "kafka",
      version: "4.1",
      enabled: true,
      reason: "the app uses it",
      licence: "Apache-2.0",
      memoryMb: 1024,
    };
    const plan = DeployPlanSchema.parse({
      ...h.plan,
      services: [...h.plan.services, stream],
      deploy: { ...h.plan.deploy, keepSnapshots: 5, snapshotStop: ["stream"] },
      snapshots: { schedule: { every: "daily", keep: 7, stop: ["stream"] } },
    });
    const session = await startMove(h.deps, plan, {
      services,
      to: "portainer",
      portainer: PORTAINER_ANSWERS,
      portainerAddress: { ipv4: NEW_IPV4 },
      confirmStart: async (s) => {
        summary = s;
        return true;
      },
    });
    expect(session.plan.target).toMatchObject({
      provider: "portainer",
      environmentId: 3,
      web: { mode: "caddy", records: true },
    });
    // A Portainer stops no service for a copy, which the summary says before the start (#785).
    expect(session.plan.deploy.keepSnapshots).toBe(5);
    expect(session.plan.deploy).not.toHaveProperty("snapshotStop");
    expect(summary?.changes).toContain(
      "deploy.snapshotStop (stream) is left out: OpsCrew stops no service for a copy on a Portainer target.",
    );
    expect(session.plan.snapshots).toEqual({ schedule: { every: "daily", keep: 7 } });
    expect(summary?.changes).toContain(
      "snapshots.schedule.stop (stream) is left out: OpsCrew stops no service for a copy on a Portainer target.",
    );
    // About 15 MB/s through Portainer's proxy: 50 MB fit in a first minute, copied while the
    // app serves, and again in the window.
    expect(summary?.preCopyMinutes).toBe(3);
    expect(summary?.expectedDowntimeMinutes).toBe(2);
    expect(summary?.steps[2]).toContain("set up the app's stacks there");
    const recorded = await readServerAddresses(h.paths);
    expect(recorded.portainer).toMatchObject({ environmentId: 3 });
    expect(recorded.retarget).toMatchObject({ next: { ipv4: NEW_IPV4 } });
    expect(h.reporter.text()).not.toContain(new URL(PORTAINER_URL).hostname);
  });

  it.each([
    { what: "gives the schedule its list of services back", changed: {}, earlier: false },
    {
      what: "keeps the copy off the server turned on during it",
      changed: { schedule: { every: "6h", keep: 7 }, offsite: OFFSITE },
      earlier: false,
    },
    {
      what: "leaves a schedule off that was turned off during it",
      changed: { schedule: undefined, offsite: OFFSITE },
      earlier: false,
    },
    { what: "says what an earlier version's move didn't record", changed: {}, earlier: true },
  ])("an aborted move to a Portainer $what (#785)", async ({ changed, earlier }) => {
    const h = await moveHarness();
    h.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
    const services: RetargetServices = {
      ...h.services,
      portainer: portainerServices(h.hosts.docker(PORTAINER)),
    };
    const service = { enabled: true, reason: "the app uses it", memoryMb: 1024 };
    const before = DeployPlanSchema.parse({
      ...h.plan,
      services: [
        ...h.plan.services,
        { ...service, name: "stream", kind: "kafka", version: "4.3", licence: "Apache-2.0" },
      ],
      deploy: { ...h.plan.deploy, snapshotStop: ["stream"] },
      snapshots: { schedule: { every: "daily", keep: 7, stop: ["stream"] } },
    });
    await writeArtifact("plan", h.paths.files.plan, before);
    await startMove(h.deps, before, {
      services,
      to: "portainer",
      portainer: PORTAINER_ANSWERS,
      portainerAddress: { ipv4: NEW_IPV4 },
    });
    const moving = await readArtifact("plan", h.paths.files.plan);
    expect(moving.snapshots).toEqual({ schedule: { every: "daily", keep: 7 } });
    const { scheduleStop, ...from } = moving.retarget?.from ?? { scheduleStop: undefined };
    expect(scheduleStop).toEqual(["stream"]);
    // The settings changed during the move, and the record as the earlier version wrote it.
    const { schedule, ...rest } = { ...moving.snapshots, ...changed };
    const snapshots = { ...rest, ...(schedule === undefined ? {} : { schedule }) };
    await writeArtifact(
      "plan",
      h.paths.files.plan,
      DeployPlanSchema.parse({
        ...moving,
        snapshots,
        retarget: { ...moving.retarget, from: earlier ? from : moving.retarget?.from },
      }),
    );

    expect(await abortRetarget(h.deps, { services, confirm: h.confirm })).toMatchObject({
      step: "aborted",
    });
    const restored = await readArtifact("plan", h.paths.files.plan);
    expect(restored.retarget).toBeUndefined();
    expect(restored.deploy.snapshotStop).toEqual(["stream"]);
    const said =
      "If they stopped stream before the move, name that again in snapshots.schedule.stop of opscrew/plan.yaml, then run `opscrew provision`.";
    if (earlier) {
      expect(restored.snapshots).toEqual(snapshots);
      expect(h.reporter.text()).toContain(said);
    } else {
      expect(restored.snapshots).toEqual(
        schedule === undefined
          ? snapshots
          : { ...snapshots, schedule: { ...schedule, stop: ["stream"] } },
      );
      expect(h.reporter.text()).not.toContain("snapshots.schedule.stop of");
    }
  });

  it.each([
    { reason: "rollback", image: `sha256:${"c".repeat(64)}`, commit: "1".repeat(40) },
    { reason: "rotation", hash: "c".repeat(64) },
  ])(
    "to a Portainer, whose stacks OpsCrew sets up itself, with a $reason's pause",
    async (entry) => {
      const h = await moveHarness();
      h.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
      const pause = JSON.stringify({
        "shop/prod": { ...entry, since: "2026-10-13T11:00:00.000Z" },
      });
      h.github.variables.set(DEPLOY_PAUSED_VARIABLE, pause);
      const started = startMove(h.deps, h.plan, {
        services: { ...h.services, portainer: portainerServices(h.hosts.docker(PORTAINER)) },
        to: "portainer",
        portainer: PORTAINER_ANSWERS,
        portainerAddress: { ipv4: NEW_IPV4 },
      });
      if (entry.reason === "rollback") {
        expect((await started).plan.retarget).toMatchObject({ step: "started" });
      } else {
        // The window needs the deploys to itself, so a rotation still ends first.
        await expect(started).rejects.toThrow("for a credential rotation");
      }
      expect(h.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(pause);
    },
  );
});
