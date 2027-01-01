import { randomBytes } from "node:crypto";
import { cryptKeyId, UNLOCKED_BUT_HELD } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import { CLOSED_READ_PRESENT } from "../shared/closed";
import { STOPPED_READ_ABSENT, STOPPED_READ_PRESENT } from "../status/stopped";
import { createTestPhaseDeps, ScriptedApprovalHandler, SERVER_IPV4, testPlan } from "../testing";
import { isCryptUnlockRequest, unlockCommand, unlockData } from "./unlock";

const BOOT_A = "0f6d2c1e-8a4b-4c3d-9e2f-1a2b3c4d5e6f";
const BOOT_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function fakeDataKey(): { key: string; keyId: string; created: false } {
  const key = randomBytes(32).toString("base64");
  return { key, keyId: cryptKeyId(key), created: false };
}

function encryptedPlan() {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    dataEncryption: { backing: "file", sizeGb: 20 },
  });
}

function inspectLines(
  overrides: Partial<{ unlockedMarker: string | null; mounted: boolean }> = {},
) {
  return [
    "backing=file",
    "backingPresent=yes",
    `unlocked=${overrides.unlockedMarker ?? ""}`,
    `mounted=${overrides.mounted ? "yes" : "no"}`,
    `marker=${overrides.mounted ? "opscrew-crypt 1 shop" : ""}`,
    `unit=${overrides.mounted ? "active" : "inactive"}`,
    `size=${20 * 1024 ** 3}`,
    `used=${6 * 1024 ** 3}`,
    `disk=${20 * 1024 ** 3}`,
    `filesystem=${20 * 1024 ** 3}`,
  ].join("\n");
}

