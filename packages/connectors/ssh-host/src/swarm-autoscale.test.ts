import type { RemoteExec } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { swarmServiceReplicas } from "./swarm";
import {
  applySwarmAutoscalePlan,
  inspectSwarmAutoscaleHost,
  planSwarmAutoscaleInstall,
  planSwarmAutoscaleRemove,
  renderOwnSwarmAutoscaleDropIn,
  SWARM_AUTOSCALE_GATE_SCRIPT_PATH,
  SWARM_AUTOSCALE_HELPER_PATH,
  swarmAutoscaleDropInPath,
  swarmAutoscaleKeyLine,
  swarmAutoscalePlanHash,
  swarmAutoscaleRecipePath,
  swarmAutoscaleTimerName,
} from "./swarm-autoscale";

const CLUSTER_ID = "cluster1234567890abcdef";
const DATA_NODE_ID = "a1b2c3d4e5f6g7h8i9j0k1l2m";
const TEST_SSH_PUBKEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@opscrew";
const RECIPE_JSON = JSON.stringify({
  app: "shop",
  environment: "prod",
  stackName: "opscrew-shop",
  policy: {
    app: "shop",
    environment: "prod",
    billing: "kept",
    monthlyBudgetCap: { amount: 50, currency: "EUR" },
    web: {
      minCopies: 2,
      maxCopies: 6,
      triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
      allowScaleInRemoval: true,
    },
  },
  pricing: { billing: "kept", monthlyTotal: 0, currency: "EUR" },
});

function fakeRemote(
  handler: (cmd: string) => { exitCode: number; stdout: string; stderr?: string },
): { remote: RemoteExec; commands: string[] } {
  const commands: string[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.10",
    async run(cmd) {
      commands.push(cmd);
      const res = handler(cmd);
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr ?? "",
        timedOut: false,
      };
    },
  };
  return { remote, commands };
}

