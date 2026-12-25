/**
 * Commands that first look for a running deploy, for an app whose repository isn't on GitHub (#587):
 * they ask the repository's own host, and where that can't be asked they go on and say so.
 */
import type { FetchLike, RemoteExec, ServerSnapshotApi } from "@opscrew/contracts";
import { type FakeSecretKind, fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { makeFakeHostFactory, otherAppsStub } from "../app-control/__fixtures__/hosts";
import { maintainApp } from "../app-control/maintenance";
import { controlApp } from "../app-control/run";
import { BOOT_ID_CMD, rebootServer } from "../reboot/run";
import { requireRotationOnGitHub } from "../rotate/server";
import {
  fakeRuns,
  RUNNING,
  type SnapshotWorld,
  snapshotWorld,
  stagingPlan,
} from "../snapshot/__fixtures__/world";
import { deleteSnapshot } from "../snapshot/delete";
import { drillSnapshot } from "../snapshot/drill";
import { restoreSnapshot } from "../snapshot/restore";
import { restoreServerSnapshot, takeServerSnapshot } from "../snapshot/server";
import { takeSnapshot } from "../snapshot/take";
import { firstAppLook, noOtherApps, SERVER_IPV4, testPlan } from "../testing";
import { appImageName } from "./git-platform";
import { gitClient, githubCoordinates } from "./github";
import { hostDeploy } from "./host-deploy";

const ID = "20261106T190000Z";
const RUN_PAGE = "https://git.example.com/run/7";

interface Host {
  name: string;
  origin: string;
  cicd: Record<string, unknown>;
  token: string;
  kind: FakeSecretKind;
  /** The host's own reply for its runs, one of them in `state`. */
  reply: (url: URL, state: "running" | "done") => unknown;
  image: string;
}

const HOSTS: Host[] = [
  {
    name: "GitLab",
    origin: "https://gitlab.com/acme/shop.git",
    cicd: {
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      workflowPath: ".gitlab-ci.yml",
    },
    token: "GITLAB_TOKEN",
    kind: "gitlab-token",
    reply: (url, state) =>
      url.pathname.endsWith("/pipelines") && url.searchParams.get("ref") === "main"
        ? [{ id: 7, status: state === "done" ? "success" : "running", web_url: RUN_PAGE }]
        : undefined,
    image: "registry.gitlab.com/acme/shop",
  },
  {
    name: "Forgejo",
    origin: "https://codeberg.org/acme/shop.git",
    cicd: {
      provider: "forgejo-actions",
      registry: "forgejo-registry",
      workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
    },
    token: "FORGEJO_TOKEN",
    kind: "forgejo-token",
    reply: (url, state) =>
      url.pathname.endsWith("/repos/acme/shop/actions/runs") &&
      url.searchParams.get("workflow_id") === "opscrew-deploy.yml"
        ? {
            workflow_runs: [
              {
                id: 7,
                status: state === "done" ? "success" : "running",
                html_url: RUN_PAGE,
                workflow_id: "opscrew-deploy.yml",
              },
            ],
          }
        : undefined,
    image: "codeberg.org/acme/shop",
  },
  {
    name: "Gitea",
    origin: "https://gitea.com/acme/shop.git",
    cicd: {
      provider: "gitea-actions",
      registry: "gitea-registry",
      workflowPath: ".gitea/workflows/opscrew-deploy.yml",
    },
    token: "GITEA_TOKEN",
    kind: "gitea-token",
    reply: (url, state) =>
      url.pathname.endsWith("/repos/acme/shop/actions/runs")
        ? {
            workflow_runs: [
              {
                id: 8,
                status: "in_progress",
                html_url: "https://git.example.com/run/8",
                path: "tests.yml@refs/heads/main",
              },
              {
                id: 7,
                ...(state === "done"
                  ? { status: "completed", conclusion: "success" }
                  : { status: "in_progress" }),
                html_url: RUN_PAGE,
                path: "opscrew-deploy.yml@refs/heads/main",
              },
            ],
          }
        : undefined,
    image: "gitea.com/acme/shop",
  },
  {
    name: "Azure DevOps",
    origin: "https://dev.azure.com/acme/Shop/_git/shop",
    cicd: {
      provider: "azure-pipelines",
      registry: "acr",
      registryHost: "acmeshop.azurecr.io",
      workflowPath: ".azure-pipelines/opscrew-deploy.yml",
    },
    token: "AZURE_DEVOPS_TOKEN",
    kind: "azure-devops-token",
    reply: (url, state) => {
      if (url.pathname.endsWith("/_apis/git/repositories/shop")) {
        return {
          id: "guid-shop",
          name: "shop",
          webUrl: "https://dev.azure.com/acme/Shop/_git/shop",
          defaultBranch: "refs/heads/main",
          project: { id: "guid-project", name: "Shop", visibility: "private" },
        };
      }
      if (url.pathname.endsWith("/_apis/build/definitions")) {
        return {
          value: [{ id: 3, name: "opscrew-deploy", repository: { id: "guid-shop" } }],
        };
      }
      return url.pathname.endsWith("/_apis/build/builds") &&
        url.searchParams.get("definitions") === "3"
        ? {
            value: [
              {
                id: 7,
                ...(state === "done"
                  ? { status: "completed", result: "succeeded" }
                  : { status: "inProgress" }),
                definition: { id: 3 },
                _links: { web: { href: RUN_PAGE } },
              },
            ],
          }
        : undefined;
    },
    image: "acmeshop.azurecr.io/shop",
  },
  {
    name: "Bitbucket",
    origin: "https://bitbucket.org/acme/shop.git",
    cicd: {
      provider: "bitbucket-pipelines",
      registry: "bitbucket-packages",
      workflowPath: "bitbucket-pipelines.yml",
    },
    token: "BITBUCKET_TOKEN",
    kind: "bitbucket-token",
    reply: (url, state) =>
      url.pathname.endsWith("/repositories/acme/shop/pipelines/")
        ? {
            values: [
              {
                uuid: "{7}",
                build_number: 7,
                state:
                  state === "done"
                    ? { name: "COMPLETED", result: { name: "SUCCESSFUL" } }
                    : { name: "IN_PROGRESS" },
                target: { ref_name: "main" },
              },
            ],
          }
        : undefined,
    image: "crg.apkg.io/acme/shop",
  },
];

/** `shop` in prod on Hetzner with a database, deployed from `host`. */
function planOn(host: Host): DeployPlan {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    services: stagingPlan([{ kind: "postgres", name: "db" }]).services,
    supplyChain: { ...base.supplyChain, sign: false },
    cicd: { branch: "main", deployTags: { enabled: false }, ...host.cicd },
  });
}

