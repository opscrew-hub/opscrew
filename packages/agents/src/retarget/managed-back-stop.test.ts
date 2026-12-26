import { describe, expect, it } from "vitest";
import { type FakeServerState, makeFakeHostFactory } from "../app-control/__fixtures__/hosts";
import { ensureDeployKey, recordServerAddress } from "../shared";
import { managedCloudProject, SERVER_IPV4 } from "../testing";
import { type BackSide, backDeps } from "./managed-back-side";
import { requireStoppable, startOld, stopOld, stopTakes } from "./managed-back-stop";
import { readMoveRecord } from "./managed-side";

const container = (service: string, state = "running") => ({
  id: service.padEnd(24, "0").replace(/[^0-9a-f]/g, "a"),
  service,
  state,
  startedAt: "2026-12-11T08:00:00Z",
  image: `sha256:${"1".repeat(12)}`,
});

/** The app on a server of AWS's (`ec2-compose`), which OpsCrew deploys to over SSH. */
async function onServer(more: Partial<FakeServerState> = {}) {
  const project = await managedCloudProject("aws", {
    setFlags: ["compute.service=ec2-compose"],
  });
  const { cloud, deps, plan } = project;
  await ensureDeployKey(deps.paths, deps.redactor);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  const server: FakeServerState = { containers: [container("app")], ...more };
  const { executed, remote } = makeFakeHostFactory({ [SERVER_IPV4]: server });
  const side = {
    base: {
      deps,
      plan: { ...plan, retarget: { step: "started", startedAt: "2026-12-11T09:00:00.000Z" } },
      services: { remote },
    },
    fresh: backDeps(deps),
    deps,
    old: plan,
    cloud: "AWS",
  } as unknown as BackSide;
  const applied = () => executed.filter(({ kind }) => kind === "apply").map((one) => one.command);
  return { applied, cloud, deps, plan, server, side, services: { remote } };
}

describe("the app on a server of AWS's, stopped for a move away (feature 104)", () => {
  it("stops and starts it the way `opscrew stop` does, with its marker", async () => {
    const { applied, cloud, deps, plan, server, side, services } = await onServer();
    await requireStoppable(deps, plan, services, cloud);
    expect(applied()).toEqual([]);

    expect(await stopOld(side)).toBe(true);
    expect(server.containers.map(({ state }) => state)).toEqual(["exited"]);
    expect(server.marker).toBeDefined();
    expect((await readMoveRecord(side)).stopped).toMatchObject({ web: { services: "app" } });
    // Again after a cut: it stays the move's to start.
    expect(await stopOld(side)).toBe(false);
    expect((await readMoveRecord(side)).stopped).toMatchObject({ web: { services: "app" } });
    // Docker says of one that ran in between when it started, though it is stopped by now.
    server.containers = [{ ...container("app", "exited"), startedAt: "2026-12-11T10:00:00Z" }];
    expect(await stopOld(side)).toBe(true);

    await startOld(side);
    expect(server.containers.map(({ state }) => state)).toEqual(["running"]);
    expect(server.marker).toBeUndefined();
    expect((await readMoveRecord(side)).stopped).toEqual({});
    const before = applied().length;
    await startOld(side);
    expect(applied().length).toBe(before);
    // Nothing of it goes through AWS's own calls.
    expect(cloud.calls.filter(({ method }) => /App$/.test(method))).toEqual([]);
  });

  it("stops nothing where the user stopped the app, and a way back starts it", async () => {
    const { applied, server, side } = await onServer({
      containers: [container("app", "exited")],
    });
    expect(await stopOld(side)).toBeUndefined();
    expect(applied()).toEqual([]);
    await startOld(side);
    expect(server.containers.map(({ state }) => state)).toEqual(["running"]);
  });

  it("refuses while a deploy changes it, or when the server doesn't answer", async () => {
    const locked = await onServer({ locked: true });
    await expect(
      requireStoppable(locked.deps, locked.plan, locked.services, locked.cloud),
    ).rejects.toThrow("is changing the app on AWS right now. Nothing was changed.");
    const gone = await onServer({ unreachable: true });
    await expect(
      requireStoppable(gone.deps, gone.plan, gone.services, gone.cloud),
    ).rejects.toMatchObject({
      message: expect.stringContaining("couldn't read the app's containers on its server on AWS"),
      hint: expect.stringContaining("answers SSH"),
    });
  });

  it("says how long a Lambda function takes to stop, and nothing for another", async () => {
    const { plan } = await managedCloudProject("aws");
    expect(stopTakes(plan)).toBeUndefined();
    const lambda = { ...plan, target: { ...plan.target, compute: "lambda-web" } } as typeof plan;
    expect(stopTakes(lambda)).toContain("up to 15 minutes");
  });
});
