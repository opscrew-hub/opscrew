import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { logPart, logParts } from "../logs/parts";
import { testPlan } from "../testing";
import { companionProcessChecks } from "../verify/process";
import {
  componentStatus,
  componentStatusLines,
  plannedComponents,
  serviceContainers,
} from "./components";

const DIGEST = `sha256:${"a".repeat(64)}`;

function companionPlan() {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    companions: [
      {
        name: "rspamd",
        image: { repository: "mailcow/rspamd", tag: "1.99", digest: DIGEST },
        memoryMb: 256,
        healthCheck: { command: ["CMD", "rspamadm", "control", "stat"] },
      },
      {
        name: "postfix",
        image: { repository: "mailcow/postfix", tag: "1.76", digest: DIGEST },
        memoryMb: 256,
        publicPorts: [{ port: 25, protocol: "tcp", purpose: "SMTP" }],
      },
      {
        name: "disabled-sidecar",
        image: { repository: "mailcow/watchdog", tag: "2.0", digest: DIGEST },
        memoryMb: 128,
        enabled: false,
      },
    ],
  });
}

function fakeRemote(responses: Record<string, Partial<CommandResult>>): RemoteExec {
  return {
    host: "203.0.113.10",
    async run(command) {
      for (const [needle, reply] of Object.entries(responses)) {
        if (command.includes(needle)) {
          return {
            exitCode: reply.exitCode ?? 0,
            stdout: reply.stdout ?? "",
            stderr: reply.stderr ?? "",
            timedOut: reply.timedOut ?? false,
          };
        }
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command", timedOut: false };
    },
  };
}

describe("companion status, logs, and verify checks (Feature 070 Wave 3)", () => {
  it("lists enabled companions in plannedComponents, componentStatus (with Docker health), componentStatusLines, and logParts", () => {
    const plan = companionPlan();
    expect(plannedComponents(plan).map((c) => c.service)).toEqual([
      "app",
      "rspamd",
      "postfix",
      "db",
    ]);

    const status = componentStatus(
      plan,
      serviceContainers(plan.app.name, [
        { name: `${plan.app.name}-app-1`, running: true },
        { name: `${plan.app.name}-rspamd-1`, running: true, health: "healthy" },
        { name: `${plan.app.name}-postfix-1`, running: true, health: "healthy" },
        { name: `${plan.app.name}-db-1`, running: true, health: "healthy" },
      ]),
    );
    expect(status.others).toEqual([]);
    const rspamd = status.components.find((c) => c.service === "rspamd");
    const postfix = status.components.find((c) => c.service === "postfix");
    expect(rspamd?.health).toBe("healthy");
    expect(postfix?.health).toBeUndefined();

    const lines = componentStatusLines(plan, status);
    expect(lines).toContain("  The companion (rspamd): running (healthy)");
    expect(lines).toContain("  The companion (postfix): running");
    expect(lines.join("\n")).not.toContain("disabled-sidecar");

    // opscrew logs discovers every enabled companion.
    expect(logParts(plan).map((part) => part.service)).toContain("rspamd");
    expect(logParts(plan).map((part) => part.service)).toContain("postfix");
    expect(logPart(plan, "rspamd").service).toBe("rspamd");
  });

  it("checks every enabled companion in companionProcessChecks (pass, warn, fail, and skip)", async () => {
    const plan = companionPlan();

    // No SSH shell -> single skip result naming both companions.
    const skipped = await companionProcessChecks(undefined, plan);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.status).toBe("skip");
    expect(skipped[0]?.message).toContain("rspamd, postfix");

    // Healthy rspamd (with healthCheck) + running postfix (no healthCheck) -> both pass.
    const okShell = fakeRemote({
      "service=rspamd": { stdout: "running false 0 healthy\n" },
      "service=postfix": { stdout: "running false 0 \n" },
    });
    const ok = await companionProcessChecks(okShell, plan);
    expect(ok.map((c) => ({ id: c.id, status: c.status }))).toEqual([
      { id: "companion-rspamd-running", status: "pass" },
      { id: "companion-postfix-running", status: "pass" },
    ]);

    // Restarted healthy rspamd -> warn; unhealthy or missing -> fail.
    const mixedShell = fakeRemote({
      "service=rspamd": { stdout: "running false 2 healthy\n" },
      "service=postfix": { exitCode: 1, stderr: "no postfix container\n" },
    });
    const mixed = await companionProcessChecks(mixedShell, plan);
    expect(mixed[0]?.status).toBe("warn");
    expect(mixed[0]?.message).toContain("2 times");
    expect(mixed[1]?.status).toBe("fail");
    expect(mixed[1]?.message).toContain("No container was found for companion postfix");

    // Unhealthy rspamd (declares healthCheck) + restarting postfix -> both fail.
    const badShell = fakeRemote({
      "service=rspamd": { stdout: "running false 0 unhealthy\n" },
      "service=postfix": { stdout: "restarting true 3 \n" },
    });
    const bad = await companionProcessChecks(badShell, plan);
    expect(bad[0]?.status).toBe("fail");
    expect(bad[0]?.message).toContain("reports unhealthy");
    expect(bad[1]?.status).toBe("fail");
    expect(bad[1]?.message).toContain("is restarting (3 restarts");
  });
});
