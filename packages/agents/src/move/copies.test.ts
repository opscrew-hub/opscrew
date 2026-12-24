import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { updateServerAddresses } from "../shared";
import { writePoolRecord } from "../shared/pool-record";
import { POOL_RECORD } from "../testing/created-servers";
import { moveWorld } from "./__fixtures__/world";
import {
  requireCopiesStopped,
  requireNoCopiesElsewhere,
  requireNoRemovedServers,
  runningCopies,
  stoppedCopiesNote,
} from "./copies";

const words = { again: "opscrew cloudflare move --finish", noWayBack: true };

describe("runningCopies", () => {
  it("counts a worker the plan no longer has by the app's image, and no other service", async () => {
    const w = await moveWorld({ step: "deployed" });
    const { running, images } = w.servers.data;
    images.set("db", "postgres:17@sha256:1");
    for (const [service, image] of [
      ["mailer", "ghcr.io/acme/shop@sha256:2"],
      ["reports", "ghcr.io/acme/shop:abc"],
      ["blog", "ghcr.io/acme/shop/blog@sha256:3"],
    ] as const) {
      running.add(service);
      images.set(service, image);
    }
    expect(await runningCopies(w.deps, w.plan, w.services, words)).toEqual([
      { server: "data", services: ["mailer", "reports"] },
    ]);
  });
});

describe("a container Docker names only by its image's id", () => {
  it("counts for a service the plan doesn't have, never for one of its services", async () => {
    const w = await moveWorld({ step: "deployed" });
    const { running, images } = w.servers.data;
    images.set("db", "0123456789ab");
    running.add("mailer");
    images.set("mailer", "sha256:0123456789abcdef");
    expect(await runningCopies(w.deps, w.plan, w.services, words)).toEqual([
      { server: "data", services: ["mailer"] },
    ]);
  });
});

describe("servers on demand that left the plan (100, T10021)", () => {
  it("says what deletes them, after the abort of a move that provision waits for", async () => {
    const w = await moveWorld({ step: "deployed" });
    const { plan } = w;
    const move = { what: "a move to another server", again: "opscrew retarget --to own" };
    await requireNoCopiesElsewhere(w.deps, plan, move);

    await writePoolRecord(w.deps.paths, POOL_RECORD);
    await expect(requireNoCopiesElsewhere(w.deps, plan, move)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: "Run `opscrew provision`: it deletes them at the provider. Then run `opscrew retarget --to own` again.",
    });
    const abort = { command: "opscrew retarget --abort", restart: move.again };
    await expect(
      requireNoCopiesElsewhere(w.deps, plan, { ...move, again: "opscrew retarget", abort }),
    ).rejects.toMatchObject({
      hint: "Run `opscrew retarget --abort` first (`opscrew provision` waits for the move in progress), then `opscrew provision`: it deletes them at the provider. Then run `opscrew retarget --to own` again.",
    });
  });
});

describe("a server that is gone", () => {
  const GONE =
    "If server data no longer exists, first check in the provider's console that it is deleted or lost for good, not just turned off or unreachable: OpsCrew won't look there any more, and what a copy there still writes would be lost. Only then take it out of opscrew/plan.yaml (servers, each servers list that names it, scaling.autoscale.statelessCopies and network.members) and remove data under servers and ownServers in .opscrew/server.json. Then run `opscrew cloudflare move --finish` again.";

  it("gives the way on when the server doesn't answer, over SSH or the private network", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.data.run = async () => ({ exitCode: 255, stdout: "", stderr: "" });
    await expect(runningCopies(w.deps, w.plan, w.services, words)).rejects.toMatchObject({
      message: "OpsCrew could not reach server data over SSH to see what runs there.",
      hint: `Check that it is on and reachable, then run \`opscrew cloudflare move --finish\` again. ${GONE}`,
    });
    w.servers.data.run = async () => {
      throw new OpsCrewError("COMMAND_FAILED", "The tunnel looks down.", { hint: "Check it." });
    };
    await expect(runningCopies(w.deps, w.plan, w.services, words)).rejects.toMatchObject({
      message: "The tunnel looks down.",
      hint: `Check it. ${GONE}`,
    });
  });

  it("says nothing of it when Docker there answers with an error: the server exists", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.data.fail = /docker ps --filter/;
    const error = await runningCopies(w.deps, w.plan, w.services, words).catch((e: unknown) => e);
    expect((error as OpsCrewError).hint).not.toContain("no longer exists");
  });

  it("goes on once the server is out of the plan and of this computer's record", async () => {
    const w = await moveWorld({ step: "deployed" });
    const { servers: _none, ...plan } = w.plan;
    await expect(requireNoRemovedServers(w.deps, plan, words)).rejects.toMatchObject({
      hint: expect.stringContaining(
        "remove data under servers and ownServers in .opscrew/server.json",
      ),
    });
    await updateServerAddresses(w.deps.paths, ({ servers: _gone, ...rest }) => rest);
    expect(await runningCopies(w.deps, plan, w.services, words)).toEqual([]);
  });
});

