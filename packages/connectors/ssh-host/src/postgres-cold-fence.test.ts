import { describe, expect, it } from "vitest";
import {
  applyHostPlan,
  hostPlanHash,
  postgresColdFencePlan,
  postgresColdFenceScripts,
} from "./index";

const scope = {
  app: "shop",
  service: "db",
  snapshot: "snapshot17",
  rehearsal: "a".repeat(64),
  machine: "b".repeat(64),
  compose: "c".repeat(64),
  archive: "d".repeat(64),
  dataRoot: "1:2:1001:755",
  parent: "1:3:0:755",
  uid: "1001",
};
describe("the replacement PostgreSQL stock-path fence", () => {
  it.each(["docker", "none", "sudo-password"])(
    "refuses the %s login before reading or writing a host record",
    async (privilege) => {
      const plan = postgresColdFencePlan(scope);
      const commands: string[] = [];
      const remote = {
        host: "replacement",
        run: async (command: string) => {
          commands.push(command);
          return { exitCode: 0, stdout: privilege + "\n", stderr: "" };
        },
      };
      await expect(
        applyHostPlan(remote, plan, {
          approvedHash: hostPlanHash(plan),
          command: "opscrew restore",
          verifyLogin: async () => true,
        }),
      ).rejects.toThrow("administrator");
      expect(commands).toHaveLength(1);
      expect(commands[0]).not.toMatch(/--privileged|nsenter|record\.read/);
    },
  );
  it("binds the machine, runtime, archive and physical parents to an independent approval", () => {
    const plan = postgresColdFencePlan(scope);
    for (const key of [
      "machine",
      "compose",
      "archive",
      "rehearsal",
      "dataRoot",
      "parent",
    ] as const) {
      const replacement = key === "dataRoot" || key === "parent" ? "1:44:0:755" : "9".repeat(64);
      expect(hostPlanHash(postgresColdFencePlan({ ...scope, [key]: replacement }))).not.toBe(
        hostPlanHash(plan),
      );
    }
    const step = plan.steps[0];
    if (!step) throw new Error("missing cold-fence step");
    expect(() => postgresColdFenceScripts({ ...plan, app: "other" }, step)).toThrow();
    expect(() => postgresColdFenceScripts({ ...plan, steps: [step, step] }, step)).toThrow();
    expect(() => postgresColdFencePlan({ ...scope, service: "../db" })).toThrow();
    expect(() => postgresColdFencePlan({ ...scope, parent: "1:3:1001:755" })).toThrow();
    expect(() => postgresColdFencePlan({ ...scope, parent: "1:3:0:777" })).toThrow();
    expect(() => postgresColdFencePlan({ ...scope, snapshot: "../archive" })).toThrow();
  });
});
