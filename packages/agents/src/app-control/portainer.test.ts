import { Readable } from "node:stream";
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  type PortainerClient,
} from "@opscrew/connector-portainer";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { portainerStackName } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { recordPortainerConnection } from "../shared";
import { snapshotWorld, stagingPlan } from "../snapshot/__fixtures__/world";
import { portainerPlan } from "../testing";
import { controlApp } from "./run";

type PortainerStack = NonNullable<Awaited<ReturnType<PortainerClient["getStack"]>>>;

function makeFakePortainer(initial: PortainerStack) {
  let current: PortainerStack = { ...initial };
  const calls: string[] = [];

  const client: PortainerClient = {
    dockerProxyTransport() {
      return {
        async request(req: { method: string; path: string }) {
          calls.push(`docker:${req.method}:${req.path}`);
          if (req.path.startsWith("/containers/json")) {
            return {
              status: 200,
              headers: {},
              body: Readable.from([
                Buffer.from(
                  JSON.stringify([
                    {
                      Id: "aaaaaaaaaaaa111111111111",
                      Names: [`/${current.name}-app-1`],
                      Image: "ghcr.io/acme/shop@sha256:111111111111",
                      State: current.status === 1 ? "running" : "exited",
                      Status: current.status === 1 ? "Up 2 hours" : "Exited (0)",
                      Labels: {
                        [COMPOSE_PROJECT_LABEL]: current.name,
                        [COMPOSE_SERVICE_LABEL]: "app",
                      },
                      Mounts: [],
                    },
                  ]),
                ),
              ]),
            };
          }
          // No snapshots volume, so no note of partly changed data to read.
          if (req.path.startsWith("/volumes/")) {
            return { status: 404, headers: {}, body: Readable.from([Buffer.from("{}")]) };
          }
          return { status: 200, headers: {}, body: Readable.from([Buffer.from("{}")]) };
        },
      };
    },
    async listStacks() {
      calls.push("listStacks");
      return [current];
    },
    async getStack(id: number) {
      calls.push(`getStack:${id}`);
      return id === current.id ? { ...current } : undefined;
    },
    async stopStack(id: number) {
      calls.push(`stopStack:${id}`);
      current = { ...current, status: 2 };
      return { ...current };
    },
    async startStack(id: number) {
      calls.push(`startStack:${id}`);
      current = {
        ...current,
        status: 1,
        deploymentStatus: [{ status: 1, time: 1765447200 }],
      };
      return { ...current };
    },
  } as unknown as PortainerClient;

  return {
    clientFactory: () => client,
    calls,
    setStack(next: PortainerStack) {
      current = { ...next };
    },
  };
}

async function setupPortainer(initialStatus: number) {
  const plan = stagingPlan([], { base: portainerPlan() });
  const world = await snapshotWorld(plan, { answer: () => true });
  const { deps } = world;
  deps.env = { ...deps.env, PORTAINER_API_KEY: fakeSecret("cloudflare-token") };
  const stackName = portainerStackName(plan);
  await recordPortainerConnection(deps.paths, {
    url: "https://portainer.example.com",
    environmentId: 3,
    environmentName: "local",
    created: {
      stacks: [{ id: 7, name: stackName, role: "app" }],
      volumes: [],
    },
  });
  const fake = makeFakePortainer({
    id: 7,
    name: stackName,
    endpointId: 3,
    status: initialStatus,
    deploymentStatus: [],
  } as unknown as PortainerStack);
  return { deps, plan, fake, stackName, github: world.services.github };
}

