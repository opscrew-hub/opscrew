import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownPlan, testPlan } from "../testing";
import { moveSummary, summaryText } from "./start";

/** `plan` running its game with bare-metal LinuxGSM. */
function linuxGsmGame(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "valheimserver" } },
  });
}

const OWN = {
  provider: "own",
  mode: "vps-compose",
  arch: "amd64",
  access: "public",
  edge: "caddy",
} as const;

describe("the summary of a move of a bare-metal LinuxGSM game server (#398)", () => {
  it("says before the move that the game's world is not copied, and how to keep it", () => {
    // From a cloud server: `--finish` deletes it, with the world.
    const fromCloud = linuxGsmGame(testPlan());
    const cloud = moveSummary(fromCloud, { target: OWN, cost: fromCloud.cost }, [], [], false);
    const deleted =
      "Game world: the LinuxGSM game server's files in /srv/gamesrv/shop (its world and saves) are not copied, so the game starts with a fresh world on";
    expect(cloud.warnings).toHaveLength(1);
    expect(cloud.warnings?.[0]).toContain(deleted);
    expect(cloud.warnings?.[0]).toContain("`opscrew retarget --finish` deletes");
    expect(cloud.warnings?.[0]).toContain("To keep them, back up /srv/gamesrv/shop on");
    // Shown with the summary the user approves.
    expect(summaryText(cloud, fromCloud, [], [])).toContain(cloud.warnings?.[0]);

    // From the user's own server: the files stay there.
    const fromOwn = linuxGsmGame(ownPlan());
    const cloudTarget = testPlan().target;
    const own = moveSummary(fromOwn, { target: cloudTarget, cost: fromOwn.cost }, [], [], false);
    expect(own.warnings?.[0]).toContain(deleted);
    expect(own.warnings?.[0]).toContain("; they stay on");
    expect(own.warnings?.[0]).not.toContain("--finish");
    expect(summaryText(own, fromOwn, [], [])).toContain(own.warnings?.[0]);
  });

  it("warns about nothing for an app that is no bare-metal game server", () => {
    const plan = testPlan();
    const summary = moveSummary(plan, { target: OWN, cost: plan.cost }, [], [], false);
    expect(summary.warnings).toBeUndefined();
    expect(summaryText(summary, plan, [], [])).not.toContain("Game world");
  });
});
