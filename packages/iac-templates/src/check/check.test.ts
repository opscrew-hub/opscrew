// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions expressions, not JavaScript templates.
import { createHash } from "node:crypto";
import {
  type DeployPlan,
  DeployPlanSchema,
  type KubernetesClusterKind,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { readCheckScript, renderGeneratedCheck } from "../../scripts/gen-modules";
import { withAccess } from "../__fixtures__/access";
import { testPlan, testServices } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { CHECK_SCRIPT } from "../generated/check";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { cloudflarePlan, ssrPlan } from "../serverless/__fixtures__/plans";
import type { RenderedFile } from "../types";
import { inEnvironment, ofApp, splitPlan } from "../workflow/__fixtures__/plans";
import {
  CHECK_LABEL,
  CHECK_WORKFLOW_FILE,
  checkEnvironmentKey,
  checkHosts,
  checkServerSecret,
  checksPods,
  podsUnreadable,
  renderCheck,
} from "./index";

type Check = NonNullable<NonNullable<DeployPlan["observability"]>["check"]>;

const PUBLIC = { owner: "example-org", name: "example-app", public: true };
const PRIVATE = { ...PUBLIC, public: false };

/** `plan` with the scheduled check on (and `check`'s settings). */
function withCheck(plan: DeployPlan, check: Check = {}): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, observability: { check: { enabled: true, ...check } } });
}

function file(files: RenderedFile[], path: string): string {
  const found = files.find((f) => f.path === path);
  if (found === undefined) throw new Error(`renderCheck wrote no ${path}.`);
  return found.content;
}

const workflowOf = (files: RenderedFile[]) => file(files, ".github/workflows/opscrew-check.yml");
const configOf = (files: RenderedFile[]) => JSON.parse(file(files, "opscrew/check/check.json"));

/** The minutes of the workflow's cron line. */
function cronMinutes(files: RenderedFile[]): number[] {
  const cron: string = parse(workflowOf(files)).on.schedule[0].cron;
  expect(cron).toMatch(/^[\d,]+ \* \* \* \*$/);
  return (cron.split(" ")[0] ?? "").split(",").map(Number);
}

/** The private repository: a server runner, a Portainer environment and a Cloudflare app. */
function privatePlans(): DeployPlan[] {
  const own = testPlan({ provider: "own", domain: "shop.example.com" });
  return [
    inEnvironment(withCheck(own, { webhook: "ntfy" }), { runner: "server" }),
    // An environment with the check off is left out.
    inEnvironment(own, { name: "staging" }),
    withCheck(ofApp(portainerTestPlan({ domain: "portal.example.com" }), "docs")),
    withCheck(ofApp(ssrPlan(), "site")),
  ];
}

