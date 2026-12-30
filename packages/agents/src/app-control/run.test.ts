import {
  type AppControlContainer,
  STOPPED_MARKER,
  type StoppedMarker,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, FetchLike, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, registerEnvSecrets } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import { recordOwnServer, updateServerAddresses } from "../shared";
import {
  DATA_IPV4,
  snapshotWorld,
  splitStagingPlan,
  stagingPlan,
} from "../snapshot/__fixtures__/world";
import { OWN_IPV4, ownPlan, portainerPlan, SERVER_IPV4 } from "../testing";
import { type FakeServerState, makeFakeHostFactory, otherAppsStub } from "./__fixtures__/hosts";
import { appControlHash } from "./plan";
import { controlApp } from "./run";

const okFetch: FetchLike = async () => new Response("ok", { status: 200 });

describe("controlApp on servers and localhost (T7903)", () => {
  it("stops and starts a two-server app in order, writes/removes marker, audits without secrets, and checks health on start", async () => {
    const plan = splitStagingPlan();
    const world = await snapshotWorld(plan, { answer: () => true });
    const { deps } = world;
    deps.fetch = okFetch;
    const secret = fakeSecret("hcloud-token");
    deps.env = {
      ...deps.env,
      HCLOUD_TOKEN: secret,
      OPSCREW_ACTIONS_RUN: "1",
      GITHUB_RUN_ID: "99",
      GITHUB_RUN_ATTEMPT: "2",
    };
    registerEnvSecrets(deps.redactor, deps.env);

    const { remote, executed } = makeFakeHostFactory({
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
          {
            id: "cccccccccccc333333333333",
            service: "cache",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:333333333333",
          },
        ],
        controllers: { autoscale: 1 },
      },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
      },
    });

    const requests: ApprovalRequest[] = [];
    const origRequest = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (req) => {
      requests.push(req);
      return origRequest(req);
    };

    const stopRes = await controlApp(deps, {
      verb: "stop",
      services: {
        remote,
        otherApps: otherAppsStub(remote),
        github: world.services.github,
      },
    });

    expect(stopRes.changed).toBe(true);
    expect(stopRes.servers).toEqual(["app", "data"]);
    expect(requests[0]?.confirmPhrase).toBe(plan.app.name);
    expect(requests[0]?.details).toContain("opscrew provision");

    const applies = executed.filter((e) => e.kind === "apply");
    expect(applies.map((a) => a.host)).toEqual([SERVER_IPV4, DATA_IPV4]);
    expect(applies[0]?.command).toContain(STOPPED_MARKER);
    expect(applies[0]?.command).toContain('"runId":"99-2"');
    expect(applies[1]?.command).toContain("docker compose stop -t 120 'db'");

    const auditText = JSON.stringify(deps.audit.entries);
    expect(auditText).toContain("plan app stop");
    expect(auditText).toContain("stop app on app");
    expect(auditText).toContain("stop app on data");
    expect(auditText).not.toContain(secret);

    // Start goes in reverse order (data -> app), removes marker, and checks health.
    executed.length = 0;
    const startRes = await controlApp(deps, {
      verb: "start",
      services: {
        remote,
        otherApps: otherAppsStub(remote),
        github: world.services.github,
      },
    });
    expect(startRes.changed).toBe(true);
    expect(startRes.servers).toEqual(["data", "app"]);
    expect(startRes.checked).toBe(true);

    const startApplies = executed.filter((e) => e.kind === "apply");
    expect(startApplies.map((a) => a.host)).toEqual([DATA_IPV4, SERVER_IPV4]);
    expect(startApplies[0]?.command).toContain(
      "docker compose start --wait --wait-timeout 300 'db'",
    );
    expect(startApplies[0]?.command).toContain(`rm -f ${STOPPED_MARKER}`);

    // Cloudflare Access's login page is no answer of the app's (#756).
    await controlApp(deps, {
      verb: "stop",
      services: { remote, otherApps: otherAppsStub(remote), github: world.services.github },
    });
    deps.fetch = async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com",
        },
      });
    const unasked = await controlApp(deps, {
      verb: "start",
      services: { remote, otherApps: otherAppsStub(remote), github: world.services.github },
    });
    expect(unasked).toMatchObject({ changed: true, checked: false });
    expect(unasked.summary).toContain("the app itself couldn't be asked from outside");
  });

  it("throws PLAN_HASH_MISMATCH before requesting approval when approved hashes do not match", async () => {
    const plan = stagingPlan([]);
    const world = await snapshotWorld(plan, { answer: () => true });
    let asked = false;
    world.deps.approvals.request = async () => {
      asked = true;
      throw new Error("should not ask");
    };
    const { remote } = makeFakeHostFactory({
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
      },
    });

    await expect(
      controlApp(world.deps, {
        verb: "stop",
        approved: ["0".repeat(64)],
        services: {
          remote,
          otherApps: otherAppsStub(remote),
          github: world.services.github,
        },
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof OpsCrewError && e.code === "PLAN_HASH_MISMATCH",
    );
    expect(asked).toBe(false);
  });

  it("handles nothing-to-do, marker-only stop, missing containers on start, pool copies, and partial failure", async () => {
    const plan = splitStagingPlan();
    const world = await snapshotWorld(plan, { answer: () => true });
    const { deps } = world;

    // 1. Already stopped WITH valid marker -> nothing to do.
    const alreadyStopped = makeFakeHostFactory({
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
        marker: { stoppedAt: "2026-12-11T09:00:00Z", runId: "1-1" },
      },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
        marker: { stoppedAt: "2026-12-11T09:00:00Z", runId: "1-1" },
      },
    });
    const noop = await controlApp(deps, {
      verb: "stop",
      services: {
        remote: alreadyStopped.remote,
        otherApps: otherAppsStub(alreadyStopped.remote),
        github: world.services.github,
      },
    });
    expect(noop.nothingToDo).toBe(true);
    expect(noop.changed).toBe(false);

    // 2. Stopped containers WITHOUT marker -> marker-only stop.
    const noMarker = makeFakeHostFactory({
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
      },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
      },
    });
    const markerOnly = await controlApp(deps, {
      verb: "stop",
      services: {
        remote: noMarker.remote,
        otherApps: otherAppsStub(noMarker.remote),
        github: world.services.github,
        randomHex: () => "abcdef012345",
      },
    });
    expect(markerOnly.changed).toBe(true);
    expect(noMarker.executed.filter((e) => e.kind === "apply")[0]?.command).not.toContain(
      "docker compose stop",
    );
    expect(noMarker.executed.filter((e) => e.kind === "apply")[0]?.command).toContain(
      '"runId":"local-abcdef012345"',
    );

    // 3. Gone container on start -> refused before changing anything.
    const gone = makeFakeHostFactory({
      [SERVER_IPV4]: { containers: [] },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
      },
    });
    await expect(
      controlApp(deps, {
        verb: "start",
        services: {
          remote: gone.remote,
          otherApps: otherAppsStub(gone.remote),
          github: world.services.github,
        },
      }),
    ).rejects.toThrow(/containers on app are gone/);

    // 4. A copy may run on a server made on demand -> whole-app stop refused (plan Q5).
    const withPool = (poolSlots: string) => {
      const hosts = makeFakeHostFactory({
        [SERVER_IPV4]: {
          containers: [
            {
              id: "aaaaaaaaaaaa111111111111",
              service: "app",
              state: "running",
              startedAt: "2026-12-11T08:00:00Z",
              image: "sha256:111111111111",
            },
          ],
          poolSlots,
        },
        [DATA_IPV4]: { containers: [] },
      });
      return controlApp(deps, {
        verb: "stop",
        services: {
          remote: hosts.remote,
          otherApps: otherAppsStub(hosts.remote),
          github: world.services.github,
        },
      });
    };
    await expect(
      withPool("slots 1 2 - 5\nweb-2 ready 12 used 1 2 - 0\nweb-3 spare 13 used 1 2 - 0\nend"),
    ).rejects.toThrow(/on-demand autoscaling pool has active copies \(web-2\)/);
    await expect(withPool("slots 1 2 - 5\nweb-2 rea")).rejects.toThrow(
      /can't read which servers on demand/,
    );

    // 5. Partial failure on second server stops and names changed vs remaining.
    const partialFail = makeFakeHostFactory({
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
      },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
        failApplyExit: 78,
      },
    });
    await expect(
      controlApp(deps, {
        verb: "stop",
        services: {
          remote: partialFail.remote,
          otherApps: otherAppsStub(partialFail.remote),
          github: world.services.github,
        },
      }),
    ).rejects.toThrow(/Already changed: app\. Not yet changed: data\./);
  });

  it("supports localhost (skips health check, no sudo) and own server with sudo", async () => {
    const local = stagingPlan([], { base: localPlan() });
    const localWorld = await snapshotWorld(local, { answer: () => true });
    const localHost = makeFakeHostFactory({
      localhost: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
      },
    });
    const localRes = await controlApp(localWorld.deps, {
      verb: "restart",
      service: "app",
      services: { remote: localHost.remote },
    });
    expect(localRes.changed).toBe(true);
    expect(localRes.checked).toBe(false);
    const localApply = localHost.executed.find((e) => e.kind === "apply");
    expect(localApply?.command).toContain("docker compose restart --no-deps 'app'");
    expect(localApply?.command).not.toContain("rm -f .stopped");
    expect(localApply?.command).not.toContain("mktemp .stopped");

    const own = stagingPlan([], { base: ownPlan() });
    const ownWorld = await snapshotWorld(own, { answer: () => true });
    await recordOwnServer(ownWorld.deps.paths, {
      host: OWN_IPV4,
      user: "ubuntu",
      port: 22,
      keyPath: "/tmp/test-key",
      agent: false,
    });
    const ownHost = makeFakeHostFactory({
      [OWN_IPV4]: {
        sudo: true,
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
      },
    });
    await controlApp(ownWorld.deps, {
      verb: "stop",
      service: "app",
      services: {
        remote: ownHost.remote,
        otherApps: otherAppsStub(ownHost.remote),
        github: ownWorld.services.github,
      },
    });
    const ownApply = ownHost.executed.find((e) => e.kind === "apply");
    expect(ownApply?.command).toMatch(/^sudo -n sh -c /);
  });

  it("matches appControlHash when approved hash is passed", async () => {
    const plan = stagingPlan([]);
    const world = await snapshotWorld(plan, { answer: () => true });
    const containers: AppControlContainer[] = [
      {
        id: "aaaaaaaaaaaa111111111111",
        service: "app",
        state: "running",
        startedAt: "2026-12-11T08:00:00Z",
        image: "sha256:111111111111",
      },
    ];
    const hash = appControlHash({
      verb: "stop",
      app: plan.app.name,
      environment: "staging",
      target: { provider: plan.target.provider },
      service: "app",
      servers: [{ name: "app", marker: "absent", containers }],
    });
    const { remote } = makeFakeHostFactory({ [SERVER_IPV4]: { containers } });
    const res = await controlApp(world.deps, {
      verb: "stop",
      service: "app",
      approved: [hash],
      services: {
        remote,
        otherApps: otherAppsStub(remote),
        github: world.services.github,
      },
    });
    expect(res.changed).toBe(true);
    expect(res.planHash).toBe(hash);
  });

  it("accepts uppercase --approve hash and rejects replaying the same hash after state changed (Findings 6 & 11)", async () => {
    const plan = stagingPlan([]);
    const world = await snapshotWorld(plan, { answer: () => true });
    const state: FakeServerState = {
      containers: [
        {
          id: "aaaaaaaaaaaa111111111111",
          service: "app",
          state: "running",
          startedAt: "2026-12-11T08:00:00Z",
          image: "sha256:111111111111",
        },
      ],
    };
    const hash = appControlHash({
      verb: "stop",
      app: plan.app.name,
      environment: "staging",
      target: { provider: plan.target.provider },
      servers: [{ name: "app", marker: "absent", containers: state.containers }],
    });
    const { remote } = makeFakeHostFactory({ [SERVER_IPV4]: state });
    const first = await controlApp(world.deps, {
      verb: "stop",
      approved: [hash.toUpperCase()],
      services: {
        remote,
        otherApps: otherAppsStub(remote),
        github: world.services.github,
      },
    });
    expect(first.changed).toBe(true);

    // Replaying the exact same stop command + hash fails with PLAN_HASH_MISMATCH (not nothingToDo).
    await expect(
      controlApp(world.deps, {
        verb: "stop",
        approved: [hash],
        services: {
          remote,
          otherApps: otherAppsStub(remote),
          github: world.services.github,
        },
      }),
    ).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
      hint: expect.stringContaining("If a container keeps restarting, `opscrew logs` shows why."),
    });
  });

  it("removes .stopped on parked autoscaler copies on whole-app start without starting app (Finding 5)", async () => {
    const base = splitStagingPlan();
    const scaled = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["copy1"] },
      servers: [
        ...(base.servers ?? []),
        {
          name: "copy1",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: {
        ...base.network,
        members: [
          ...(base.network?.members ?? []),
          {
            name: "copy1",
            address: "10.206.51.3",
            port: 51820,
            publicKey: `${"A".repeat(42)}A=`,
          },
        ],
      },
      processes: {
        cron: [],
        workers: [
          { name: "mailer", command: "node mailer.js", source: "user", servers: ["copy1"] },
        ],
      },
      scaling: {
        loadBalancer: { kind: "edge", policy: "round_robin" },
        // Its copy on copy1 is stopped as its queue is empty (feature 100).
        workerAutoscale: {
          monthlyBudgetCap: { amount: 60, currency: "EUR" },
          workers: [
            {
              worker: "mailer",
              copies: ["copy1"],
              maxCopies: 2,
              backlog: {
                command: "node queue.js",
                unit: "jobs",
                scaleOutAbove: 100,
                scaleInBelow: 5,
              },
              monthlyShare: { amount: 20, currency: "EUR" },
            },
          ],
        },
      },
    });
    const COPY1_IPV4 = "203.0.113.40";
    const asked: ApprovalRequest[] = [];
    const world = await snapshotWorld(scaled, {
      answer: (request) => {
        asked.push(request);
        return true;
      },
    });
    world.deps.fetch = (async () => new Response("ok", { status: 200 })) as FetchLike;
    await updateServerAddresses(world.deps.paths, (cur) => ({
      ...cur,
      servers: { ...(cur.servers ?? {}), copy1: { ipv4: COPY1_IPV4 } },
    }));

    const marker: StoppedMarker = {
      stoppedAt: "2026-12-11T10:00:00Z",
      runId: "local-111111111111",
    };
    const hostState: Record<string, FakeServerState> = {
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
          {
            id: "eeeeeeeeeeee555555555555",
            service: "cache",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:555555555555",
          },
          {
            id: "dddddddddddd444444444444",
            service: "mailer",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
        marker,
        activeCopies: [],
        activeWorkers: { mailer: ["app"] },
      },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
        marker,
      },
      [COPY1_IPV4]: {
        containers: [
          {
            id: "cccccccccccc333333333333",
            service: "app",
            state: "exited",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
        marker,
      },
    };
    const fake = makeFakeHostFactory(hostState);
    const res = await controlApp(world.deps, {
      verb: "start",
      services: {
        remote: fake.remote,
        otherApps: otherAppsStub(fake.remote),
        github: world.services.github,
        sleep: async () => {},
      },
    });
    expect(res.changed).toBe(true);
    const appApply = fake.executed.filter((e) => e.host === SERVER_IPV4 && e.kind === "apply");
    expect(appApply.map((e) => e.command).join("\n")).toMatch(/docker compose start .*mailer/);
    expect(JSON.stringify(asked)).toContain("stay stopped: mailer on copy1.");
    const copy1Apply = fake.executed.find((e) => e.host === COPY1_IPV4 && e.kind === "apply");
    expect(copy1Apply).toBeDefined();
    expect(copy1Apply?.command).toContain("rm -f .stopped");
    expect(copy1Apply?.command).not.toContain("docker compose start");
    expect(hostState[COPY1_IPV4]?.marker).toBeUndefined();
  });

  it("refuses unsupported targets, in-progress moves, and running deploys before any server read (Finding 7)", async () => {
    const swarmBase = stagingPlan([], { base: portainerPlan({ deployed: true }) });
    const swarm = DeployPlanSchema.parse({
      ...swarmBase,
      target: { ...swarmBase.target, swarm: true },
    });
    const swarmWorld = await snapshotWorld(swarm, { answer: () => true });
    let readCount = 0;
    const countingRemote = (host: string): RemoteExec => ({
      host,
      run: async () => {
        readCount += 1;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    await expect(
      controlApp(swarmWorld.deps, { verb: "stop", services: { remote: countingRemote } }),
    ).rejects.toThrow(/Swarm/i);
    expect(readCount).toBe(0);

    const movedBase = splitStagingPlan();
    const withMove = DeployPlanSchema.parse({
      ...movedBase,
      move: { service: "db", from: "app", to: "data", step: "started", copy: "dump" },
    });
    const moveWorld = await snapshotWorld(withMove, { answer: () => true });
    await expect(
      controlApp(moveWorld.deps, {
        verb: "stop",
        services: { remote: countingRemote, github: moveWorld.services.github },
      }),
    ).rejects.toThrow(/move/i);
    expect(readCount).toBe(0);

    const plain = stagingPlan([]);
    const deployWorld = await snapshotWorld(plain, { answer: () => true });
    await expect(
      controlApp(deployWorld.deps, {
        verb: "stop",
        services: {
          remote: countingRemote,
          github: {
            listWorkflowRuns: async () => [
              { id: 9, status: "in_progress", conclusion: null, htmlUrl: "https://example.test/9" },
            ],
          } as never,
        },
      }),
    ).rejects.toThrow(/deploy/i);
    expect(readCount).toBe(0);
  });

  it("refuses locked, held, and unreachable servers cleanly (Finding 7)", async () => {
    const plan = stagingPlan([]);
    const world = await snapshotWorld(plan, { answer: () => true });
    const baseContainers: AppControlContainer[] = [
      {
        id: "aaaaaaaaaaaa111111111111",
        service: "app",
        state: "running",
        startedAt: "2026-12-11T08:00:00Z",
        image: "sha256:111111111111",
      },
    ];

    const locked = makeFakeHostFactory({
      [SERVER_IPV4]: { containers: baseContainers, locked: true },
    });
    await expect(
      controlApp(world.deps, {
        verb: "stop",
        services: { remote: locked.remote, github: world.services.github },
      }),
    ).rejects.toThrow(/changing the app on server app right now/);

    const held = makeFakeHostFactory({
      [SERVER_IPV4]: { containers: baseContainers, held: "restore" },
    });
    await expect(
      controlApp(world.deps, {
        verb: "stop",
        services: { remote: held.remote, github: world.services.github },
      }),
    ).rejects.toThrow(/A restore holds the app on server app/);

    const promotion = makeFakeHostFactory({
      [SERVER_IPV4]: { containers: baseContainers, held: "promotion 2026-12-23T10:00:00.000Z" },
    });
    await expect(
      controlApp(world.deps, {
        verb: "start",
        services: { remote: promotion.remote, github: world.services.github },
      }),
    ).rejects.toMatchObject({
      message: "A database promotion holds the app on server app. Nothing was changed.",
      hint: "Run the same `opscrew db promote` again: it finishes the promotion, or ends it without promoting while the old primary still runs. On a server that was off when the promotion ended, `opscrew db replica rebuild` ends it. Then try again.",
    });

    // The encryption's hold is for deploys: the containers that are there use the volume.
    const encryption = makeFakeHostFactory({
      [SERVER_IPV4]: { containers: baseContainers, held: "encryption 2026-12-24T10:00:00Z" },
    });
    await expect(
      controlApp(world.deps, {
        verb: "stop",
        services: { remote: encryption.remote, github: world.services.github },
      }),
    ).resolves.toBeDefined();

    const unreachable = makeFakeHostFactory({
      [SERVER_IPV4]: { containers: [], unreachable: true },
    });
    await expect(
      controlApp(world.deps, {
        verb: "stop",
        services: { remote: unreachable.remote, github: world.services.github },
      }),
    ).rejects.toThrow(/Could not read the app's containers on server app/);
  });

  it("re-reads container ids/images on multi-server whole-app restart and fails on mid-restart change (Finding 7)", async () => {
    const plan = splitStagingPlan();
    const world = await snapshotWorld(plan, { answer: () => true });
    world.deps.fetch = (async () => new Response("ok", { status: 200 })) as FetchLike;
    const initial = (): Record<string, FakeServerState> => ({
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
          {
            id: "eeeeeeeeeeee555555555555",
            service: "cache",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:555555555555",
          },
        ],
      },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
      },
    });

    const ok = makeFakeHostFactory(initial());
    const res = await controlApp(world.deps, {
      verb: "restart",
      services: {
        remote: ok.remote,
        otherApps: otherAppsStub(ok.remote),
        github: world.services.github,
        sleep: async () => {},
      },
    });
    expect(res.changed).toBe(true);
    const applies = ok.executed.filter((e) => e.kind === "apply").map((e) => e.host);
    expect(applies).toEqual([SERVER_IPV4, DATA_IPV4, DATA_IPV4, SERVER_IPV4]);
    expect(ok.executed.filter((e) => e.kind === "read")).toHaveLength(4);

    const changed = initial();
    const dataInit = changed[DATA_IPV4];
    if (dataInit !== undefined) dataInit.onStopMutateId = "dddddddddddd999999999999";
    const drift = makeFakeHostFactory(changed);
    await expect(
      controlApp(world.deps, {
        verb: "restart",
        services: {
          remote: drift.remote,
          otherApps: otherAppsStub(drift.remote),
          github: world.services.github,
          sleep: async () => {},
        },
      }),
    ).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
    });
  });

  it("stops on three-server partial failure and names changed vs untouched servers (Finding 7)", async () => {
    const base = splitStagingPlan();
    const three = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["copy1"] },
      servers: [
        ...(base.servers ?? []),
        {
          name: "copy1",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: {
        ...base.network,
        members: [
          ...(base.network?.members ?? []),
          {
            name: "copy1",
            address: "10.206.51.3",
            port: 51820,
            publicKey: `${"A".repeat(42)}A=`,
          },
        ],
      },
      scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } },
    });
    const COPY1_IPV4 = "203.0.113.40";
    const world = await snapshotWorld(three, { answer: () => true });
    await updateServerAddresses(world.deps.paths, (cur) => ({
      ...cur,
      servers: { ...(cur.servers ?? {}), copy1: { ipv4: COPY1_IPV4 } },
    }));

    const servers: Record<string, FakeServerState> = {
      [COPY1_IPV4]: {
        containers: [
          {
            id: "cccccccccccc333333333333",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
        ],
        failApplyExit: 78,
      },
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:111111111111",
          },
          {
            id: "dddddddddddd444444444444",
            service: "cache",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:444444444444",
          },
        ],
      },
      [DATA_IPV4]: {
        containers: [
          {
            id: "bbbbbbbbbbbb222222222222",
            service: "db",
            state: "running",
            startedAt: "2026-12-11T08:00:00Z",
            image: "sha256:222222222222",
          },
        ],
      },
    };
    const fake = makeFakeHostFactory(servers);

    await expect(
      controlApp(world.deps, {
        verb: "stop",
        services: {
          remote: fake.remote,
          otherApps: otherAppsStub(fake.remote),
          github: world.services.github,
        },
      }),
    ).rejects.toThrow(
      /Already changed: app\. Not yet changed: copy1, the rest of app,? and data\./,
    );
    expect(fake.executed.some((e) => e.host === DATA_IPV4 && e.kind === "apply")).toBe(false);
    // The app's marker is there already, so no controller starts the copy or another one.
    expect(servers[SERVER_IPV4]?.marker).toBeDefined();

    // Again: app's processes, the copy, and only then the services its work may need.
    const copy = servers[COPY1_IPV4];
    if (copy === undefined) throw new Error("no copy");
    copy.failApplyExit = undefined;
    const before = fake.executed.length;
    await controlApp(world.deps, {
      verb: "stop",
      services: {
        remote: fake.remote,
        otherApps: otherAppsStub(fake.remote),
        github: world.services.github,
      },
    });
    const applied = fake.executed
      .slice(before)
      .filter((e) => e.kind === "apply")
      .map((e) => [e.host, /docker compose stop [^>]*/.exec(e.command)?.[0].trim()]);
    expect(applied.map(([host]) => host)).toEqual([
      SERVER_IPV4,
      COPY1_IPV4,
      SERVER_IPV4,
      DATA_IPV4,
    ]);
    expect(applied[0]?.[1]).not.toContain("'cache'");
    expect(applied[2]?.[1]).toContain("'cache'");
  });

  it.each(["start", "stop", "restart"] as const)(
    "refuses to %s an app that is closed for maintenance right after its read, and asks nothing (107)",
    async (verb) => {
      const plan = splitStagingPlan();
      const world = await snapshotWorld(plan, { answer: () => true });
      world.deps.fetch = okFetch;
      const { remote, executed } = makeFakeHostFactory({
        [SERVER_IPV4]: { containers: [] },
        // Closed on one server only: a deploy or an `on` cut on its way.
        [DATA_IPV4]: {
          containers: [],
          closed: { closedAt: "2026-12-24T08:00:00Z", runId: "1-1" },
        },
      });
      await expect(
        controlApp(world.deps, {
          verb,
          services: {
            remote,
            otherApps: otherAppsStub(remote),
            github: world.services.github,
          },
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("closed for maintenance"),
        hint: expect.stringContaining("opscrew maintenance off"),
      });
      expect(world.handler.requests).toEqual([]);
      expect(executed.map(({ kind }) => kind)).toEqual(["read", "read"]);
    },
  );

  it.each(["restarting", "paused"])(
    "stops an app whose container is %s, not only its mark (#590)",
    async (state) => {
      const world = await snapshotWorld(stagingPlan([]), { answer: () => true });
      const fake = makeFakeHostFactory({
        [SERVER_IPV4]: {
          containers: [
            {
              id: "aaaaaaaaaaaa111111111111",
              service: "app",
              state,
              startedAt: "2026-12-11T10:30:00Z",
              image: "sha256:111111111111",
            },
          ],
          // Also with the mark of an earlier stop, which it ran after.
          marker: { stoppedAt: "2026-12-11T09:00:00Z", runId: "1-1" },
        },
      });
      await controlApp(world.deps, {
        verb: "stop",
        services: {
          remote: fake.remote,
          otherApps: otherAppsStub(fake.remote),
          github: world.services.github,
        },
      });
      const [apply] = fake.executed.filter((e) => e.kind === "apply");
      expect(apply?.command).toContain("docker compose stop 'app'");
      expect(apply?.command).toContain("mktemp .stopped");
      const details = world.handler.requests.at(-1)?.details ?? "";
      expect(details).toContain("Stops the selected containers without removing them");
      expect(details).toContain(state);
      expect(details).not.toContain("already stopped");
    },
  );

  it("marks the stop again when the app ran after the last one and is down now (#590)", async () => {
    const world = await snapshotWorld(stagingPlan([]), { answer: () => true });
    const fake = makeFakeHostFactory({
      [SERVER_IPV4]: {
        containers: [
          {
            id: "aaaaaaaaaaaa111111111111",
            service: "app",
            state: "exited",
            startedAt: "2026-12-11T10:30:00Z",
            image: "sha256:111111111111",
          },
        ],
        marker: { stoppedAt: "2026-12-11T09:00:00Z", runId: "1-1" },
      },
    });
    const result = await controlApp(world.deps, {
      verb: "stop",
      services: {
        remote: fake.remote,
        otherApps: otherAppsStub(fake.remote),
        github: world.services.github,
      },
    });
    expect(result.changed).toBe(true);
    const applies = fake.executed.filter((e) => e.kind === "apply");
    expect(applies).toHaveLength(1);
    expect(applies[0]?.command).toContain("mktemp .stopped");
    expect(applies[0]?.command).not.toContain("docker compose stop");
  });

  it("includes marker state in the hash so marker-only stop/start replays fail with PLAN_HASH_MISMATCH (L3) and avoids duplicated read error prefix (N1)", async () => {
    const plan = stagingPlan([]);
    const world = await snapshotWorld(plan, { answer: () => true });
    world.deps.fetch = okFetch;
    // Marker-only stop: containers already exited, marker absent -> writes .stopped.
    const exitedContainers = [
      {
        id: "aaaaaaaaaaaa111111111111",
        service: "app",
        state: "exited",
        startedAt: "2026-12-11T08:00:00Z",
        image: "sha256:111111111111",
      },
    ];
    const stopFake = makeFakeHostFactory({
      [SERVER_IPV4]: { containers: exitedContainers },
    });
    const stopHash = appControlHash({
      verb: "stop",
      app: plan.app.name,
      environment: "staging",
      target: { provider: plan.target.provider },
      servers: [{ name: "app", marker: "absent", containers: exitedContainers }],
    });
    const appliedStop = await controlApp(world.deps, {
      verb: "stop",
      approved: [stopHash],
      services: {
        remote: stopFake.remote,
        otherApps: otherAppsStub(stopFake.remote),
        github: world.services.github,
      },
    });
    expect(appliedStop.changed).toBe(true);
    // Replaying Run 2 with the same hash must throw PLAN_HASH_MISMATCH, not exit 0 "nothing to do".
    await expect(
      controlApp(world.deps, {
        verb: "stop",
        approved: [stopHash],
        services: {
          remote: stopFake.remote,
          otherApps: otherAppsStub(stopFake.remote),
          github: world.services.github,
        },
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // Marker-only start: containers already running, stale .stopped present -> removes .stopped.
    const runningContainers = [
      {
        id: "aaaaaaaaaaaa111111111111",
        service: "app",
        state: "running",
        startedAt: "2026-12-11T08:00:00Z",
        image: "sha256:111111111111",
      },
    ];
    const startFake = makeFakeHostFactory({
      [SERVER_IPV4]: {
        containers: runningContainers,
        marker: { stoppedAt: "2026-12-12T10:00:00Z", runId: "local-1234567890ab" },
      },
    });
    const startHash = appControlHash({
      verb: "start",
      app: plan.app.name,
      environment: "staging",
      target: { provider: plan.target.provider },
      servers: [{ name: "app", marker: "valid", containers: runningContainers }],
    });
    const appliedStart = await controlApp(world.deps, {
      verb: "start",
      approved: [startHash],
      services: {
        remote: startFake.remote,
        otherApps: otherAppsStub(startFake.remote),
        github: world.services.github,
      },
    });
    expect(appliedStart.changed).toBe(true);
    await expect(
      controlApp(world.deps, {
        verb: "start",
        approved: [startHash],
        services: {
          remote: startFake.remote,
          otherApps: otherAppsStub(startFake.remote),
          github: world.services.github,
        },
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // N1: read error does not duplicate "Could not read the app's containers on server app:".
    const err = await controlApp(world.deps, {
      verb: "stop",
      services: {
        remote: (host: string) => ({
          host,
          run: async () => ({ exitCode: 255, stdout: "", stderr: "boom", timedOut: false }),
        }),
        otherApps: otherAppsStub(startFake.remote),
        github: world.services.github,
      },
    }).catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain(
      "Could not read the app's containers on server app: Could not read",
    );
  });
});