describe("controlApp on standalone Portainer (T7904, US4)", () => {
  it("refuses --service before any Portainer API call", async () => {
    const { deps, fake, github } = await setupPortainer(1);
    await expect(
      controlApp(deps, {
        verb: "stop",
        service: "app",
        services: { portainer: { client: fake.clientFactory }, github },
      }),
    ).rejects.toThrow(
      "Portainer starts and stops a whole stack, so --service is not available on Portainer, nothing was changed. Run the command without --service.",
    );
    expect(fake.calls).toEqual([]);
  });

  it("stops an active stack (requiring typed name), starts a stopped stack, and restarts with one approval", async () => {
    const { deps, plan, fake, github } = await setupPortainer(1);
    const requests: ApprovalRequest[] = [];
    const orig = deps.approvals.request.bind(deps.approvals);
    deps.approvals.request = async (r) => {
      requests.push(r);
      return orig(r);
    };

    const stopRes = await controlApp(deps, {
      verb: "stop",
      services: {
        portainer: { client: fake.clientFactory },
        github,
        sleep: async () => {},
      },
    });
    expect(stopRes.changed).toBe(true);
    expect(stopRes.stackId).toBe(7);
    expect(requests[0]?.confirmPhrase).toBe(plan.app.name);
    expect(requests[0]?.details).toContain("Portainer stack:");
    expect(fake.calls).toContain("stopStack:7");

    const auditText = JSON.stringify(deps.audit.entries);
    expect(auditText).toContain("portainer stack 7");

    const startRes = await controlApp(deps, {
      verb: "start",
      services: {
        portainer: { client: fake.clientFactory },
        github,
        sleep: async () => {},
      },
    });
    expect(startRes.changed).toBe(true);
    expect(requests[1]?.confirmPhrase).toBeUndefined();
    expect(fake.calls).toContain("startStack:7");

    fake.calls.length = 0;
    const restartRes = await controlApp(deps, {
      verb: "restart",
      services: {
        portainer: { client: fake.clientFactory },
        github,
        sleep: async () => {},
      },
    });
    expect(restartRes.changed).toBe(true);
    expect(fake.calls).toContain("stopStack:7");
    expect(fake.calls).toContain("startStack:7");
  });

  it("returns nothing-to-do for already stopped/active stack, refuses deploying stack (status 3), and checks PLAN_HASH_MISMATCH", async () => {
    const { deps, fake, github, stackName } = await setupPortainer(2);
    const noopStop = await controlApp(deps, {
      verb: "stop",
      services: { portainer: { client: fake.clientFactory }, github },
    });
    expect(noopStop.nothingToDo).toBe(true);
    expect(fake.calls).not.toContain("stopStack:7");

    fake.setStack({
      id: 7,
      name: stackName,
      endpointId: 2,
      status: 1,
      deploymentStatus: [],
    } as unknown as PortainerStack);
    const noopStart = await controlApp(deps, {
      verb: "start",
      services: { portainer: { client: fake.clientFactory }, github },
    });
    expect(noopStart.nothingToDo).toBe(true);

    fake.setStack({
      id: 7,
      name: stackName,
      endpointId: 2,
      status: 3,
      deploymentStatus: [],
    } as unknown as PortainerStack);
    await expect(
      controlApp(deps, {
        verb: "stop",
        services: { portainer: { client: fake.clientFactory }, github },
      }),
    ).rejects.toThrow(/Portainer is deploying the stack/);

    fake.setStack({
      id: 7,
      name: stackName,
      endpointId: 2,
      status: 1,
      deploymentStatus: [],
    } as unknown as PortainerStack);
    await expect(
      controlApp(deps, {
        verb: "stop",
        approved: ["0".repeat(64)],
        services: { portainer: { client: fake.clientFactory }, github },
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof OpsCrewError && e.code === "PLAN_HASH_MISMATCH",
    );

    // Run 2 twice on Portainer with the same stop hash -> PLAN_HASH_MISMATCH (not nothingToDo),
    // and uppercase hash is accepted on the first run.
    const first = await controlApp(deps, {
      verb: "stop",
      services: { portainer: { client: fake.clientFactory }, github },
    });
    expect(first.changed).toBe(true);
    expect(first.planHash).toBeDefined();
    await expect(
      controlApp(deps, {
        verb: "stop",
        approved: [(first.planHash as string).toUpperCase()],
        services: { portainer: { client: fake.clientFactory }, github },
      }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof OpsCrewError && e.code === "PLAN_HASH_MISMATCH",
    );
  });
});