async function setupUnlock(options: {
  unlocked?: boolean;
  stopped?: boolean;
  /** Whose marker says so: a promotion's stands while the app runs. */
  stoppedBy?: string;
  bootId?: string;
  unlockExitCode?: number;
  unlockStderr?: string;
  lastLogLine?: string;
  approve?: boolean;
  hasKey?: boolean;
  /** The plan has encryption turned off, and the server still has the volume. */
  off?: boolean;
  /** `opscrew maintenance on` closed the app. */
  closed?: boolean;
  /** The server has no volume. */
  noVolume?: boolean;
  /** What holds the app: the script then starts nothing. */
  held?: string;
}) {
  const dataKey = fakeDataKey();
  const handler = new ScriptedApprovalHandler(() => options.approve !== false);
  const requests = handler.requests;
  const deps = await createTestPhaseDeps({
    approvalHandler: handler,
  });
  const plan = options.off === true ? testPlan({ deployed: true }) : encryptedPlan();
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

  const calls: { command: string; input?: string }[] = [];
  const remote: RemoteExec = {
    host: SERVER_IPV4,
    async run(command, runOpts) {
      calls.push({ command, ...(runOpts?.input !== undefined ? { input: runOpts.input } : {}) });
      if (command.includes("backingPresent=")) {
        return {
          exitCode: 0,
          stdout:
            options.noVolume === true
              ? "backing=\nbackingPresent=no\nmounted=no\n"
              : `${inspectLines({
                  unlockedMarker: options.unlocked ? "2026-12-13T05:00:00Z user" : null,
                  mounted: options.unlocked === true,
                })}\n`,
          stderr: "",
        };
      }
      if (command.includes("cat /proc/sys/kernel/random/boot_id")) {
        return { exitCode: 0, stdout: `${options.bootId ?? BOOT_A}\n`, stderr: "" };
      }
      if (command.includes(".stopped")) {
        return {
          exitCode: 0,
          stdout: options.stopped
            ? `${STOPPED_READ_PRESENT}\n${JSON.stringify({ stoppedAt: "2026-12-13T04:00:00Z", runId: options.stoppedBy ?? "local-0123456789ab" })}\n`
            : `${STOPPED_READ_ABSENT}\n${options.closed === true ? `\n${CLOSED_READ_PRESENT}\n${JSON.stringify({ closedAt: "2026-12-13T04:00:00Z", runId: "1-1" })}\n` : ""}`,
          stderr: "",
        };
      }
      if (command === unlockCommand(plan.app.name, "user")) {
        return {
          exitCode: options.unlockExitCode ?? 0,
          stdout: options.held === undefined ? "" : `Unlocked. Who${UNLOCKED_BUT_HELD}\n`,
          stderr: options.unlockStderr ?? "",
        };
      }
      if (command.includes(".snapshots/.held")) {
        const held = command.startsWith("head -n 1 ") ? options.held?.split("\n")[0] : options.held;
        return { exitCode: 0, stdout: `${held}\n`, stderr: "" };
      }
      if (command.includes("tail -n 1")) {
        return {
          exitCode: 0,
          stdout: `${options.lastLogLine ?? "2026-12-13T06:00:00Z user unlocked"}\n`,
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  return {
    deps,
    plan,
    dataKey,
    requests,
    calls,
    services: {
      remote: () => remote,
      readDataKey: async () => (options.hasKey === false ? undefined : dataKey),
    },
  };
}

describe("unlockData (T8115, SC-8105)", () => {
  it("opens the volume of an app whose encryption is being turned off (#536)", async () => {
    const s = await setupUnlock({ off: true });
    expect(await unlockData(s.deps, { services: s.services })).toMatchObject({
      outcome: "unlocked",
    });
    const none = await setupUnlock({ off: true, noVolume: true });
    await expect(unlockData(none.deps, { services: none.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("not enabled"),
    });
    expect(none.requests).toEqual([]);
  });

  it("says already unlocked and asks nothing when data is already open", async () => {
    const s = await setupUnlock({ unlocked: true });
    const result = await unlockData(s.deps, { services: s.services });
    expect(result).toMatchObject({ outcome: "already", alreadyUnlocked: true });
    expect(s.requests).toHaveLength(0);
    expect(s.calls.some((c) => c.command.includes("opscrew-unlock"))).toBe(false);
  });

  it("unlocks with boot-ID-bound approval, sends key ONLY on stdin, and never leaks key in plans or audit", async () => {
    const s = await setupUnlock({});
    const result = await unlockData(s.deps, { services: s.services });
    expect(result).toMatchObject({
      outcome: "unlocked",
      alreadyUnlocked: false,
      keyId: s.dataKey.keyId,
      bootId: BOOT_A,
      stopped: false,
    });
    expect(s.requests).toHaveLength(1);
    const req = s.requests[0] as ApprovalRequest;
    expect(isCryptUnlockRequest(req)).toBe(true);
    expect(req.details).toContain(s.dataKey.keyId);
    expect(req.details).toContain(BOOT_A);
    expect(req.details).not.toContain(s.dataKey.key);
    expect(req.details).toContain(
      "unless a restore, a rotation, a move or a promotion holds the app.",
    );

    const unlockCall = s.calls.find((c) => c.command === unlockCommand("shop", "user"));
    expect(unlockCall?.input).toBe(`${s.dataKey.key}\n`);
    expect(unlockCall?.command).not.toContain(s.dataKey.key);

    const auditEntry = s.deps.audit.entries.find(
      (e) => e.action === "unlock encrypted data (user)",
    );
    expect(auditEntry?.detail).toContain(`keyId=${s.dataKey.keyId}`);
    expect(auditEntry?.detail).toContain("outcome=unlocked");
    expect(JSON.stringify(s.deps.audit.entries)).not.toContain(s.dataKey.key);
  });

  it("produces a different hash on a different boot ID (replay protection)", async () => {
    const a = await setupUnlock({ bootId: BOOT_A });
    const b = await setupUnlock({ bootId: BOOT_B });
    await unlockData(a.deps, { services: a.services });
    await unlockData(b.deps, { services: b.services });
    expect(a.requests[0]?.planHash).not.toBe(b.requests[0]?.planHash);
  });

  it("handles wrong key (exit 2) with plain rotation hint and redacted audit", async () => {
    const s = await setupUnlock({ unlockExitCode: 2 });
    await expect(unlockData(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "The key in your secrets doesn't open this data; if you rotated it",
      ),
    });
    const entry = s.deps.audit.entries.find((e) => e.action === "unlock encrypted data (user)");
    expect(entry?.detail).toContain("outcome=wrong-key");
    expect(JSON.stringify(s.deps.audit.entries)).not.toContain(s.dataKey.key);
  });

  it("handles wrong volume (exit 3) cleanly", async () => {
    const s = await setupUnlock({ unlockExitCode: 3 });
    await expect(unlockData(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("wrong volume"),
    });
    const entry = s.deps.audit.entries.find((e) => e.action === "unlock encrypted data (user)");
    expect(entry?.detail).toContain("outcome=wrong-volume");
  });

  it("handles concurrent unlock (two at once: second wins exit 0 with log 'already')", async () => {
    const s = await setupUnlock({
      unlockExitCode: 0,
      lastLogLine: "2026-12-13T06:00:01Z user already",
    });
    const result = await unlockData(s.deps, { services: s.services });
    expect(result.outcome).toBe("already");
    expect(result.alreadyUnlocked).toBe(false);
    const entry = s.deps.audit.entries.find((e) => e.action === "unlock encrypted data (user)");
    expect(entry?.detail).toContain("outcome=already");
  });

  it("says what holds the app, how that ends, and that nothing was started", async () => {
    const s = await setupUnlock({ held: `rotation ${"ab".repeat(32)}` });
    const result = await unlockData(s.deps, { services: s.services });
    expect(result).toMatchObject({ outcome: "unlocked", held: true });
    const text = s.deps.reporter.text();
    expect(text).toContain(
      "is unlocked. A credential rotation holds the app, so nothing was started.",
    );
    expect(text).toContain("`opscrew rotate <name> --undo`");
    expect(text).toContain("docker compose start <its service>");
    expect(text).not.toContain("and started the app");
  });

  it("names the services an unfinished restore left", async () => {
    const s = await setupUnlock({ held: "restore\ndata:db=20261107T120000Z" });
    await unlockData(s.deps, { services: s.services });
    expect(s.deps.reporter.text()).toContain("on server data, `opscrew restore 20261107T120000Z");
  });

  it("respects .stopped marker and states the app stays stopped", async () => {
    const s = await setupUnlock({ stopped: true });
    const result = await unlockData(s.deps, { services: s.services });
    expect(result.stopped).toBe(true);
    expect(s.requests[0]?.details).toContain("stays stopped");
  });

  it("starts the databases of a closed app and says that it stays closed (107)", async () => {
    const s = await setupUnlock({ closed: true });
    const result = await unlockData(s.deps, { services: s.services });
    expect(result).toMatchObject({ outcome: "unlocked", stopped: false });
    expect(s.requests[0]?.details).toContain("starts the app's databases, caches and queues");
    expect(s.deps.reporter.text()).toContain("the app stays closed for maintenance");
    expect(s.deps.reporter.text()).not.toContain("and started the app");
  });

  it("doesn't start an app that a Cloudflare move keeps stopped", async () => {
    const s = await setupUnlock({ stopped: true, stoppedBy: "move-cloudflare" });
    const result = await unlockData(s.deps, { services: s.services });
    expect(result).toMatchObject({ outcome: "unlocked", stopped: true });
    expect(s.deps.reporter.text()).not.toContain("and started the app");
  });

  it("doesn't call an app stopped that a promotion holds", async () => {
    const s = await setupUnlock({
      stopped: true,
      stoppedBy: "promotion-db",
      held: "promotion db:2026-12-24T05:00:00.000Z",
    });
    const result = await unlockData(s.deps, { services: s.services });
    expect(result).toMatchObject({ stopped: false, held: true });
    expect(s.requests[0]?.details).toContain("or a promotion holds the app.");
    expect(`${s.requests[0]?.details}${s.deps.reporter.text()}`).not.toContain("stays stopped");
    expect(s.deps.reporter.text()).toContain("so nothing was started.");
  });

  it("refuses when local key is missing without asking approval", async () => {
    const s = await setupUnlock({ hasKey: false });
    await expect(unlockData(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("opscrew secrets restore"),
    });
    expect(s.requests).toHaveLength(0);
  });
});