describe("renderCheck", () => {
  it("renders the workflow, check.json and check.mjs for a public repository with one cloud environment", () => {
    const files = renderCheck({
      plans: [withCheck(testPlan({ domain: "example.com", www: true }))],
      repo: PUBLIC,
    });
    expect(files.map((f) => [f.path, f.kind])).toEqual([
      [".github/workflows/opscrew-check.yml", "workflow"],
      ["opscrew/check/check.json", "workflow"],
      ["opscrew/check/check.mjs", "workflow"],
    ]);
    expect(workflowOf(files)).toMatchSnapshot();
    expect(file(files, "opscrew/check/check.json")).toMatchSnapshot();
    expect(file(files, "opscrew/check/check.mjs")).toBe(CHECK_SCRIPT);
    const workflow = parse(workflowOf(files));
    expect(workflow.permissions).toEqual({ contents: "read", issues: "write" });
    expect(workflow.on.workflow_dispatch).toEqual({});
    expect(workflow.jobs.check.if).toBe("github.repository == 'example-org/example-app'");
    expect(workflow.jobs.check["timeout-minutes"]).toBe(5);
    expect(workflow.jobs.check.concurrency).toEqual({
      group: "opscrew-check",
      "cancel-in-progress": false,
    });
    expect(workflow.jobs.check.steps.at(-1)).toEqual({
      name: "Run the check",
      env: {
        GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
        OPSCREW_CHECK_PAUSED: "${{ vars.OPSCREW_CHECK_PAUSED }}",
        OPSCREW_CHECK_SSH_KEY: "${{ secrets.OPSCREW_CHECK_SSH_KEY }}",
        OPSCREW_CHECK_SERVER: "${{ secrets.OPSCREW_CHECK_SERVER }}",
      },
      run: "node opscrew/check/check.mjs",
    });
    expect(configOf(files).environments).toEqual([
      {
        key: "shop/prod",
        app: "shop",
        hosts: [
          { hostname: "example.com", healthPath: "/api/health" },
          { hostname: "www.example.com", healthPath: "/api/health" },
        ],
        server: { id: "hetzner-shop", secret: "OPSCREW_CHECK_SERVER", via: "github" },
      },
    ]);
  });

  it("renders a private repository's server runner, Portainer environment and Cloudflare app", () => {
    const files = renderCheck({ plans: privatePlans(), repo: PRIVATE });
    expect(workflowOf(files)).toMatchSnapshot();
    expect(file(files, "opscrew/check/check.json")).toMatchSnapshot();
    const config = configOf(files);
    expect(config.intervalMinutes).toBe(60);
    expect(config.webhook).toBe("ntfy");
    expect(config.public).toBe(false);
    expect(config.environments).toEqual([
      {
        key: "shop/prod",
        app: "shop",
        hosts: [{ hostname: "shop.example.com", healthPath: "/api/health" }],
        server: { id: "own-shop", via: "own-runner" },
      },
      { key: "docs/prod", hosts: [{ hostname: "portal.example.com", healthPath: "/api/health" }] },
      { key: "site/prod", hosts: [{ hostname: "docs.example.com", healthPath: "/" }] },
    ]);
    const workflow = parse(workflowOf(files));
    expect(workflow.jobs.check.steps.at(-1).env).toEqual({
      GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      OPSCREW_CHECK_PAUSED: "${{ vars.OPSCREW_CHECK_PAUSED }}",
      OPSCREW_CHECK_WEBHOOK: "${{ secrets.OPSCREW_CHECK_WEBHOOK }}",
      OPSCREW_CHECK_NTFY_TOKEN: "${{ secrets.OPSCREW_CHECK_NTFY_TOKEN }}",
    });
    const disk = workflow.jobs["disk-own-shop"];
    expect(disk["runs-on"]).toEqual(["self-hosted", "opscrew-shop-prod"]);
    expect(disk.concurrency).toEqual({
      group: "opscrew-check-disk-own-shop",
      "cancel-in-progress": false,
    });
    expect(disk.steps.at(-1).run).toBe("node opscrew/check/check.mjs --only disk:own-shop");
  });

  it("marks each hostname that belongs behind Cloudflare Access (#756)", () => {
    const plan = testPlan({ domain: "example.com", www: true });
    expect(checkHosts(withAccess(plan, { healthPath: "/" }))).toEqual([
      { hostname: "example.com", healthPath: "/", access: true },
      { hostname: "www.example.com", healthPath: "/", access: true },
    ]);
    // Also with a health path OpsCrew leaves open: the check asks for the front page beside it.
    expect(checkHosts(withAccess(plan, { healthPath: "/up" }))).toEqual([
      { hostname: "example.com", healthPath: "/up", access: true },
      { hostname: "www.example.com", healthPath: "/up", access: true },
    ]);
    expect(checkHosts(plan).some((host) => "access" in host)).toBe(false);
  });

  it("doesn't mark www on Cloudflare's hosting, which redirects before Access is asked (#756)", () => {
    const plan = cloudflarePlan();
    const site = withAccess(
      { ...plan, dns: { ...plan.dns, www: true } },
      // The check asks a site for its front page, whatever the health path.
      { healthPath: "/up" },
    );
    expect(checkHosts(site)).toEqual([
      { hostname: "docs.example.com", healthPath: "/", access: true },
      { hostname: "www.docs.example.com", healthPath: "/" },
    ]);
  });

  it("checks a runner machine's server over SSH from a job on that machine", () => {
    const cloud = withCheck(testPlan({ domain: "shop.example.com" }));
    const staging = inEnvironment(cloud, {
      name: "staging",
      runner: "host",
      runnerHost: { name: "builder", arch: "amd64" },
    });
    const files = renderCheck({ plans: [cloud, staging], repo: PRIVATE });
    expect(configOf(files).environments[1]).toEqual({
      key: "shop/staging",
      app: "shop-staging",
      hosts: [{ hostname: "staging-shop.example.com", healthPath: "/api/health" }],
      server: {
        id: "hetzner-shop-staging",
        secret: "OPSCREW_STAGING_CHECK_SERVER",
        via: "runner-host",
      },
    });
    const workflow = parse(workflowOf(files));
    expect(workflow.jobs.check.steps.at(-1).env).not.toHaveProperty("OPSCREW_STAGING_CHECK_SERVER");
    const disk = workflow.jobs["disk-hetzner-shop-staging"];
    expect(disk["runs-on"]).toEqual(["self-hosted", "opscrew-shop-staging"]);
    expect(disk.steps.at(-1).env).toEqual({
      GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
      OPSCREW_CHECK_PAUSED: "${{ vars.OPSCREW_CHECK_PAUSED }}",
      OPSCREW_CHECK_SSH_KEY: "${{ secrets.OPSCREW_CHECK_SSH_KEY }}",
      OPSCREW_STAGING_CHECK_SERVER: "${{ secrets.OPSCREW_STAGING_CHECK_SERVER }}",
    });
  });

  it("takes the interval from the first app's prod plan, else 15 when public and 60 when private", () => {
    const prod = withCheck(testPlan({ domain: "shop.example.com" }), { intervalMinutes: 30 });
    const docs = withCheck(ofApp(testPlan({ domain: "docs.example.com" }), "docs"), {});
    expect(configOf(renderCheck({ plans: [docs, prod], repo: PUBLIC })).intervalMinutes).toBe(30);
    expect(cronMinutes(renderCheck({ plans: [docs, prod], repo: PUBLIC }))).toHaveLength(2);
    // The first app's prod plan sets it even with its own check off.
    const off = DeployPlanSchema.parse({
      ...prod,
      observability: { check: { enabled: false, intervalMinutes: 10 } },
    });
    expect(configOf(renderCheck({ plans: [off, docs], repo: PRIVATE })).intervalMinutes).toBe(10);
    expect(configOf(renderCheck({ plans: [docs], repo: PUBLIC })).intervalMinutes).toBe(15);
    expect(configOf(renderCheck({ plans: [docs], repo: PRIVATE })).intervalMinutes).toBe(60);
  });

  it("runs every interval from a minute derived from the repository's name, never at :00", () => {
    for (const interval of [5, 10, 15, 20, 30, 60] as const) {
      for (const name of ["example-app", "shop", "docs", "a", "b", "c", "d", "e", "f", "g"]) {
        const repo = { owner: "example-org", name, public: true };
        const plans = [
          withCheck(testPlan({ domain: "shop.example.com" }), { intervalMinutes: interval }),
        ];
        const minutes = cronMinutes(renderCheck({ plans, repo }));
        const hash = createHash("sha256").update(`example-org/${name}`).digest().readUInt32BE(0);
        const first = 1 + (hash % (interval - 1));
        expect(minutes).toEqual(
          Array.from({ length: 60 / interval }, (_, i) => first + i * interval),
        );
        expect(minutes.every((minute) => minute > 0 && minute < 60)).toBe(true);
        expect(cronMinutes(renderCheck({ plans, repo }))).toEqual(minutes);
      }
    }
  });

  it("renders nothing when no plan has the check on", () => {
    const plan = testPlan({ domain: "shop.example.com" });
    expect(renderCheck({ plans: [], repo: PUBLIC })).toEqual([]);
    expect(renderCheck({ plans: [plan], repo: PUBLIC })).toEqual([]);
    const off = DeployPlanSchema.parse({ ...plan, observability: { check: { enabled: false } } });
    expect(renderCheck({ plans: [off], repo: PUBLIC })).toEqual([]);
  });

  it("leaves out an environment the Cloudflare uptime Worker checks, and renders nothing with only those", () => {
    const prod = withCheck(testPlan({ domain: "shop.example.com" }));
    const worker = withCheck(ofApp(testPlan({ domain: "docs.example.com" }), "docs"), {
      runner: "cloudflare",
    });
    expect(
      configOf(renderCheck({ plans: [prod, worker], repo: PUBLIC })).environments.map(
        (environment: { key: string }) => environment.key,
      ),
    ).toEqual(["shop/prod"]);
    expect(renderCheck({ plans: [worker], repo: PUBLIC })).toEqual([]);
    // The Actions runner, named or not, renders as before.
    const actions = withCheck(testPlan({ domain: "shop.example.com" }), { runner: "actions" });
    expect(renderCheck({ plans: [actions], repo: PUBLIC })).toEqual(
      renderCheck({ plans: [prod], repo: PUBLIC }),
    );
  });

  it("leaves out destroyed environments", () => {
    const prod = withCheck(testPlan({ domain: "shop.example.com" }));
    const destroyed = DeployPlanSchema.parse({
      ...withCheck(ofApp(testPlan({ domain: "docs.example.com" }), "docs")),
      deployment: { destroyedAt: "2026-10-27T12:00:00.000Z" },
    });
    expect(
      configOf(renderCheck({ plans: [prod, destroyed], repo: PUBLIC })).environments.map(
        (environment: { key: string }) => environment.key,
      ),
    ).toEqual(["shop/prod"]);
  });

  describe("two environments on one server", () => {
    const own = withCheck(testPlan({ provider: "own", domain: "shop.example.com" }));
    const docs = withCheck(
      ofApp(testPlan({ provider: "own", domain: "docs.example.com" }), "docs"),
    );
    const servers = (files: RenderedFile[]) =>
      configOf(files).environments.map((e: { server?: unknown }) => e.server);

    it("checks its disk once, from the first environment in the repository's order", () => {
      const staging = inEnvironment(own, { name: "staging", runner: "server" });
      const serverIds = {
        "shop/prod": "own-1",
        "shop/staging": "own-1",
        "docs/prod": "own-1",
      };
      const files = renderCheck({ plans: [docs, staging, own], repo: PRIVATE, serverIds });
      expect(servers(files)).toEqual([
        { id: "own-1", secret: "OPSCREW_CHECK_SERVER", via: "github" },
        undefined,
        undefined,
      ]);
      expect(
        configOf(files).environments.map((e: { appServerId?: string }) => e.appServerId),
      ).toEqual([undefined, "own-1", "own-1"]);
      expect(Object.keys(parse(workflowOf(files)).jobs)).toEqual(["check"]);
    });

    it("has one disk job when both deploy from the server's own runner", () => {
      const prod = inEnvironment(own, { runner: "server" });
      const docsOnServer = inEnvironment(docs, { runner: "server" });
      const serverIds = { "shop/prod": "own-1", "docs/prod": "own-1" };
      const files = renderCheck({ plans: [prod, docsOnServer], repo: PRIVATE, serverIds });
      expect(servers(files)).toEqual([{ id: "own-1", via: "own-runner" }, undefined]);
      const jobs = parse(workflowOf(files)).jobs;
      expect(Object.keys(jobs)).toEqual(["check", "disk-own-1"]);
      expect(jobs["disk-own-1"]["runs-on"]).toEqual(["self-hosted", "opscrew-shop-prod"]);
    });

    it("keeps today's id for an environment without a given one", () => {
      const files = renderCheck({
        plans: [own, docs],
        repo: PRIVATE,
        serverIds: { "docs/prod": "own-1" },
      });
      expect(servers(files)).toEqual([
        { id: "own-shop", secret: "OPSCREW_CHECK_SERVER", via: "github" },
        { id: "own-1", secret: "OPSCREW_DOCS_CHECK_SERVER", via: "github" },
      ]);
    });

    it("refuses a given id that can't name a job", () => {
      expect(() =>
        renderCheck({ plans: [own], repo: PRIVATE, serverIds: { "shop/prod": "own 1/x" } }),
      ).toThrow(/server id for shop\/prod with characters other than letters, digits/);
    });
  });

  it("gives an own server in tunnel mode a disk check only from its own runner", () => {
    const tunnel = withCheck(
      testPlan({ provider: "own", access: "tunnel", domain: "shop.example.com" }),
    );
    expect(configOf(renderCheck({ plans: [tunnel], repo: PUBLIC })).environments[0].server).toBe(
      undefined,
    );
    const onServer = inEnvironment(tunnel, { runner: "server" });
    expect(
      configOf(renderCheck({ plans: [onServer], repo: PUBLIC })).environments[0].server,
    ).toEqual({
      id: "own-shop",
      via: "own-runner",
    });
  });

  it("writes no address, key or webhook URL into any file", () => {
    for (const files of [
      renderCheck({ plans: privatePlans(), repo: PRIVATE }),
      renderCheck({ plans: [withCheck(testPlan({ domain: "shop.example.com" }))], repo: PUBLIC }),
    ]) {
      for (const { path, content } of files.filter((f) => !f.path.endsWith(".mjs"))) {
        expect(content, path).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
        expect(content, path).not.toMatch(/[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,}/i);
        expect(content, path).not.toMatch(/https?:\/\//);
        expect(content, path).not.toMatch(/PRIVATE KEY|ssh-ed25519/);
      }
    }
  });

  it("keys an environment by its app's key or name and its environment", () => {
    const prod = testPlan();
    expect(checkEnvironmentKey(prod)).toBe("shop/prod");
    expect(checkEnvironmentKey(inEnvironment(prod, { name: "staging" }))).toBe("shop/staging");
    expect(checkEnvironmentKey(ofApp(prod, "docs"))).toBe("docs/prod");
    expect(checkEnvironmentKey(inEnvironment(ofApp(prod, "docs"), { name: "staging" }))).toBe(
      "docs/staging",
    );
  });

  it("writes a server secret as the JSON list check.mjs reads, one entry per server", () => {
    const app = {
      id: "app",
      host: "203.0.113.10",
      port: 22,
      user: "deploy",
      knownHosts: "203.0.113.10 ssh-ed25519 AAAA",
    };
    const data = {
      ...app,
      id: "data",
      host: "10.200.4.2",
      knownHosts: "10.200.4.2 ssh-ed25519 BBBB",
    };
    expect(JSON.parse(checkServerSecret([app, data]))).toEqual([app, data]);
  });
});

describe("renderCheck with extra servers", () => {
  /** The split plan with the check on, deploying from `runner`. */
  const split = (runner: "github" | "server", publicSsh?: boolean) =>
    withCheck(inEnvironment(splitPlan(publicSsh === undefined ? {} : { publicSsh }), { runner }));

  it("lists each extra server by id and name, read over SSH from GitHub's machines by the check job", () => {
    const files = renderCheck({ plans: [split("github")], repo: PUBLIC });
    const [environment] = configOf(files).environments;
    expect(environment.server).toEqual({
      id: "hetzner-shop",
      secret: "OPSCREW_CHECK_SERVER",
      via: "github",
    });
    expect(environment.extraServers).toEqual([
      { id: "hetzner-shop-data", name: "data", secret: "OPSCREW_CHECK_SERVER", via: "github" },
      { id: "own-shop-box-2", name: "box-2", secret: "OPSCREW_CHECK_SERVER", via: "github" },
    ]);
    const workflow = parse(workflowOf(files));
    expect(Object.keys(workflow.jobs)).toEqual(["check"]);
    expect(workflow.jobs.check.steps.at(-1).env).toMatchObject({
      OPSCREW_CHECK_SSH_KEY: "${{ secrets.OPSCREW_CHECK_SSH_KEY }}",
      OPSCREW_CHECK_SERVER: "${{ secrets.OPSCREW_CHECK_SERVER }}",
    });
  });

  it("checks each server's disk by id on the server's runner, over the private addresses once public SSH is closed", () => {
    const files = renderCheck({ plans: [split("server", false)], repo: PUBLIC });
    const [environment] = configOf(files).environments;
    expect(environment.server).toEqual({ id: "hetzner-shop", via: "own-runner" });
    expect(environment.extraServers.map((s: { via: string }) => s.via)).toEqual([
      "runner-host",
      "runner-host",
    ]);
    const { jobs } = parse(workflowOf(files));
    expect(Object.keys(jobs)).toEqual([
      "check",
      "disk-hetzner-shop",
      "disk-hetzner-shop-data",
      "disk-own-shop-box-2",
    ]);
    // Only the runner's jobs read the disks: the check job reaches no server.
    expect(jobs.check.steps.at(-1).env).not.toHaveProperty("OPSCREW_CHECK_SERVER");
    const data = jobs["disk-hetzner-shop-data"];
    expect(data["runs-on"]).toEqual(["self-hosted", "opscrew-shop-prod"]);
    expect(data.steps.at(-1).run).toBe(
      "node opscrew/check/check.mjs --only disk:hetzner-shop-data",
    );
    expect(data.steps.at(-1).env).toMatchObject({
      OPSCREW_CHECK_SSH_KEY: "${{ secrets.OPSCREW_CHECK_SSH_KEY }}",
      OPSCREW_CHECK_SERVER: "${{ secrets.OPSCREW_CHECK_SERVER }}",
    });
  });
});

describe("renderCheck with scheduled snapshots", () => {
  /** `plan` with scheduled snapshots on. */
  const scheduled = (plan: DeployPlan) =>
    DeployPlanSchema.parse({ ...plan, snapshots: { schedule: {} } });
  const snapshotsOf = (files: RenderedFile[]) =>
    configOf(files).environments.map((e: { snapshots?: unknown }) => e.snapshots);

  it("names the app's folder and every server with its data, the extra ones included", () => {
    const split = withCheck(inEnvironment(splitPlan(), { runner: "github" }));
    expect(snapshotsOf(renderCheck({ plans: [scheduled(split)], repo: PUBLIC }))).toEqual([
      { app: "shop", servers: ["hetzner-shop", "hetzner-shop-data", "own-shop-box-2"] },
    ]);
    // Off, nothing is read.
    expect(snapshotsOf(renderCheck({ plans: [split], repo: PUBLIC }))).toEqual([undefined]);
  });

  it("leaves out servers without data, and an environment whose disk is not read", () => {
    // Only the extra servers hold data: the app's server runs no service with any.
    const split = splitPlan();
    const noData = withCheck(
      DeployPlanSchema.parse({
        ...split,
        services: split.services.filter((service) => service.server !== undefined),
        network: {
          ...split.network,
          grants: split.network?.grants?.filter((grant) => grant.service !== "cache"),
        },
      }),
    );
    expect(snapshotsOf(renderCheck({ plans: [scheduled(noData)], repo: PUBLIC }))).toEqual([
      { app: "shop", servers: ["hetzner-shop-data", "own-shop-box-2"] },
    ]);
    const portainer = withCheck(portainerTestPlan({ domain: "portal.example.com" }));
    expect(snapshotsOf(renderCheck({ plans: [scheduled(portainer)], repo: PUBLIC }))).toEqual([
      undefined,
    ]);
  });

  it("checks each environment's snapshots on a shared server, whose disk the first one checks", () => {
    const own = withCheck(
      withServices(
        [{ kind: "postgres", name: "db" }],
        {},
        { provider: "own", domain: "shop.example.com" },
      ),
    );
    const staging = inEnvironment(own, { name: "staging" });
    const serverIds = { "shop/prod": "own-1", "shop/staging": "own-1" };
    const files = renderCheck({
      plans: [scheduled(own), scheduled(staging)],
      repo: PRIVATE,
      serverIds,
    });
    const [prod, other] = configOf(files).environments;
    expect(prod.server).toEqual({ id: "own-1", secret: "OPSCREW_CHECK_SERVER", via: "github" });
    expect(other.server).toBeUndefined();
    expect(snapshotsOf(files)).toEqual([
      { app: "shop", servers: ["own-1"] },
      { app: "shop-staging", servers: ["own-1"] },
    ]);
  });

  it("names the drills' schedule and the app's server, which runs them, with scheduled drills on", () => {
    const drilled = (plan: DeployPlan, schedule: "weekly" | "daily") =>
      DeployPlanSchema.parse({ ...plan, snapshots: { schedule: {}, drills: { schedule } } });
    const split = withCheck(inEnvironment(splitPlan(), { runner: "github" }));
    expect(snapshotsOf(renderCheck({ plans: [drilled(split, "daily")], repo: PUBLIC }))).toEqual([
      {
        app: "shop",
        servers: ["hetzner-shop", "hetzner-shop-data", "own-shop-box-2"],
        drill: { server: "hetzner-shop", every: "daily" },
      },
    ]);
    // Drills by hand only: nothing more is read.
    const byHand = DeployPlanSchema.parse({ ...split, snapshots: { schedule: {}, drills: {} } });
    expect(snapshotsOf(renderCheck({ plans: [byHand], repo: PUBLIC }))).toEqual([
      { app: "shop", servers: ["hetzner-shop", "hetzner-shop-data", "own-shop-box-2"] },
    ]);
    // No data on the app's server: no drill there to check.
    const extrasOnly = withCheck(
      DeployPlanSchema.parse({
        ...split,
        services: split.services.filter((service) => service.server !== undefined),
        network: {
          ...split.network,
          grants: split.network?.grants?.filter((grant) => grant.service !== "cache"),
        },
      }),
    );
    expect(
      snapshotsOf(renderCheck({ plans: [drilled(extrasOnly, "weekly")], repo: PUBLIC })),
    ).toEqual([{ app: "shop", servers: ["hetzner-shop-data", "own-shop-box-2"] }]);
  });
});

describe("renderCheck: the credentials' ages", () => {
  const plan = testPlan({ domain: "example.com" });
  const sparse = (files: RenderedFile[]) =>
    parse(workflowOf(files)).jobs.check.steps[0].with["sparse-checkout"];
  const FIRST_DEPLOY = "2025-09-23T12:00:00.000Z";

  it("names each environment's record, age, first deploy, credentials and flags with check.credentials on", () => {
    const longer = DeployPlanSchema.parse({
      ...plan,
      credentials: { maxAgeDays: 200 },
      deployment: { ...plan.deployment, firstDeployAt: FIRST_DEPLOY },
    });
    const files = renderCheck({
      plans: [
        withCheck(longer, { credentials: true }),
        withCheck(inEnvironment(plan, { name: "staging" }), { credentials: true }),
        withCheck(ofApp(plan, "admin"), { credentials: true }),
        withCheck(ofApp(inEnvironment(plan, { name: "staging" }), "docs")),
      ],
      repo: PUBLIC,
      credentials: {
        "shop/prod": { names: ["db", "deploy-key"], flags: " --env prod" },
        "shop/staging": { names: ["db"], flags: " --env staging" },
        "admin/prod": { names: ["app:SECRET_KEY_BASE"], flags: " --app admin" },
      },
    });
    expect(
      configOf(files).environments.map((e: { key: string; credentials?: unknown }) => [
        e.key,
        e.credentials,
      ]),
    ).toEqual([
      [
        "shop/prod",
        {
          record: "opscrew/credentials.yaml",
          environment: "prod",
          maxAgeDays: 200,
          since: FIRST_DEPLOY,
          names: ["db", "deploy-key"],
          flags: " --env prod",
        },
      ],
      [
        "shop/staging",
        {
          record: "opscrew/credentials.yaml",
          environment: "staging",
          maxAgeDays: 365,
          names: ["db"],
          flags: " --env staging",
        },
      ],
      [
        "admin/prod",
        {
          record: "opscrew/apps/admin/credentials.yaml",
          environment: "prod",
          maxAgeDays: 365,
          names: ["app:SECRET_KEY_BASE"],
          flags: " --app admin",
        },
      ],
      ["docs/staging", undefined],
    ]);
    // A further app's record is checked out beside the check's folder.
    expect(sparse(files)).toBe("opscrew/check\nopscrew/apps/admin\n");
  });

  it("refuses an environment with check.credentials on whose credentials it wasn't given", () => {
    expect(() =>
      renderCheck({ plans: [withCheck(plan, { credentials: true })], repo: PUBLIC }),
    ).toThrow(/no credentials for shop\/prod/);
  });

  it("leaves check.json and the workflow as they are with it off", () => {
    const off = renderCheck({ plans: [withCheck(ofApp(plan, "admin"))], repo: PUBLIC });
    expect(configOf(off).environments[0].credentials).toBeUndefined();
    expect(sparse(off)).toBe("opscrew/check");
    expect(off).toEqual(
      renderCheck({
        plans: [withCheck(ofApp(plan, "admin"), { credentials: false })],
        repo: PUBLIC,
      }),
    );
    // The first app's record is in `opscrew`, which the checkout of `opscrew/check` has.
    const first = (credentials: boolean) =>
      workflowOf(
        renderCheck({
          plans: [withCheck(plan, { credentials })],
          repo: PUBLIC,
          credentials: { "shop/prod": { names: ["db"], flags: "" } },
        }),
      );
    expect(first(true)).toBe(first(false));
  });

  it("includes controller check target in check.json when scaling controller is enabled (058)", () => {
    const plan = withCheck(testPlan({ domain: "example.com" }));
    const files = renderCheck({
      plans: [plan],
      repo: PUBLIC,
      controllers: { "shop/prod": true },
    });
    expect(configOf(files).environments[0]).toMatchObject({
      key: "shop/prod",
      controller: { app: "shop", server: "hetzner-shop" },
    });
    expect(file(files, "opscrew/check/check.json")).toMatchSnapshot();
  });

  it("renders unlock-<env> jobs with isolated secrets for encrypted environments, leaving unencrypted outputs unchanged (081, T8110)", () => {
    const plain = withCheck(testPlan({ domain: "example.com" }));
    const encryptedProd = DeployPlanSchema.parse({
      ...plain,
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    const encryptedStaging = DeployPlanSchema.parse({
      ...inEnvironment(withCheck(testPlan({ domain: "staging.example.com" })), {
        name: "staging",
        secrets: "environment",
      }),
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    const files = renderCheck({
      plans: [encryptedProd, encryptedStaging],
      repo: PUBLIC,
    });
    const wfText = workflowOf(files);
    const wf = parse(wfText);
    const cfg = configOf(files);
    expect(cfg.environments[0].crypt).toEqual({ app: "shop", server: "hetzner-shop" });
    expect(cfg.environments[1].crypt).toEqual({
      app: "shop-staging",
      server: "hetzner-shop-staging",
    });

    // check job exposes locked output and NEVER references OPSCREW_DATA_KEY or OPSCREW_UNLOCK_SSH_KEY
    expect(wf.jobs.check.outputs).toEqual({ locked: "${{ steps.run.outputs.locked }}" });
    expect(JSON.stringify(wf.jobs.check)).not.toContain("OPSCREW_DATA_KEY");
    expect(JSON.stringify(wf.jobs.check)).not.toContain("OPSCREW_UNLOCK_SSH_KEY");

    // unlock-prod job
    const unlockProd = wf.jobs["unlock-prod"];
    expect(unlockProd.needs).toBe("check");
    expect(unlockProd.if).toContain("contains(needs.check.outputs.locked, ',shop/prod,')");
    expect(unlockProd.environment).toBe("production");
    const prodStep = unlockProd.steps.find(
      (s: { name?: string }) => s.name === "Unlock encrypted data",
    );
    expect(prodStep.env).toEqual({
      DATA_KEY: "${{ secrets.OPSCREW_DATA_KEY }}",
      UNLOCK_SSH_KEY: "${{ secrets.OPSCREW_UNLOCK_SSH_KEY }}",
      SERVER: "${{ secrets.OPSCREW_CHECK_SERVER }}",
    });
    expect(prodStep.run).toContain("umask 077");
    expect(prodStep.run).toContain("printf '%s\\n' \"$DATA_KEY\" | ssh");
    expect(JSON.stringify(unlockProd)).not.toContain("OPSCREW_STAGING_DATA_KEY");
    expect(JSON.stringify(unlockProd)).not.toContain("OPSCREW_STAGING_UNLOCK_SSH_KEY");
    expect(JSON.stringify(unlockProd)).not.toContain("OPSCREW_CHECK_SSH_KEY");

    const cleanupStep = unlockProd.steps.find(
      (s: { name?: string }) => s.name === "Clean up unlock key",
    );
    expect(cleanupStep.if).toBe("always()");
    expect(cleanupStep.run).toContain('rm -rf "$RUNNER_TEMP/opscrew-unlock"');

    const failStep = unlockProd.steps.find(
      (s: { name?: string }) => s.name === "Report unlock failure",
    );
    expect(failStep.if).toBe("failure()");
    expect(failStep.run).toBe("node opscrew/check/check.mjs --unlock-failed shop/prod");
    expect(JSON.stringify(failStep)).not.toContain("OPSCREW_DATA_KEY");
    expect(JSON.stringify(failStep)).not.toContain("OPSCREW_UNLOCK_SSH_KEY");

    // unlock-staging job uses the staging GitHub environment and only its secrets
    const unlockStaging = wf.jobs["unlock-staging"];
    expect(unlockStaging.environment).toBe("staging");
    const stagingStep = unlockStaging.steps.find(
      (s: { name?: string }) => s.name === "Unlock encrypted data",
    );
    expect(stagingStep.env).toEqual({
      DATA_KEY: "${{ secrets.OPSCREW_STAGING_DATA_KEY }}",
      UNLOCK_SSH_KEY: "${{ secrets.OPSCREW_STAGING_UNLOCK_SSH_KEY }}",
      SERVER: "${{ secrets.OPSCREW_STAGING_CHECK_SERVER }}",
    });
    expect(JSON.stringify(unlockStaging)).not.toContain("secrets.OPSCREW_DATA_KEY");
    expect(JSON.stringify(unlockStaging)).not.toContain("secrets.OPSCREW_UNLOCK_SSH_KEY");
    expect(JSON.stringify(unlockStaging)).not.toContain("OPSCREW_CHECK_SSH_KEY");
  });

  it("pipes DATA_KEY directly to sudo -n opscrew-unlock without SSH on the server's own runner (Design 8)", () => {
    const plan = DeployPlanSchema.parse({
      ...withCheck(inEnvironment(testPlan({ domain: "shop.example.com" }), { runner: "server" })),
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    const files = renderCheck({ plans: [plan], repo: PRIVATE });
    const wf = parse(workflowOf(files));
    const unlockProd = wf.jobs["unlock-prod"];
    expect(unlockProd.needs).toBe("disk-hetzner-shop");
    expect(unlockProd["runs-on"]).toEqual(["self-hosted", "opscrew-shop-prod"]);
    const step = unlockProd.steps.find(
      (s: { name?: string }) => s.name === "Unlock encrypted data",
    );
    expect(step.env).toEqual({
      DATA_KEY: "${{ secrets.OPSCREW_DATA_KEY }}",
    });
    expect(step.run).toContain(
      "printf '%s\\n' \"$DATA_KEY\" | sudo -n /usr/local/sbin/opscrew-unlock shop check",
    );
    expect(step.run).not.toContain("ssh ");
    expect(step.run).not.toContain("accept-new");
    expect(JSON.stringify(unlockProd)).not.toContain("OPSCREW_UNLOCK_SSH_KEY");
  });

  it("includes diskPath /srv/storage on storage servers in check.json (B3)", () => {
    const base = withCheck(splitPlan());
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.filter((s) => s.server !== "data"),
      network: base.network ? { ...base.network, grants: [] } : undefined,
      servers: [
        {
          name: "data",
          target: { provider: "own", mode: "vps-compose", arch: "amd64" },
          storage: { kind: "sftp-links", hostname: "files.example.com", dir: "/srv/storage" },
        },
        ...(base.servers ?? []).filter((s) => s.name !== "data"),
      ],
    });
    const files = renderCheck({ plans: [plan], repo: PUBLIC });
    expect(configOf(files).environments[0].extraServers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "data",
          diskPath: "/srv/storage",
        }),
      ]),
    );
  });
});

describe("the generated copy of check.mjs", () => {
  it("matches check/check.mjs (run gen:modules after editing it)", () => {
    expect(CHECK_SCRIPT).toBe(readCheckScript());
    expect(renderGeneratedCheck(CHECK_SCRIPT)).toContain("export const CHECK_SCRIPT");
  });
});

describe("the check's names", () => {
  it("check.mjs labels its issues with CHECK_LABEL, and the workflow is CHECK_WORKFLOW_FILE", () => {
    expect(readCheckScript()).toContain(`const LABEL = ${JSON.stringify(CHECK_LABEL)};`);
    const files = renderCheck({
      plans: [withCheck(testPlan({ domain: "example.com" }))],
      repo: PUBLIC,
    });
    expect(files.map((f) => f.path)).toContain(`.github/workflows/${CHECK_WORKFLOW_FILE}`);
  });
});

describe("checkHosts", () => {
  it("gives renderCheck's hostnames and health path, with / on a serverless target", () => {
    const server = withCheck(testPlan({ domain: "example.com", www: true }));
    expect(checkHosts(server)).toEqual([
      { hostname: "example.com", healthPath: "/api/health" },
      { hostname: "www.example.com", healthPath: "/api/health" },
    ]);
    expect(configOf(renderCheck({ plans: [server], repo: PUBLIC })).environments[0].hosts).toEqual(
      checkHosts(server),
    );
    const site = ssrPlan();
    expect(checkHosts(site)).toEqual([{ hostname: site.dns.domain, healthPath: "/" }]);
  });

  it("returns an empty host list for process-only apps without crashing, keeping server checks (#366)", () => {
    const base = withCheck(testPlan({ domain: undefined }));
    const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
    const processOnly: DeployPlan = {
      ...base,
      app: { ...appRest, healthCheck: { kind: "process" } },
      dns: { provider: "none", proxied: false, www: false },
    };
    expect(checkHosts(processOnly)).toEqual([]);
    const rendered = renderCheck({ plans: [processOnly], repo: PUBLIC });
    const env = configOf(rendered).environments[0];
    expect(env?.hosts).toEqual([]);
    expect(env?.server).toBeDefined();
  });

  it("returns an empty host list for workers.dev-only Cloudflare Workers plans and never emits <your-subdomain>", () => {
    const base = withCheck(ssrPlan());
    const workersDevOnly: DeployPlan = {
      ...base,
      target: {
        ...(base.target as Extract<DeployPlan["target"], { provider: "cloudflare-workers" }>),
        workersDev: true,
      },
      dns: { provider: "none", proxied: false, www: false },
      security: { ...base.security, wafCustomRules: false },
      deployment: {},
    };
    expect(checkHosts(workersDevOnly)).toEqual([]);
    const rendered = renderCheck({ plans: [workersDevOnly], repo: PUBLIC });
    for (const file of rendered) {
      expect(file.content).not.toContain("<your-subdomain>");
    }
  });
});

describe("renderCheck with a PostgreSQL standby (feature 100)", () => {
  /** `db` on server `data` with its standby on the app's server, recorded as `record`. */
  const replicated = (record?: { fencedAt?: string }): DeployPlan => {
    const base = splitPlan();
    const recorded = { db: { server: "app", major: 17, ...record } };
    return withCheck({
      ...base,
      services: base.services.map((service) =>
        service.name === "db" ? { ...service, replica: { server: "app" } } : service,
      ),
      deployment: {
        ...base.deployment,
        ...(record === undefined ? {} : { replicas: recorded }),
      },
    } as DeployPlan);
  };
  const environment = (plan: DeployPlan) =>
    configOf(renderCheck({ plans: [plan], repo: PUBLIC })).environments[0];

  it("lists the standby with its primary's server once it streams, never a fenced one", () => {
    expect(environment(replicated({})).standbys).toEqual([
      {
        app: "shop",
        server: "hetzner-shop-data",
        service: "db",
        standby: "app",
        slot: "opscrew_app",
      },
    ]);
    expect(environment(replicated({ fencedAt: "2026-12-02T10:00:00.000Z" }))).not.toHaveProperty(
      "standbys",
    );
    expect(environment(withCheck(splitPlan()))).not.toHaveProperty("standbys");
  });

  it("marks an environment whose autoscaling creates servers, and no other", () => {
    const plan = withCheck(testPlan({ domain: "shop.example.com" }));
    const scaling = (poolMode: string) =>
      ({ ...plan, scaling: { autoscale: { poolMode } } }) as unknown as DeployPlan;
    expect(environment(plan)).not.toHaveProperty("onDemand");
    expect(environment(scaling("kept"))).not.toHaveProperty("onDemand");
    expect(environment(scaling("on-demand")).onDemand).toBe(true);
    const workers = { ...plan, scaling: { workerAutoscale: { poolMode: "on-demand" } } } as unknown;
    expect(environment(workers as DeployPlan).onDemand).toBe(true);
  });
});

describe("the check of an app in the user's cluster", () => {
  const kubernetesTestPlan = (o: { clusterKind?: KubernetesClusterKind } = {}): DeployPlan => {
    const base = testPlan({ postgres: false, domain: "shop.example.com" });
    const { snapshots: _none, ...deploy } = base.deploy;
    return DeployPlanSchema.parse({
      ...base,
      deploy,
      services: [],
      processes: { workers: [], cron: [] },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "shop-prod",
        clusterKind: o.clusterKind ?? "k3s",
      },
    });
  };
  const worker = {
    name: "mailer",
    command: "node mailer.js",
    enabled: true,
    source: "user" as const,
  };
  const withWorker = (plan: DeployPlan) =>
    DeployPlanSchema.parse({ ...plan, processes: { ...plan.processes, workers: [worker] } });

  it("asks only the hostnames of a web app without workers or cron jobs", () => {
    const files = renderCheck({ plans: [withCheck(kubernetesTestPlan())], repo: PUBLIC });
    expect(configOf(files).environments[0].pods).toBeUndefined();
    expect(Object.keys(parse(workflowOf(files)).jobs)).toEqual(["check"]);
  });

  it("reads the pods in a job of its own, with the deploys' login", () => {
    const plan = withCheck(withWorker(kubernetesTestPlan({ clusterKind: "k3s" })));
    const files = renderCheck({ plans: [plan], repo: PUBLIC, opscrewVersion: "1.2.3" });
    const [environment] = configOf(files).environments;
    expect(environment.pods).toBe(true);
    const job = parse(workflowOf(files)).jobs[`pods-${plan.app.name}`];
    expect(job["runs-on"]).toBe("ubuntu-slim");
    expect(job.permissions).toBeUndefined();
    expect(job.environment).toEqual({ name: "production", deployment: false });
    const [read, report] = job.steps.slice(-2);
    expect(read["continue-on-error"]).toBe(true);
    expect(read.run).toContain("npx --yes opscrew@1.2.3 k8s check --namespace ");
    expect(read.run).toContain('--out "$RUNNER_TEMP/opscrew-pods.json"');
    expect(Object.keys(read.env)).toEqual([
      "OPSCREW_K8S_TOKEN",
      "OPSCREW_K8S_SERVER",
      "OPSCREW_K8S_CA_DATA",
    ]);
    expect(report.run).toBe(`node opscrew/check/check.mjs --only pods:${environment.key}`);
    expect(Object.values(report.env).join(" ")).not.toContain("K8S");
  });

  it("names the plan's databases, so one that is gone is missed", () => {
    const plan = withCheck(withWorker(kubernetesTestPlan()));
    const services = testServices({ postgres: true }).map((service) => ({
      ...service,
      options: { logins: "separate" },
    }));
    const target = { ...plan.target, databaseVolumes: { db: { sizeGb: 10 } } };
    const withDatabase = DeployPlanSchema.parse({
      ...plan,
      externalServices: [],
      services,
      target,
    });
    const files = renderCheck({ plans: [withDatabase], repo: PUBLIC });
    const job = parse(workflowOf(files)).jobs[`pods-${plan.app.name}`];
    expect(job.steps.at(-2).run).toContain(" --database 'db' --out ");
  });

  it.each(["eks", "gke", "aks"] as const)("trades GitHub's token for %s's", (clusterKind) => {
    const plan = withCheck(withWorker(kubernetesTestPlan({ clusterKind })));
    const jobs = parse(workflowOf(renderCheck({ plans: [plan], repo: PUBLIC }))).jobs;
    const job = jobs[`pods-${plan.app.name}`];
    // OpsCrew's own CLI logs in: no cloud's program, so the slim machine will do.
    expect(job["runs-on"]).toBe("ubuntu-slim");
    expect(job.permissions).toEqual({ contents: "read", issues: "write", "id-token": "write" });
    const [read, report] = job.steps.slice(-2);
    expect(read.run).toContain(` --login ${clusterKind}`);
    expect(read.env.OPSCREW_OIDC_AUDIENCE).toBeDefined();
    // A login that fails still reaches the report.
    expect(read["continue-on-error"]).toBe(true);
    expect(report["continue-on-error"]).toBeUndefined();
  });

  it("can't read a named environment whose login only its own branch may use", () => {
    const plan = withCheck(
      inEnvironment(withWorker(kubernetesTestPlan()), { name: "staging", secrets: "environment" }),
    );
    expect(checksPods(plan)).toBe(false);
    expect(podsUnreadable(plan)).toBe(true);
    const prefixed = inEnvironment(plan, { name: "staging", secrets: "prefixed" });
    expect(checksPods(prefixed)).toBe(true);
  });

  it("can't read prod's either when it deploys from a branch the schedule doesn't use", () => {
    const plan = withCheck(withWorker(kubernetesTestPlan()));
    const { branch } = plan.cicd;
    for (const [defaultBranch, reads] of [
      [branch, true],
      [undefined, true],
      ["develop", false],
    ] as const) {
      expect(checksPods(plan, defaultBranch)).toBe(reads);
      expect(podsUnreadable(plan, defaultBranch)).toBe(!reads);
      const files = renderCheck({
        plans: [plan],
        repo: { ...PUBLIC, ...(defaultBranch === undefined ? {} : { defaultBranch }) },
      });
      expect(configOf(files).environments[0].pods).toBe(reads ? true : undefined);
      expect(Object.keys(parse(workflowOf(files)).jobs)).toHaveLength(reads ? 2 : 1);
    }
  });
});
