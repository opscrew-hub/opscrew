import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { moveWorld } from "./__fixtures__/world";
import { requireCopiesStopped, runningCopies, stoppedCopiesNote } from "./copies";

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

describe("the by-hand stop with automatic scaling", () => {
  /** A copy on `data`, which `scaling.autoscale` starts by itself. */
  const scaled = (plan: DeployPlan) =>
    ({
      ...plan,
      app: { ...plan.app, servers: ["data"] },
      scaling: { autoscale: {} },
    }) as unknown as DeployPlan;

  it("stops the controller's timer first, and says how to start it again", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.data.running.add("app");
    await expect(
      requireCopiesStopped(w.deps, scaled(w.plan), w.services, words),
    ).rejects.toMatchObject({
      hint: "First stop the controller that starts copies by itself, as an administrator on the app's server: `sudo systemctl stop opscrew-autoscale@shop.timer`. Then, as deploy, stop the copies for the move: on server data, run `cd /srv/apps/shop && docker compose stop app`. Then run `opscrew cloudflare move --finish` again. The deploy it runs starts the copies again; once the move is finished, start the controller again: `sudo systemctl start opscrew-autoscale@shop.timer`.",
    });
    expect(stoppedCopiesNote(scaled(w.plan))).toContain(
      "Start the controller again too, as an administrator on the app's server: `sudo systemctl start opscrew-autoscale@shop.timer`.",
    );
    expect(stoppedCopiesNote(w.plan)).toBeUndefined();
  });
});