describe("a server of the user's own that is out of the plan and gone", () => {
  const WAY =
    "If server web-2 no longer exists, first check in the provider's console that it is deleted or lost for good, not just turned off or unreachable: OpsCrew won't look there any more, and what a copy there still writes would be lost. Only then remove web-2 under ownServers in .opscrew/server.json instead, and run `opscrew retarget` again.";
  const own = { host: "203.0.113.40", port: 22, user: "admin", agent: true as const };
  const abort = { command: "opscrew retarget --abort", restart: "opscrew retarget --to own" };

  it.each([
    [
      "at the start",
      { again: "opscrew retarget" },
      "Run `opscrew provision`: it takes the app off server web-2. Then run `opscrew retarget` again.",
    ],
    [
      "in a move in progress",
      { again: "opscrew retarget", abort },
      "Run `opscrew retarget --abort` first, then `opscrew provision`: it takes the app off server web-2. Then run `opscrew retarget --to own` again.",
    ],
  ])("has a way on %s, which works", async (_when, ordinary, provision) => {
    const w = await moveWorld({ step: "deployed" });
    await updateServerAddresses(w.deps.paths, (c) => ({ ...c, ownServers: { "web-2": own } }));
    await expect(requireNoRemovedServers(w.deps, w.plan, ordinary)).rejects.toMatchObject({
      hint: `${provision} ${WAY}`,
    });
    await updateServerAddresses(w.deps.paths, ({ ownServers: _gone, ...rest }) => rest);
    await requireNoRemovedServers(w.deps, w.plan, ordinary);
  });

  it("names only the user's own servers: provision removes a cloud server that is gone", async () => {
    const w = await moveWorld({ step: "deployed" });
    await updateServerAddresses(w.deps.paths, (c) => ({
      ...c,
      servers: { ...c.servers, "web-3": { ipv4: "203.0.113.41" } },
      ownServers: { "web-2": own },
    }));
    await expect(
      requireNoRemovedServers(w.deps, w.plan, { again: "opscrew retarget" }),
    ).rejects.toMatchObject({
      hint: `Run \`opscrew provision\`: it takes the app off server web-3 and server web-2. Then run \`opscrew retarget\` again. ${WAY}`,
    });
  });
});

describe("a worker whose copies scale on its queue", () => {
  /** The worker `mailer` with a copy on `data`, which `scaling.workerAutoscale` starts and stops. */
  const scaled = (plan: DeployPlan) =>
    ({
      ...plan,
      processes: {
        ...plan.processes,
        workers: [{ name: "mailer", command: "node mailer.js", source: "user", servers: ["data"] }],
      },
      scaling: { workerAutoscale: { workers: [{ worker: "mailer", copies: ["data"] }] } },
    }) as unknown as DeployPlan;

  it("counts a copy the controller started, not one it stopped", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.data.running.add("mailer");
    expect(await runningCopies(w.deps, scaled(w.plan), w.services, words)).toEqual([
      { server: "data", services: ["mailer"] },
    ]);
    // Its container stays there, exited: it writes nothing.
    w.servers.data.running.delete("mailer");
    expect(await runningCopies(w.deps, scaled(w.plan), w.services, words)).toEqual([]);
  });

  it("is the window's to stop, never the user's", async () => {
    const w = await moveWorld({ step: "deployed" });
    const plan = scaled(w.plan);
    w.servers.data.running.add("mailer");
    await requireCopiesStopped(w.deps, plan, w.services, { ...words, stopsScaled: true });
    // Once the window stopped it, whatever runs counts.
    await expect(requireCopiesStopped(w.deps, plan, w.services, words)).rejects.toMatchObject({
      message: expect.stringContaining("shop still runs on other servers (mailer on server data)"),
      hint: "Something other than OpsCrew started them. Run `opscrew cloudflare move --finish` again: it stops the copies that scale by themselves.",
    });
    expect(stoppedCopiesNote(plan)).toBeUndefined();
    // The autoscaler doesn't touch this one.
    w.servers.data.running.add("blog");
    w.servers.data.images.set("blog", "sha256:0123456789abcdef");
    await expect(
      requireCopiesStopped(w.deps, plan, w.services, { ...words, stopsScaled: true }),
    ).rejects.toMatchObject({
      hint: "As deploy, stop them for the move: on server data, run `cd /srv/apps/shop && docker compose stop blog`. Then run `opscrew cloudflare move --finish` again. The deploy it runs starts them again.",
    });
  });
});

describe("a web copy that scales by itself", () => {
  /** A copy on `data`, which `scaling.autoscale` starts by itself. */
  const scaled = (plan: DeployPlan) =>
    ({
      ...plan,
      app: { ...plan.app, servers: ["data"] },
      scaling: { autoscale: { statelessCopies: ["data"] } },
    }) as unknown as DeployPlan;

  it("is the window's to stop, never the user's", async () => {
    const w = await moveWorld({ step: "deployed" });
    const plan = scaled(w.plan);
    w.servers.data.running.add("app");
    await requireCopiesStopped(w.deps, plan, w.services, { ...words, stopsScaled: true });
    // Once the window stopped it, whatever runs counts.
    await expect(requireCopiesStopped(w.deps, plan, w.services, words)).rejects.toMatchObject({
      message: expect.stringContaining("shop still runs on other servers (app on server data)"),
      hint: "Something other than OpsCrew started them. Run `opscrew cloudflare move --finish` again: it stops the copies that scale by themselves.",
    });
    expect(stoppedCopiesNote(plan)).toBeUndefined();
    // The autoscaler doesn't touch this one.
    w.servers.data.running.add("blog");
    w.servers.data.images.set("blog", "sha256:0123456789abcdef");
    await expect(
      requireCopiesStopped(w.deps, plan, w.services, { ...words, stopsScaled: true }),
    ).rejects.toMatchObject({
      hint: "As deploy, stop them for the move: on server data, run `cd /srv/apps/shop && docker compose stop blog`. Then run `opscrew cloudflare move --finish` again. The deploy it runs starts them again.",
    });
  });
});