interface WorldOptions {
  /** What the host says; without it OpsCrew has no token there. */
  says?: "running" | "done" | "nothing";
  approve?: boolean;
}

async function worldOn(host: Host, o: WorldOptions = {}) {
  const plan = planOn(host);
  const world = await snapshotWorld(plan, {
    environment: "prod",
    origin: host.origin,
    answer: () => o.approve !== false,
  });
  await firstAppLook(world.deps.paths);
  const { says } = o;
  if (says !== undefined) {
    world.deps.env = { ...world.deps.env, [host.token]: fakeSecret(host.kind, "host-deploy") };
  }
  const asked: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === SERVER_IPV4) return new Response("ok", { status: 200 });
    asked.push(`${init?.method ?? "GET"} ${url}`);
    if (says === undefined) throw new Error(`Unexpected call: ${url}`);
    const body = says === "nothing" ? undefined : host.reply(url, says);
    return body === undefined
      ? new Response(JSON.stringify({ message: "no answer today" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      : new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
  };
  world.deps.fetch = fetch;
  // The GitHub client of these services must never be asked.
  world.services.github = {
    ...fakeRuns(),
    listWorkflowRuns: async () => {
      throw new Error("GitHub was asked about a repository elsewhere");
    },
    getRepoVariable: async () => {
      throw new Error("GitHub was asked about a repository elsewhere");
    },
  } as unknown as NonNullable<SnapshotWorld["services"]["github"]>;
  return { ...world, asked };
}
type World = Awaited<ReturnType<typeof worldOn>>;

const caught = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It did not fail.");
    },
    (error: Error & { hint?: string }) => error,
  );