describe("Own Swarm autoscaler host-plan adapter (T11322)", () => {
  const managerFacts = {
    active: true,
    controlAvailable: true,
    clusterId: CLUSTER_ID,
    nodeId: DATA_NODE_ID,
    hasDropIn: false,
    hasTimer: false,
    hasHelper: false,
  };

  it("installs root-owned recipe, SHA-256 drop-in, systemd units, and optional forced-command helper with typed <app>-<env> and allowDestroy", async () => {
    const { plan, planHash, files } = planSwarmAutoscaleInstall(managerFacts, {
      app: "shop",
      environment: "prod",
      recipeJson: RECIPE_JSON,
      allowScaleInRemoval: true,
      forcedCommandPublicKey: TEST_SSH_PUBKEY,
    });

    expect(planHash).toBe(swarmAutoscalePlanHash(plan));
    expect(plan.confirmPhrase).toBe("shop-prod");
    expect(plan.requiresAllowDestroy).toBe(true);
    expect(files.forcedCommandKeyLine).toContain(
      `restrict,command="${SWARM_AUTOSCALE_HELPER_PATH} shop"`,
    );
    expect(swarmAutoscaleKeyLine(TEST_SSH_PUBKEY, "shop")).toBe(files.forcedCommandKeyLine);
    expect(files.dropIn).toContain("OPSCREW_GATE_SHA256=");
    expect(files.dropIn).toContain("OPSCREW_NODE_IMAGE=");
    expect(files.helperScript).toContain("docker run --rm --read-only --cap-drop ALL");
    expect(files.helperScript).toContain('"$NODE_IMAGE" node /run/opscrew/swarm-gate.mjs --once');
    expect(files.helperScript).toContain("ACTUAL_GATE=");
    expect(files.helperScript).toContain("10-recipe.conf");
    expect(files.helperScript).not.toContain("/bin/true");
    // It scales nothing while a snapshot or a restore has the services at 0 on purpose.
    const held = files.helperScript.indexOf('if [ -e "$HELD" ]; then');
    expect(held).toBeGreaterThan(files.helperScript.indexOf("flock -n 9 || exit 1"));
    expect(held).toBeLessThan(files.helperScript.indexOf("docker run --rm --read-only"));
    expect(files.gateScript.length).toBeGreaterThan(100);

    const { remote, commands } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));

    // Refuses wrong hash
    await expect(
      applySwarmAutoscalePlan(remote, plan, {
        approvedHash: "0".repeat(64),
        confirmPhrase: "shop-prod",
        allowDestroy: true,
        files,
      }),
    ).rejects.toThrow(/plan hash/i);

    // Refuses wrong confirmPhrase
    await expect(
      applySwarmAutoscalePlan(remote, plan, {
        approvedHash: planHash,
        confirmPhrase: "wrong-env",
        allowDestroy: true,
        files,
      }),
    ).rejects.toThrow(/shop-prod/);

    // Refuses missing allowDestroy when allowScaleInRemoval is true
    await expect(
      applySwarmAutoscalePlan(remote, plan, {
        approvedHash: planHash,
        confirmPhrase: "shop-prod",
        allowDestroy: false,
        files,
      }),
    ).rejects.toThrow(/allowDestroy/i);

    // Succeeds with valid hash + typed <app>-<env> + allowDestroy: true
    await applySwarmAutoscalePlan(remote, plan, {
      approvedHash: planHash,
      confirmPhrase: "shop-prod",
      allowDestroy: true,
      files,
    });
    expect(commands).toHaveLength(1);
    const script = commands[0] ?? "";
    expect(script).toContain(CLUSTER_ID);
    expect(script).toContain(DATA_NODE_ID);
    expect(script).toContain(swarmAutoscaleRecipePath("shop"));
    expect(script).toContain(swarmAutoscaleDropInPath("shop"));
    expect(script).toContain(SWARM_AUTOSCALE_GATE_SCRIPT_PATH);
    expect(script).toContain(`systemctl enable --now '${swarmAutoscaleTimerName("shop")}'`);
    expect(script).toContain("opscrew-swarm-scale:shop");
  });

  it("removes units, drop-in, recipe, and forced-command key cleanly on teardown", async () => {
    const { plan, planHash } = planSwarmAutoscaleRemove(managerFacts, {
      app: "shop",
      environment: "prod",
    });
    expect(plan.action).toBe("remove");
    expect(plan.requiresAllowDestroy).toBe(false);

    const { remote, commands } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    await applySwarmAutoscalePlan(remote, plan, {
      approvedHash: planHash,
      confirmPhrase: "shop-prod",
    });
    expect(commands).toHaveLength(1);
    const script = commands[0] ?? "";
    expect(script).toContain(`systemctl disable --now '${swarmAutoscaleTimerName("shop")}'`);
    expect(script).toContain(swarmAutoscaleDropInPath("shop"));
    expect(script).toContain(swarmAutoscaleRecipePath("shop"));
    expect(script).toContain("systemctl daemon-reload");
  });

  it("inspects Swarm manager per-app timer facts, reads live replicas under lock, and fails closed on error (L3)", async () => {
    const { remote, commands } = fakeRemote((cmd) => {
      if (cmd.includes("---SWARM---")) {
        return {
          exitCode: 0,
          stdout: [
            "---SWARM---",
            `active true ${CLUSTER_ID} ${DATA_NODE_ID}`,
            "---FILES---",
            `RECIPE_SHA=${"a".repeat(64)}`,
            `GATE_SHA=${"b".repeat(64)}`,
            "DROPIN=1",
            "TIMER=1",
            "HELPER=1",
          ].join("\n"),
        };
      }
      return {
        exitCode: 0,
        stdout: "opscrew-shop_app 4\nopscrew-shop_jobs 2\nopscrew-shop_status global\n",
      };
    });

    const facts = await inspectSwarmAutoscaleHost(remote, "shop");
    expect(commands[0]).toContain(
      "systemctl is-enabled --quiet 'opscrew-swarm-autoscale@shop.timer'",
    );
    expect(facts).toEqual({
      active: true,
      controlAvailable: true,
      clusterId: CLUSTER_ID,
      nodeId: DATA_NODE_ID,
      installedRecipeSha256: "a".repeat(64),
      installedGateSha256: "b".repeat(64),
      hasDropIn: true,
      hasTimer: true,
      hasHelper: true,
    });

    const replicas = await swarmServiceReplicas(remote, "opscrew-shop", { lockApp: "shop" });
    expect(replicas).toEqual({ app: 4, jobs: 2 });
    expect(commands[1]).toContain("flock -w");
    expect(commands[1]).toContain(".swarm.lock");

    // Fail closed on error instead of silently returning {}
    const failing = fakeRemote(() => ({
      exitCode: 1,
      stdout: "",
      stderr: "docker daemon unreachable",
    }));
    await expect(swarmServiceReplicas(failing.remote, "opscrew-shop")).rejects.toThrow(
      /Could not read live Swarm replica counts/,
    );

    // L2-R3: drop-in rejects unsafe nodeImage values (whitespace, quotes, newlines)
    expect(() =>
      renderOwnSwarmAutoscaleDropIn("shop", "a".repeat(64), "b".repeat(64), 'node:24" bad'),
    ).toThrow(/Invalid Swarm autoscaler node image/);
    expect(() =>
      renderOwnSwarmAutoscaleDropIn("shop", "a".repeat(64), "b".repeat(64), "node:24\nExecStart=x"),
    ).toThrow(/Invalid Swarm autoscaler node image/);
    for (const code of [0x00, 0x01, 0x07, 0x1b, 0x7f, 0x85]) {
      expect(() =>
        renderOwnSwarmAutoscaleDropIn(
          "shop",
          "a".repeat(64),
          "b".repeat(64),
          `node:24${String.fromCharCode(code)}`,
        ),
      ).toThrow(/Invalid Swarm autoscaler node image/);
    }
    const pinned = `registry.example.com:5000/lib/node:24-alpine@sha256:${"c".repeat(64)}`;
    expect(renderOwnSwarmAutoscaleDropIn("shop", "a".repeat(64), "b".repeat(64), pinned)).toContain(
      `OPSCREW_NODE_IMAGE=${pinned}"`,
    );
  });
});
