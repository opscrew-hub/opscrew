import type { RemoteExec } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import { createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
import { cryptStatusLines, cryptStatusReport } from "./crypt";

function encryptedPlan() {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    deployment: { ...base.deployment, firstDeployAt: "2026-12-01T10:00:00.000Z" },
    dataEncryption: { backing: "file", sizeGb: 20 },
  });
}

describe("cryptStatusLines and cryptStatusReport (T8116)", () => {
  it("formats unlocked state with usage percent, source label and last five unlock lines", () => {
    const lines = cryptStatusLines({
      backing: "file",
      sizeGb: 20,
      usedPercent: 31,
      unlocked: true,
      unlockedAt: "2026-12-13T05:00:00Z",
      unlockedBy: "check",
      unlockLog: [
        "2026-12-10T01:00:00Z user unlocked",
        "2026-12-11T02:00:00Z deploy unlocked",
        "2026-12-12T03:00:00Z check unlocked",
        "2026-12-12T04:00:00Z check already",
        "2026-12-13T05:00:00Z check unlocked",
      ],
    });
    expect(lines).toMatchInlineSnapshot(`
      [
        "Data: encrypted (file, 20 GB, 31% used), unlocked at 2026-12-13T05:00:00Z by the scheduled check",
        "Recent unlocks:",
        "  2026-12-10T01:00:00Z user unlocked",
        "  2026-12-11T02:00:00Z deploy unlocked",
        "  2026-12-12T03:00:00Z check unlocked",
        "  2026-12-12T04:00:00Z check already",
        "  2026-12-13T05:00:00Z check unlocked",
      ]
    `);
  });

  it("formats locked state since server boot time", () => {
    const lines = cryptStatusLines({
      backing: "file",
      sizeGb: 20,
      unlocked: false,
      bootAt: "2026-12-13T04:30:00Z",
      unlockLog: ["2026-12-13T04:35:00Z check wrong-key"],
    });
    expect(lines).toEqual([
      "Data: encrypted (file, 20 GB), locked since the server started at 2026-12-13T04:30:00Z",
      "Recent unlocks:",
      "  2026-12-13T04:35:00Z check wrong-key",
    ]);
  });

  it("returns empty lines for an environment without dataEncryption (zero SSH calls)", async () => {
    const deps = await createTestPhaseDeps({});
    const plain = testPlan({ deployed: true });
    let called = 0;
    const report = await cryptStatusReport(deps, plain, {
      services: {
        remote: () => ({
          host: SERVER_IPV4,
          async run() {
            called += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }),
      },
    });
    expect(report).toEqual({ lines: [] });
    expect(called).toBe(0);
  });

  it("reads unlocked and locked states over SSH via cryptInspectScript and /proc/stat btime", async () => {
    const deps = await createTestPhaseDeps({});
    const plan = encryptedPlan();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const unlockedRemote: RemoteExec = {
      host: SERVER_IPV4,
      async run(command) {
        if (command.includes("backingPresent=")) {
          return {
            exitCode: 0,
            stdout: [
              "backing=file",
              "backingPresent=yes",
              "unlocked=2026-12-13T05:00:00Z check",
              "mounted=yes",
              "marker=opscrew-crypt 1 shop",
              "unit=active",
              `size=${20 * 1024 ** 3}`,
              `used=${Math.round(0.31 * 20 * 1024 ** 3)}`,
              `disk=${20 * 1024 ** 3}`,
              `filesystem=${20 * 1024 ** 3}`,
              "log=2026-12-13T05:00:00Z check unlocked",
            ].join("\n"),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const open = await cryptStatusReport(deps, plan, {
      services: { remote: () => unlockedRemote },
    });
    expect(open.lines[0]).toBe(
      "Data: encrypted (file, 20 GB, 31% used), unlocked at 2026-12-13T05:00:00Z by the scheduled check",
    );
    expect(open.lines).toContain("  2026-12-13T05:00:00Z check unlocked");

    const bootEpoch = Math.floor(Date.parse("2026-12-13T04:30:00Z") / 1000);
    const lockedRemote: RemoteExec = {
      host: SERVER_IPV4,
      async run(command) {
        if (command.includes("backingPresent=")) {
          return {
            exitCode: 0,
            stdout: [
              "backing=file",
              "backingPresent=yes",
              "unlocked=",
              "mounted=no",
              "marker=",
              "unit=inactive",
              `size=${20 * 1024 ** 3}`,
              "used=",
            ].join("\n"),
            stderr: "",
          };
        }
        if (command.includes("/proc/stat")) {
          return { exitCode: 0, stdout: `${bootEpoch}\n`, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const locked = await cryptStatusReport(deps, plan, {
      services: { remote: () => lockedRemote },
    });
    expect(locked.lines[0]).toBe(
      "Data: encrypted (file, 20 GB), locked since the server started at 2026-12-13T04:30:00Z",
    );
  });
});
