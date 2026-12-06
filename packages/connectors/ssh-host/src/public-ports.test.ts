import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyHostPlan } from "./apply";
import { UFW_PUBLIC_PORT_COMMENT } from "./constants";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost, planUndo } from "./plan";
import type { DesiredHost } from "./types";

const DEPLOY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockDeployKeyForPublicPortsTests0000000000 deploy@opscrew";

function desired(overrides: Partial<DesiredHost> = {}): DesiredHost {
  return {
    app: "mc",
    projectId: "proj-mc",
    repositoryUrl: "https://github.com/acme/mc",
    hostnames: ["mc.example.com"],
    services: [],
    memoryMb: 2048,
    admin: { user: "root", isRoot: true },
    deploy: { user: "deploy", publicKey: DEPLOY_KEY },
    sshPort: 22,
    hostKeyType: "ssh-ed25519",
    access: "public",
    ...overrides,
  };
}

describe("own-server ufw publicPorts (feature 067)", () => {
  it("opens declared publicPorts with opscrew-public-port comment and omits params when empty", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);

    const plainPlan = planHost(facts, desired(), "opscrew provision");
    const plainUfw = plainPlan.steps.find((s) => s.id === "ufw");
    expect(plainUfw?.params.publicPortAdd).toBeUndefined();
    expect(plainUfw?.params.publicPortRemove).toBeUndefined();

    const plan = planHost(
      facts,
      desired({ publicPorts: ["25565/tcp", "19132/udp"] }),
      "opscrew provision",
    );
    expect(plan.findings).toEqual([]);
    const ufw = plan.steps.find((s) => s.id === "ufw");
    expect(ufw?.state).toBe("change");
    expect(ufw?.params.publicPortAdd).toBe("25565/tcp 19132/udp");
    expect(ufw?.title).toContain("25565/tcp, 19132/udp");

    await applyHostPlan(fake, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });

    expect(fake.ufwRules).toContainEqual({
      rule: "allow 25565/tcp",
      comment: UFW_PUBLIC_PORT_COMMENT,
    });
    expect(fake.ufwRules).toContainEqual({
      rule: "allow 19132/udp",
      comment: UFW_PUBLIC_PORT_COMMENT,
    });

    // Re-planning with the same publicPorts is in-place.
    const afterFacts = await inspectHost(fake);
    const secondPlan = planHost(
      afterFacts,
      desired({ publicPorts: ["25565/tcp", "19132/udp"] }),
      "opscrew provision",
    );
    expect(secondPlan.steps.find((s) => s.id === "ufw")?.state).toBe("in-place");

    // Removing 19132/udp schedules removal of the stale opscrew-public-port rule only.
    const narrowedPlan = planHost(
      afterFacts,
      desired({ publicPorts: ["25565/tcp"] }),
      "opscrew provision",
    );
    const narrowedUfw = narrowedPlan.steps.find((s) => s.id === "ufw");
    expect(narrowedUfw?.state).toBe("change");
    expect(narrowedUfw?.params.publicPortRemove).toBe("19132/udp");

    await applyHostPlan(fake, narrowedPlan, {
      approvedHash: hostPlanHash(narrowedPlan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });
    expect(fake.ufwRules).toContainEqual({
      rule: "allow 25565/tcp",
      comment: UFW_PUBLIC_PORT_COMMENT,
    });
    expect(fake.ufwRules.some((r) => r.rule === "allow 19132/udp")).toBe(false);
  });

  it("removes opscrew-public-port rules during planUndo without touching user rules", async () => {
    const fake = new FakeHost();
    fake.ufwActive = true;
    fake.ufwRules.push({ rule: "allow 9999/tcp", comment: "user-custom" });
    const facts = await inspectHost(fake);
    const plan = planHost(facts, desired({ publicPorts: ["25565/tcp"] }), "opscrew provision");
    await applyHostPlan(fake, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });
    // Simulate app torn down so undo can run.
    fake.files.delete("/etc/opscrew/apps/mc.json");
    if (fake.files.has("/etc/opscrew/host.json")) {
      const hostRec = JSON.parse(fake.files.get("/etc/opscrew/host.json") ?? "{}") as {
        apps?: string[];
      };
      hostRec.apps = [];
      fake.files.set("/etc/opscrew/host.json", JSON.stringify(hostRec));
    }
    const undoFacts = await inspectHost(fake);
    const undo = planUndo(
      undoFacts,
      { repositoryUrl: "https://github.com/acme/mc" },
      "opscrew destroy --undo-host",
    );
    const ufwUndo = undo.steps.find((s) => s.id === "ufw");
    expect(String(ufwUndo?.params.removeRules ?? "")).toContain("25565/tcp");
    expect(String(ufwUndo?.params.removeRules ?? "")).not.toContain("9999/tcp");
  });

  it("rejects malformed or duplicate publicPorts entries in DesiredHost", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    for (const bad of [["0/tcp"], ["70000/udp"], ["25565/sctp"], ["25565/tcp", "25565/tcp"]]) {
      expect(() => planHost(facts, desired({ publicPorts: bad }), "opscrew provision")).toThrow();
    }
  });
});
