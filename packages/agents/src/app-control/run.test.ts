import {
  type AppControlContainer,
  STOPPED_MARKER,
  type StoppedMarker,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, CommandResult, FetchLike, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, registerEnvSecrets } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import { recordOwnServer } from "../shared";
import {
  DATA_IPV4,
  snapshotWorld,
  splitStagingPlan,
  stagingPlan,
} from "../snapshot/__fixtures__/world";
import { noOtherApps, OWN_IPV4, ownPlan, SERVER_IPV4 } from "../testing";
import { appControlHash } from "./plan";
import { controlApp } from "./run";

interface FakeServerState {
  containers: AppControlContainer[];
  marker?: StoppedMarker | "unreadable";
  locked?: boolean;
  held?: string;
  activeCopies?: string[];
  provisionedPoolCopies?: string[];
  controllers?: { autoscale?: number; crashLoop?: number };
  unreachable?: boolean;
  failApplyExit?: number;
  sudo?: boolean;
}

function readOutput(state: FakeServerState): string {
  const lines = ["===CONTAINERS==="];
  for (const c of state.containers) {
    lines.push(`${c.id}|${c.service}|${c.state}|${c.startedAt}|${c.image}`);
  }
  lines.push("===MARKER===");
  if (state.marker === undefined) {
    lines.push("absent");
  } else if (state.marker === "unreadable") {
    lines.push("unreadable");
  } else {
    lines.push("present", JSON.stringify(state.marker));
  }
  lines.push("===LOCK===", state.locked ? "held" : "free");
  lines.push("===HELD===", state.held ? `held ${state.held}` : "none");
  lines.push("===ACTIVE_COPIES===");
  if (state.activeCopies === undefined) {
    lines.push("absent");
  } else {
    lines.push("present", ...state.activeCopies);
  }
  lines.push("===POOL_COPIES===", ...(state.provisionedPoolCopies ?? []));
  lines.push("===CONTROLLERS===");
  if (state.controllers?.autoscale !== undefined) {
    lines.push(`autoscale=${state.controllers.autoscale}`);
  }
  if (state.controllers?.crashLoop !== undefined) {
    lines.push(`crash-loop=${state.controllers.crashLoop}`);
  }
  lines.push("===END===", "");
  return lines.join("\n");
}

function makeFakeHostFactory(servers: Record<string, FakeServerState>) {
  const executed: { host: string; kind: "read" | "apply" | "other"; command: string }[] = [];
  const remote = (host: string): RemoteExec => {
    const state = servers[host];
    return {
      host,
      async run(command): Promise<CommandResult> {
        if (state?.unreachable) {
          return { exitCode: 255, stdout: "", stderr: "ssh: connect timed out", timedOut: false };
        }
        if (command.includes("id -u")) {
          return {
            exitCode: 0,
            stdout: state?.sudo ? "sudo\n" : "root\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (command.includes("app-control.read")) {
          executed.push({ host, kind: "read", command });
          return {
            exitCode: 0,
            stdout: readOutput(state ?? { containers: [] }),
            stderr: "",
            timedOut: false,
          };
        }
        if (command.includes("app-control.apply")) {
          executed.push({ host, kind: "apply", command });
          if (state?.failApplyExit !== undefined) {
            return {
              exitCode: state.failApplyExit,
              stdout: state.failApplyExit === 78 ? "failed-step 1\n" : "",
              stderr: "",
              timedOut: false,
            };
          }
          if (state !== undefined) {
            if (command.includes("docker compose stop")) {
              state.containers = state.containers.map((c) => ({ ...c, state: "exited" }));
            }
            if (command.includes("docker compose start")) {
              state.containers = state.containers.map((c) => ({ ...c, state: "running" }));
            }
          }
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        executed.push({ host, kind: "other", command });
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };
  };
  return { remote, executed };
}

const okFetch: FetchLike = async () => new Response("ok", { status: 200 });

function otherAppsStub(remote: (host: string) => RemoteExec) {
  return {
    remote,
    inspect: async () => noOtherApps(),
  };
}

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

    // 4. On-demand pool has active copies -> whole-app stop refused (plan Q5).
    const poolActive = makeFakeHostFactory({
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
        provisionedPoolCopies: ["pool-1"],
      },
      [DATA_IPV4]: { containers: [] },
    });
    await expect(
      controlApp(deps, {
        verb: "stop",
        services: {
          remote: poolActive.remote,
          otherApps: otherAppsStub(poolActive.remote),
          github: world.services.github,
        },
      }),
    ).rejects.toThrow(/on-demand autoscaling pool has active copies/);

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
      servers: [{ name: "app", containers }],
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
});
