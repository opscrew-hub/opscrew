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

  it("never says encrypted alone while unencrypted data is on the server's disk (#536)", async () => {
    const deps = await createTestPhaseDeps({});
    const plan = encryptedPlan();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const statusWith = async (inventory: string) => {
      const remote: RemoteExec = {
        host: SERVER_IPV4,
        async run(command, options) {
          const text = `${command}\n${options?.input ?? ""}`;
          const stdout = text.includes("crypt-move-inventory-in")
            ? inventory
            : text.includes("data-crypt.inspect")
              ? "backing=file\nbackingPresent=yes\nunlocked=2026-12-13T05:00:00Z user\nmounted=yes\n"
              : text.includes("opscrew-host: privilege")
                ? "docker\n"
                : "";
          return { exitCode: 0, stdout, stderr: "" };
        },
      };
      return cryptStatusReport(deps, plan, { services: { remote: () => remote } });
    };
    const folder = "/srv/data/shop/db";
    const item = `data\tdb\t${folder}\t/srv/crypt/shop/data/db\t50000000`;
    const left = await statusWith(`${item}\nholds\t${folder}\n`);
    expect(left.lines[0]).toContain("Data: encrypted (file, 20 GB)");
    expect(left.lines[0]).toContain("unencrypted data is still on the server's disk");
    expect(left.lines[0]).toContain(`${folder} (about 47.7 MB)`);
    expect(left.lines[0]).toContain("`opscrew provision`");
    expect(left.crypt?.unencrypted).toEqual([{ path: folder, bytes: 50_000_000 }]);

    // What an interrupted move left behind is named as that, in either direction.
    const old = await statusWith(`${item}\nstale\t${folder}\told\nmarker\tin\tswitched\n`);
    expect(old.lines[0]).toContain("interrupted");
    expect(old.lines[0]).toContain(`${folder} (about 47.7 MB, an older copy)`);
    expect(old.lines[0]).toContain("`opscrew provision`");
    const half = await statusWith(`${item}\nstale\t${folder}\tpartial\nmarker\tout\tcopying\n`);
    expect(half.lines[0]).toContain(`${folder} (about 47.7 MB, an incomplete copy)`);
    const marked = await statusWith("marker\tin\tswitched\n");
    expect(marked.lines[0]).toContain("interrupted");
    expect(marked.lines[0]).toContain("`opscrew provision`");

    // An empty folder is no data.
    const none = await statusWith(`${item}\n`);
    expect(none.lines[0]).toBe(
      "Data: encrypted (file, 20 GB), unlocked at 2026-12-13T05:00:00Z by opscrew unlock",
    );
    expect(none.crypt).not.toHaveProperty("unencrypted");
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
