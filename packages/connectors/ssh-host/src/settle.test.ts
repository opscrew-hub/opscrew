import { describe, expect, it } from "vitest";
import { applyApproved, cloudServer, ed25519PublicKey, ownServer } from "./__fixtures__/helpers";
import { planCopyControl } from "./copy-control";
import { planAddon } from "./plan";
import { settleHostPlan } from "./settle";

const unlockKey = (publicKey: string, runAs: "root" | "login" = "root") =>
  planAddon("unlock-key", {
    app: "shop",
    runAs,
    repository: "acme/shop",
    enable: { publicKey },
  });

describe("settling a host plan whose planner has no facts", () => {
  it("marks the step in place once it was applied, and changes nothing on the server", async () => {
    const fake = await ownServer();
    const plan = unlockKey(ed25519PublicKey());
    expect((await settleHostPlan(fake, plan)).steps.map((step) => step.state)).toEqual(["change"]);
    await applyApproved(fake, plan);
    const keys = [...(fake.users.get("deploy")?.keys ?? [])];
    const settled = await settleHostPlan(fake, plan);
    expect(settled.steps.map((step) => step.state)).toEqual(["in-place"]);
    expect(fake.users.get("deploy")?.keys).toEqual(keys);
    // Another key is a change again.
    const other = await settleHostPlan(fake, unlockKey(ed25519PublicKey()));
    expect(other.steps.map((step) => step.state)).toEqual(["change"]);
  });

  it("checks as the deploy login where the step runs as it", async () => {
    const fake = cloudServer();
    const plan = unlockKey(ed25519PublicKey(), "login");
    await applyApproved(fake, plan);
    expect((await settleHostPlan(fake, plan)).steps[0]?.state).toBe("in-place");
  });

  it("leaves the plan as it is when the server doesn't answer or answers nonsense", async () => {
    const plan = planCopyControl({
      app: "shop",
      enabled: true,
      publicKey: ed25519PublicKey(),
      planWorkers: [],
    });
    const lost = {
      host: "server",
      run: async () => {
        throw new Error("connection lost");
      },
    };
    expect(await settleHostPlan(lost, plan)).toBe(plan);
    const odd = {
      host: "server",
      run: async () => ({ exitCode: 0, stdout: "ready\n", stderr: "" }),
    };
    expect(await settleHostPlan(odd, plan)).toBe(plan);
  });
});