const container = (service: string, at: number) => ({
  id: String(at + 1).repeat(24),
  service,
  state: "running",
  startedAt: "2026-12-24T08:00:00Z",
  image: "sha256:111111111111",
});

/** The app's server for the commands that work on containers. */
function containers(
  world: World,
  app: Partial<Parameters<typeof makeFakeHostFactory>[0][string]> = {},
) {
  const hosts = makeFakeHostFactory({
    [SERVER_IPV4]: { containers: ["app", "db", "app-proxy"].map(container), ...app },
  });
  return {
    executed: hosts.executed,
    services: {
      github: world.services.github ?? null,
      remote: hosts.remote,
      otherApps: otherAppsStub(hosts.remote),
      randomHex: () => "1234567890ab",
      sleep: async () => {},
    },
  };
}

/** The provider's API, whose changes are listed, and a server whose start lock is `lock`. */
function machine(world: World, lock: "free" | "busy" | "silent" = "free") {
  const events: string[] = [];
  const looks: string[] = [];
  const servers = [{ id: "42", name: "shop", status: "running" }];
  const api = {
    findAppServers: async () => servers,
    snapshotServer: async () => {
      events.push("snapshot");
      return { snapshotId: "880022" };
    },
    listSnapshots: async () => [{ id: "770011", createdAt: "2026-11-07T12:00:00Z", sizeGb: 2 }],
    deleteSnapshot: async () => {},
    rebuild: async () => {
      events.push("rebuild");
    },
    powerOff: async () => {
      events.push("off");
    },
    powerOn: async () => {
      events.push("on");
    },
  } as unknown as ServerSnapshotApi;
  const remote = (host: string): RemoteExec => ({
    host,
    async run(command) {
      if (command.includes("flock -n 7")) {
        looks.push(command);
        return lock === "silent"
          ? { exitCode: 255, stdout: "", stderr: "ssh: timed out" }
          : { exitCode: 0, stdout: `${lock}\n`, stderr: "" };
      }
      if (command === BOOT_ID_CMD) {
        return { exitCode: 0, stdout: "11111111-2222-4333-8444-555555555555\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  return {
    events,
    looks,
    services: {
      github: world.services.github as never,
      serverSnapshots: () => api,
      remote,
      otherApps: { remote, inspect: noOtherApps },
      sleep: async () => {},
    },
  };
}

/** The sentence of an approval: OpsCrew can't see the deploys on `host`. */
const unseen = (host: Host) => `OpsCrew can't see whether a deploy runs on ${host.name} (`;
const END = "): let a running one end first.";

describe.each(HOSTS)("an app deployed from $name", (host) => {
  it("asks that host with its token, and tells a running deploy from none", async () => {
    const running = await worldOn(host, { says: "running" });
    const found = await hostDeploy(running.deps, running.plan);
    expect(found.running).toMatch(/^https:\/\//);
    if (host.name !== "Bitbucket") expect(found.running).toBe(RUN_PAGE);
    expect(running.asked.every((call) => call.startsWith("GET "))).toBe(true);
    expect(running.asked.length).toBeGreaterThan(0);

    const done = await worldOn(host, { says: "done" });
    expect(await hostDeploy(done.deps, done.plan)).toEqual({});
  });

  it("says why it can't see one: no token, or no answer", async () => {
    const without = await worldOn(host);
    expect((await hostDeploy(without.deps, without.plan)).unseen).toContain(
      `${unseen(host)}no ${host.name} token`,
    );
    expect(without.asked).toEqual([]);
    const silent = await worldOn(host, { says: "nothing" });
    expect((await hostDeploy(silent.deps, silent.plan)).unseen).toMatch(
      /^OpsCrew can't see whether a deploy runs on .+ \(.+\): let a running one end first\.$/,
    );
  });

  it("refuses to close the app while a deploy runs, naming its page, and changes nothing", async () => {
    const world = await worldOn(host, { says: "running" });
    const app = containers(world);
    const error = await caught(maintainApp(world.deps, { verb: "on", services: app.services }));
    expect(error.message).toContain(`on ${host.name} is queued or in progress: https://`);
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("cancel it");
    expect(app.executed).toEqual([]);
    expect(world.handler.requests).toEqual([]);
  });

  it("closes the app as on GitHub once the host says that no deploy runs", async () => {
    const world = await worldOn(host, { says: "done" });
    const app = containers(world);
    const closed = await maintainApp(world.deps, { verb: "on", services: app.services });
    expect(closed).toMatchObject({ closed: true, changed: true });
    expect(world.handler.requests[0]?.details).not.toContain("can't see whether a deploy");
  });

  it.each(["on", "off"] as const)(
    "plans maintenance %s, then applies it, where the host can't be asked",
    async (verb) => {
      const closed = {
        closed: { closedAt: "2026-12-24T08:00:00Z", runId: "1-1" },
      };
      const planned = await worldOn(host, { approve: false });
      const plannedApp = containers(planned, verb === "off" ? closed : {});
      await caught(maintainApp(planned.deps, { verb, services: plannedApp.services }));
      const request = planned.handler.requests[0];
      expect(request?.details).toContain(unseen(host));
      expect(request?.details).toContain(END);
      expect(plannedApp.executed.filter(({ kind }) => kind === "step")).toEqual([]);

      const world = await worldOn(host);
      const app = containers(world, verb === "off" ? closed : {});
      const result = await maintainApp(world.deps, {
        verb,
        services: app.services,
        approved: [request?.planHash as string],
      });
      expect(result).toMatchObject({ closed: verb === "on", changed: true });
    },
  );

  it.each(["stop", "restart"] as const)("plans a %s, then applies it", async (verb) => {
    const planned = await worldOn(host, { approve: false });
    const plannedApp = containers(planned);
    await caught(controlApp(planned.deps, { verb, services: plannedApp.services }));
    const request = planned.handler.requests[0];
    expect(request?.details).toContain(unseen(host));

    const world = await worldOn(host);
    const app = containers(world);
    const done = await controlApp(world.deps, {
      verb,
      services: app.services,
      approved: [request?.planHash as string],
    });
    expect(done.changed).toBe(true);
  });

  it("plans a reboot, then applies it, looking at the app's lock on the server first", async () => {
    const planned = await worldOn(host, { approve: false });
    const plannedMachine = machine(planned);
    await caught(rebootServer(planned.deps, { wait: false, services: plannedMachine.services }));
    expect(planned.handler.requests[0]?.details).toContain(unseen(host));
    expect(plannedMachine.events).toEqual([]);

    const world = await worldOn(host);
    const m = machine(world);
    await rebootServer(world.deps, { wait: false, services: m.services });
    expect(m.events).toEqual(["off", "on"]);
    // Before the question, and again right before the change.
    expect(m.looks).toHaveLength(2);
  });

  it("plans a whole-server restore, then applies it, never asking GitHub for a pause", async () => {
    const planned = await worldOn(host, { approve: false });
    const plannedMachine = machine(planned);
    await caught(
      restoreServerSnapshot(planned.deps, "770011", { services: plannedMachine.services }),
    );
    const request = planned.handler.requests[0];
    expect(request?.details).toContain(unseen(host));
    expect(plannedMachine.events).toEqual([]);

    const world = await worldOn(host);
    const m = machine(world);
    await restoreServerSnapshot(world.deps, "770011", { services: m.services });
    expect(world.handler.requests[0]?.planHash).toBe(request?.planHash);
    expect(m.events).toEqual(["rebuild"]);
  });

  it("refuses to rotate credentials in the server's services, and says why and what works", () => {
    let error: (Error & { hint?: string }) | undefined;
    try {
      requireRotationOnGitHub(planOn(host), "");
    } catch (thrown) {
      error = thrown as Error;
    }
    expect(error?.message).toContain(`this one is on ${host.name}`);
    expect(error?.message).toContain("Nothing was changed.");
    expect(error?.hint).toContain("opscrew values set");
  });

  it("names the image as its pipeline pushes it", async () => {
    const world = await worldOn(host);
    expect(await appImageName(world.deps, world.plan)).toBe(host.image);
  });
});

describe("a command that nothing on the server keeps apart from a deploy", () => {
  const host = HOSTS[0] as Host;

  it("stops while the app's lock is taken there", async () => {
    const world = await worldOn(host);
    const m = machine(world, "busy");
    for (const run of [
      () => rebootServer(world.deps, { services: m.services }),
      () => restoreServerSnapshot(world.deps, "770011", { services: m.services }),
      () => takeServerSnapshot(world.deps, { stop: true, services: m.services }),
    ]) {
      const error = await caught(run());
      expect(error.message).toContain("A deploy or another change of the app is at work on");
    }
    expect(m.events).toEqual([]);
    expect(world.handler.requests).toEqual([]);
  });

  it("goes on only in a terminal when the server can't say", async () => {
    const world = await worldOn(host);
    const m = machine(world, "silent");
    const restore = () => restoreServerSnapshot(world.deps, "770011", { services: m.services });
    const error = await caught(restore());
    expect(error.message).toContain("could not see on the app's server whether a deploy");
    expect(error.hint).toContain("in a terminal");
    expect(m.events).toEqual([]);

    world.deps.interactive = true;
    await restore();
    expect(m.events).toEqual(["rebuild"]);
  });

  it("doesn't look when the host said that no deploy runs", async () => {
    const world = await worldOn(host, { says: "done" });
    const m = machine(world, "busy");
    await rebootServer(world.deps, { wait: false, services: m.services });
    expect(m.looks).toEqual([]);
    expect(m.events).toEqual(["off", "on"]);
  });
});

describe.skipIf(process.platform === "win32").each(HOSTS)(
  "snapshots of an app on $name",
  (host) => {
    async function stored(o: WorldOptions = {}) {
      const world = await worldOn(host, o);
      const services = [
        { name: "db", kind: "postgres", file: "db.dump", size: 100, image: "postgres" },
      ];
      await world.servers.app?.write(
        `.snapshots/${ID}/about.json`,
        `${JSON.stringify({ id: ID, kind: "manual", taken: "2026-11-06T19:00:00Z", version: `sha256:${RUNNING}`, services })}\n`,
      );
      return world;
    }

    it("takes one, saying that it can't see the deploys", async () => {
      const world = await worldOn(host);
      const taken = await takeSnapshot(world.deps, { services: world.services });
      expect(taken.id).toBe(ID);
      expect(world.deps.reporter.text()).toContain(unseen(host));
    });

    it.each([
      ["restore", (w: World) => restoreSnapshot(w.deps, ID, { services: w.services })],
      ["delete", (w: World) => deleteSnapshot(w.deps, ID, { services: w.services })],
      ["drill", (w: World) => drillSnapshot(w.deps, ID, { services: w.services })],
    ] as const)("plans, then runs, a %s", async (_name, run) => {
      const planned = await stored({ approve: false });
      const stopped = await caught(run(planned));
      expect(planned.handler.requests[0]?.details, stopped.message).toContain(unseen(host));

      const world = await stored();
      await run(world);
      const calls = (await world.servers.app?.calls()) ?? [];
      expect(calls.some((call) => /^(restore|delete|drill) /.test(call))).toBe(true);
    });

    it("says how to get a script that drills its images, when the server has an older one", async () => {
      const world = await stored();
      const script = (await world.servers.app?.read("snapshot.sh")) ?? "";
      await world.servers.app?.write("snapshot.sh", `${script}\n# ghcr.io/*@sha256:*)\n`);
      const error = await caught(drillSnapshot(world.deps, ID, { services: world.services }));
      expect(error.message).toContain("run only images from GitHub's registry");
      expect(error.hint).toContain("opscrew provision");
      expect(world.handler.requests).toEqual([]);
    });
  },
);

describe("GitHub's own commands for a repository elsewhere", () => {
  it("name the host instead of asking for a GitHub remote", async () => {
    const world = await worldOn(HOSTS[0] as Host);
    const error = await caught(githubCoordinates(gitClient(world.deps)));
    expect(error.message).toBe(
      "This repository is on GitLab, and OpsCrew does this only for a repository on GitHub so far.",
    );
  });
});
