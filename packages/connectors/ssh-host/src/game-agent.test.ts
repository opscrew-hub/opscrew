import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyApproved, desiredFor } from "./__fixtures__/helpers";
import {
  GAME_AGENT_HOST_DIR,
  gameAgentHostBoundsPath,
  gameAgentStepScripts,
  planGameAgent,
  readGameAgentBoundsSha256,
} from "./game-agent";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost } from "./plan";
import { runAsOf, stepScripts } from "./steps";
import { HostPlanSchema } from "./types";

describe("game-agent root-owned host step (ADR 0043 D1, N1)", () => {
  const BOUNDS_A = `${JSON.stringify({ schemaVersion: 1, app: "mc", allowedActions: ["status", "restart"] }, null, 2)}\n`;
  const HASH_A = sha256Hex(BOUNDS_A);

  const BOUNDS_B = `${JSON.stringify({ schemaVersion: 1, app: "mc", allowedActions: ["status", "restart", "config-edit"] }, null, 2)}\n`;
  const HASH_B = sha256Hex(BOUNDS_B);

  it("changes hostPlanHash whenever any bound changes and runs strictly as root", () => {
    const planA = planGameAgent({
      app: "mc",
      enabled: true,
      boundsJson: BOUNDS_A,
      boundsSha256: HASH_A,
      allowedActions: ["status", "restart"],
    });
    const planB = planGameAgent({
      app: "mc",
      enabled: true,
      boundsJson: BOUNDS_B,
      boundsSha256: HASH_B,
      allowedActions: ["status", "restart", "config-edit"],
      currentBoundsSha256: HASH_A,
    });

    expect(planA.steps).toHaveLength(1);
    const stepA0 = planA.steps[0];
    if (!stepA0) throw new Error("expected step");
    expect(stepA0.id).toBe("game-agent");
    expect(stepA0.state).toBe("change");
    expect(planB.steps[0]?.state).toBe("change");
    expect(hostPlanHash(planA)).not.toBe(hostPlanHash(planB));
    expect(runAsOf(stepA0)).toBe("root");

    const scripts = stepScripts(planA, stepA0);
    expect(scripts.apply).toContain(GAME_AGENT_HOST_DIR);
    expect(scripts.apply).toContain(gameAgentHostBoundsPath("mc"));
    expect(scripts.apply).toContain("chown root:root");
    expect(scripts.apply).toContain("chmod 0644");
    expect(scripts.apply).toContain('rmdir "$TARGET"');
    expect(scripts.apply).toContain(HASH_A);
    expect(scripts.verify).toContain("0:0:644");
    expect(scripts.verify).toContain(HASH_A);
  });

  it("marks step in-place when installed SHA-256 already matches", () => {
    const same = planGameAgent({
      app: "mc",
      enabled: true,
      boundsJson: BOUNDS_A,
      boundsSha256: HASH_A,
      allowedActions: ["status", "restart"],
      currentBoundsSha256: HASH_A,
    });
    expect(same.steps[0]?.state).toBe("in-place");
  });

  it("plans removal when disabled and refuses mismatched boundsSha256", () => {
    const remove = planGameAgent({ app: "mc", enabled: false, currentPresent: true });
    expect(remove.purpose).toBe("setup");
    const removeStep = remove.steps[0];
    if (!removeStep) throw new Error("expected remove step");
    expect(removeStep.state).toBe("change");
    expect(removeStep.params).toEqual({ app: "mc", remove: true });
    const scripts = gameAgentStepScripts(removeStep);
    expect(scripts.apply).toContain("rm -rf");
    expect(scripts.verify).toContain("[ ! -e");

    const alreadyGone = planGameAgent({ app: "mc", enabled: false, currentPresent: false });
    expect(alreadyGone.steps[0]?.state).toBe("in-place");

    expect(() =>
      planGameAgent({
        app: "mc",
        enabled: true,
        boundsJson: BOUNDS_A,
        boundsSha256: HASH_B,
        allowedActions: ["status"],
      }),
    ).toThrow(/boundsSha256/);
  });

  it("reads installed bounds SHA-256 via readGameAgentBoundsSha256", async () => {
    const found = await readGameAgentBoundsSha256(
      {
        host: "198.51.100.1",
        run: async () => ({ exitCode: 0, stdout: `${HASH_A}\n`, stderr: "" }),
      },
      "mc",
      "root",
    );
    expect(found).toBe(HASH_A);

    const missing = await readGameAgentBoundsSha256(
      {
        host: "198.51.100.1",
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
      "mc",
      "root",
    );
    expect(missing).toBeUndefined();
  });

  it("integrates with planHost: omits when unused, changes hash on bound change, keeps when in-place", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);

    const plain = planHost(facts, desiredFor(fake), "opscrew provision");
    expect(plain.steps.find((s) => s.id === "game-agent")).toBeUndefined();

    const withA = planHost(
      facts,
      desiredFor(fake, {
        gameAgent: {
          boundsJson: BOUNDS_A,
          boundsSha256: HASH_A,
          allowedActions: ["status", "restart"],
        },
      }),
      "opscrew provision",
    );
    expect(() => HostPlanSchema.parse(withA)).not.toThrow();
    const stepA = withA.steps.find((s) => s.id === "game-agent");
    if (!stepA) throw new Error("expected game-agent step");
    expect(stepA.state).toBe("change");
    expect(runAsOf(stepA)).toBe("root");

    const withB = planHost(
      facts,
      desiredFor(fake, {
        gameAgent: {
          boundsJson: BOUNDS_B,
          boundsSha256: HASH_B,
          allowedActions: ["status", "restart", "config-edit"],
        },
      }),
      "opscrew provision",
    );
    expect(hostPlanHash(withA)).not.toBe(hostPlanHash(withB));

    const factsWithA = { ...facts, gameAgentBounds: { [withA.app]: HASH_A } };
    const inPlace = planHost(
      factsWithA,
      desiredFor(fake, {
        gameAgent: {
          boundsJson: BOUNDS_A,
          boundsSha256: HASH_A,
          allowedActions: ["status", "restart"],
        },
      }),
      "opscrew provision",
    );
    expect(inPlace.steps.find((s) => s.id === "game-agent")?.state).toBe("in-place");

    const removed = planHost(factsWithA, desiredFor(fake), "opscrew provision");
    expect(removed.steps.find((s) => s.id === "game-agent")?.state).toBe("change");
    expect(removed.steps.find((s) => s.id === "game-agent")?.params).toEqual({
      app: withA.app,
      remove: true,
    });
  });

  it("inspectHost reads installed root-owned bounds so planHost settles to in-place and plans removal when disabled (M1)", async () => {
    const fake = new FakeHost();
    const initialFacts = await inspectHost(fake);
    expect(initialFacts.gameAgentBounds).toBeUndefined();

    // Install via standalone host plan on FakeHost, then re-inspect without hand-injecting facts.
    const desired = desiredFor(fake, {
      gameAgent: {
        boundsJson: BOUNDS_A,
        boundsSha256: HASH_A,
        allowedActions: ["status", "restart"],
      },
    });
    const installPlan = planGameAgent({
      app: desired.app,
      enabled: true,
      boundsJson: BOUNDS_A,
      boundsSha256: HASH_A,
      allowedActions: ["status", "restart"],
    });
    await applyApproved(fake, installPlan);

    const afterInstall = await inspectHost(fake);
    expect(afterInstall.gameAgentBounds).toEqual({ [desired.app]: HASH_A });

    const settled = planHost(afterInstall, desired, "opscrew provision");
    expect(settled.steps.find((s) => s.id === "game-agent")?.state).toBe("in-place");

    // Removing gameAgent from DesiredHost now plans a removal step from inspected facts alone.
    const removal = planHost(afterInstall, desiredFor(fake), "opscrew provision");
    const removeStep = removal.steps.find((s) => s.id === "game-agent");
    expect(removeStep?.state).toBe("change");
    expect(removeStep?.params).toEqual({ app: desired.app, remove: true });

    // Applying removal clears the host file so re-inspection reports no game-agent step at all.
    await applyApproved(
      fake,
      planGameAgent({ app: desired.app, enabled: false, currentPresent: true }),
    );
    const afterRemove = await inspectHost(fake);
    expect(afterRemove.gameAgentBounds).toBeUndefined();
    expect(
      planHost(afterRemove, desiredFor(fake), "opscrew provision").steps.find(
        (s) => s.id === "game-agent",
      ),
    ).toBeUndefined();
  });
});
