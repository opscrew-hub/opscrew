/**
 * Feature 081 (T8117): tests for `rotateDataKey`, `rotateSshKey("unlock-key")`, and `data-key` /
 * `unlock-key` entries in `credentialInventory`.
 */
import {
  CRYPT_HEADER_BEGIN,
  CRYPT_HEADER_END,
  CRYPT_ROTATE_BACKUP_NOTE,
  cryptKeyId,
  unlockKeyLine,
} from "@opscrew/connector-ssh-host";
import type {
  ApprovalHandler,
  ApprovalRequest,
  CommandResult,
  RemoteExec,
} from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  DATA_KEY_SECRET_NAME,
  ensureDataKey,
  ensureUnlockKey,
  readDataKey,
  readUnlockKey,
  UNLOCK_SSH_KEY_SECRET_NAME,
} from "../provision/data-encryption";
import { updateServerAddresses } from "../shared/server-record";
import { createTestPhaseDeps, testPlan } from "../testing";
import { rotateDataKey } from "./data-key";
import { credentialInventory } from "./inventory";
import { rotateSshKey } from "./keys";
import { recordRotation } from "./record";

const KEY1_BYTES = Buffer.from(
  "101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f",
  "hex",
);
const KEY2_BYTES = Buffer.from(
  "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
  "hex",
);
const KEY1_B64 = KEY1_BYTES.toString("base64");
const KEY2_B64 = KEY2_BYTES.toString("base64");
const KEY1_HEX = KEY1_BYTES.toString("hex");
const KEY2_HEX = KEY2_BYTES.toString("hex");

function encryptedPlan(): DeployPlan {
  const base = testPlan();
  return {
    ...base,
    deployment: { ...base.deployment, firstDeployAt: "2026-11-01T00:00:00.000Z" },
    dataEncryption: { backing: "file", sizeGb: 20 },
  };
}

function makeApprover() {
  const requests: ApprovalRequest[] = [];
  const handler: ApprovalHandler = {
    request: async (request: ApprovalRequest) => {
      requests.push(request);
      return {
        approved: true as const,
        approver: "user",
        decidedAt: "2026-12-13T00:00:00.000Z",
        ...(request.confirmPhrase === undefined ? {} : { confirmation: request.confirmPhrase }),
      };
    },
  };
  return { requests, handler };
}

/** Stateful fake server simulating LUKS2 slots and recording every command + order of events. */
function makeFakeLuksServer(initialKey: string) {
  const slots = new Map<number, string>([[0, initialKey]]);
  const events: string[] = [];
  const commands: string[] = [];
  const headerB64 = Buffer.from("FRESH-ROTATED-LUKS2-HEADER").toString("base64");

  const shell: RemoteExec = {
    host: "203.0.113.10",
    run: async (command, opts): Promise<CommandResult> => {
      commands.push(command);
      if (command.includes("sudo-password")) {
        return { exitCode: 0, stdout: "root\n", stderr: "" };
      }
      const stdinLines = (opts?.input ?? "")
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((l) => l.length > 0);

      if (command.includes("data-crypt.rotate.test")) {
        events.push("server:test");
        const candidate = stdinLines[0] ?? "";
        const slotList = [...slots.keys()].sort((a, b) => a - b);
        let matched: number | undefined;
        for (const [slot, key] of slots) {
          if (key === candidate) {
            matched = slot;
            break;
          }
        }
        return {
          exitCode: 0,
          stdout: `slots=${slotList.join(",")}\nopens=${matched === undefined ? "no" : "yes"}\nmatched_slot=${matched ?? ""}\n`,
          stderr: "",
        };
      }

      if (command.includes("data-crypt.rotate.add")) {
        events.push("server:add");
        const oldKey = stdinLines[0] ?? "";
        const newKey = stdinLines[1] ?? "";
        let oldSlot: number | undefined;
        for (const [slot, key] of slots) {
          if (key === oldKey) {
            oldSlot = slot;
            break;
          }
        }
        if (oldSlot === undefined) {
          return { exitCode: 2, stdout: "", stderr: "old key rejected" };
        }
        const newSlot = Math.max(-1, ...slots.keys()) + 1;
        slots.set(newSlot, newKey);
        const slotList = [...slots.keys()].sort((a, b) => a - b);
        return {
          exitCode: 0,
          stdout: `slots=${slotList.join(",")}\nold_slot=${oldSlot}\nnew_slot=${newSlot}\n`,
          stderr: "",
        };
      }

      if (command.includes("data-crypt.rotate.kill")) {
        events.push("server:kill");
        const survivingKey = stdinLines[0] ?? "";
        const matchKill = /KILL_SLOT=(?:'|'\\'')(\d+)/.exec(command);
        const killSlot = Number(matchKill?.[1] ?? "-1");
        const survivingOpens = [...slots.values()].includes(survivingKey);
        if (!survivingOpens || slots.get(killSlot) === survivingKey) {
          return { exitCode: 2, stdout: "", stderr: "refused to kill surviving slot" };
        }
        slots.delete(killSlot);
        return {
          exitCode: 0,
          stdout: `${CRYPT_HEADER_BEGIN}\n${headerB64}\n${CRYPT_HEADER_END}\nkilled_slot=${killSlot}\n`,
          stderr: "",
        };
      }

      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  return { shell, slots, events, commands };
}

function makeFakeGitHub(events: string[]) {
  const envs = new Map<string, Map<string, string>>();
  const envView = (name: string) => ({
    name,
    waitTimer: 0,
    preventSelfReview: false,
    reviewers: [],
    branchPolicy: { protectedBranches: false, customBranchPolicies: false },
    canAdminsBypass: true,
  });
  return {
    envs,
    api: {
      getEnvironment: async (_o: string, _r: string, name: string) =>
        envs.has(name) ? envView(name) : undefined,
      putEnvironment: async (_o: string, _r: string, name: string) => {
        if (!envs.has(name)) envs.set(name, new Map());
        return envView(name);
      },
      setActionsSecret: async () => {},
      setEnvironmentSecret: async (
        _o: string,
        _r: string,
        envName: string,
        secretName: string,
        value: string,
      ) => {
        events.push(`github:set:${envName}:${secretName}`);
        const map = envs.get(envName) ?? new Map<string, string>();
        map.set(secretName, value);
        envs.set(envName, map);
      },
      dispatchWorkflow: async () => ({ runId: 1, url: "https://example.invalid/runs/1" }),
      waitForWorkflowRun: async () => ({
        id: 1,
        status: "completed" as const,
        conclusion: "success" as const,
        htmlUrl: "https://example.invalid/runs/1",
        headSha: "0123456789abcdef",
      }),
      workflowRun: async () => undefined,
      taggedDigest: async () => undefined,
      imageFacts: async () => undefined,
      runArtifacts: async () => [],
      getRepoVariable: async () => undefined,
      runAttemptJobs: async () => [],
    },
  };
}

describe("rotate data-key & unlock-key (081, T8117)", () => {
  it("rotates data-key in strict order without stopping the app, writes header backup, and leaks no key", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan();
    await ensureDataKey(deps, { randomBytes: () => KEY1_BYTES });

    const server = makeFakeLuksServer(KEY1_B64);
    const gh = makeFakeGitHub(server.events);
    gh.envs.set("production", new Map([[DATA_KEY_SECRET_NAME, KEY1_B64]]));

    const rotated = await rotateDataKey(deps, plan, {
      github: { owner: "acme", repo: "shop", api: gh.api },
      shell: server.shell,
      randomBytes: () => KEY2_BYTES,
      recipients: ["age1testrecipient"],
      encryptHeader: async (pt) => `AGE-HEADER:${pt.slice(0, 12)}`,
    });

    expect(rotated.keyId).toBe(cryptKeyId(KEY2_B64));
    expect(rotated.killedSlots).toEqual([0]);
    expect(rotated.headerBackupPath).toMatch(/\.opscrew[\\/]crypt[\\/]header-.*\.img\.age$/);

    // Strict order: inspect -> add -> save GitHub -> kill.
    expect(server.events).toEqual([
      "server:test",
      "server:add",
      `github:set:production:${DATA_KEY_SECRET_NAME}`,
      "server:kill",
    ]);

    // Both local SOPS store and GitHub environment now hold KEY2, and only slot 1 remains on server.
    expect((await readDataKey(deps))?.key).toBe(KEY2_B64);
    expect(gh.envs.get("production")?.get(DATA_KEY_SECRET_NAME)).toBe(KEY2_B64);
    expect([...server.slots.entries()]).toEqual([[1, KEY2_B64]]);

    // Approval plan includes the required old-backups disclosure and never contains any key material.
    const approvalDetails = approver.requests[0]?.details ?? "";
    expect(approvalDetails).toContain(CRYPT_ROTATE_BACKUP_NOTE);

    // Zero key material in commands, approval text, reporter output, or audit log; no container stop anywhere.
    const auditText = JSON.stringify(deps.audit.entries);
    for (const text of [approvalDetails, auditText, deps.reporter.text(), ...server.commands]) {
      expect(text).not.toContain(KEY1_B64);
      expect(text).not.toContain(KEY2_B64);
      expect(text).not.toContain(KEY1_HEX);
      expect(text).not.toContain(KEY2_HEX);
    }
    for (const cmd of server.commands) {
      expect(cmd).not.toContain("docker compose");
      expect(cmd).not.toContain("umount");
    }
  });

  it("recovers from an interruption after luksAddKey when two slots exist and finishes with the key both stores hold", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan();
    await ensureDataKey(deps, { randomBytes: () => KEY1_BYTES });

    const server = makeFakeLuksServer(KEY1_B64);
    const gh = makeFakeGitHub(server.events);
    gh.envs.set("production", new Map([[DATA_KEY_SECRET_NAME, KEY1_B64]]));

    // Run 1 crashes right after luksAddKey!
    await expect(
      rotateDataKey(deps, plan, {
        github: { owner: "acme", repo: "shop", api: gh.api },
        shell: server.shell,
        randomBytes: () => KEY2_BYTES,
        afterAddHook: async () => {
          throw new Error("simulated crash after luksAddKey");
        },
      }),
    ).rejects.toThrow("simulated crash after luksAddKey");

    // Both keys open the container right now (2 active slots: 0=KEY1, 1=KEY2).
    expect(server.slots.size).toBe(2);
    expect(server.slots.get(0)).toBe(KEY1_B64);
    expect(server.slots.get(1)).toBe(KEY2_B64);

    // Run 2 detects 2 slots, promotes KEY2 to both SOPS and GitHub, and kills old slot 0!
    const finished = await rotateDataKey(deps, plan, {
      github: { owner: "acme", repo: "shop", api: gh.api },
      shell: server.shell,
      recipients: ["age1testrecipient"],
      encryptHeader: async (pt) => `AGE-HEADER:${pt.slice(0, 12)}`,
    });

    expect(finished.keyId).toBe(cryptKeyId(KEY2_B64));
    expect(finished.killedSlots).toEqual([0]);
    expect([...server.slots.entries()]).toEqual([[1, KEY2_B64]]);
    expect((await readDataKey(deps))?.key).toBe(KEY2_B64);
    expect(gh.envs.get("production")?.get(DATA_KEY_SECRET_NAME)).toBe(KEY2_B64);
  });

  it("lists both data-key and unlock-key in credentialInventory with their dates", async () => {
    const deps = await createTestPhaseDeps();
    const plan = encryptedPlan();
    await ensureDataKey(deps, { randomBytes: () => KEY1_BYTES });
    await ensureUnlockKey(deps);

    const before = await credentialInventory(deps, plan);
    const dataKey = before.find((c) => c.name === "data-key");
    const unlockKey = before.find((c) => c.name === "unlock-key");
    expect(dataKey?.kind).toBe("data-key");
    expect(dataKey?.date).toEqual({ at: "2026-11-01T00:00:00.000Z", source: "first-deploy" });
    expect(unlockKey?.kind).toBe("ssh-key");
    expect(unlockKey?.date).toEqual({ at: "2026-11-01T00:00:00.000Z", source: "first-deploy" });

    // After recording rotation, dates update to rotated.
    await recordRotation(deps, ["data-key", "unlock-key"]);
    const after = await credentialInventory(deps, plan);
    expect(after.find((c) => c.name === "data-key")?.date?.source).toBe("rotated");
    expect(after.find((c) => c.name === "unlock-key")?.date?.source).toBe("rotated");

    // Without dataEncryption, neither appears.
    const plain = await credentialInventory(deps, testPlan());
    expect(plain.find((c) => c.name === "data-key")).toBeUndefined();
    expect(plain.find((c) => c.name === "unlock-key")).toBeUndefined();
  });

  it("rotates unlock-key replacing authorized_keys line and GitHub environment secret together", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan();
    const oldUnlock = await ensureUnlockKey(deps);
    // Write a dummy server IP & deploy key so serverLogin/holderShell resolves cleanly.
    const { writeFileAtomic } = await import("@opscrew/core");
    await writeFileAtomic(deps.paths.files.deployKey, oldUnlock.privateKeyOpenSsh, { mode: 0o600 });
    await writeFileAtomic(deps.paths.files.deployKeyPub, `${oldUnlock.publicKeyOpenSsh}\n`, {
      mode: 0o644,
    });
    await updateServerAddresses(deps.paths, () => ({
      schemaVersion: 1,
      deployment: { ipv4: "203.0.113.10" },
    }));

    const events: string[] = [];
    const gh = makeFakeGitHub(events);
    const seenScripts: string[] = [];
    const authorizedLines: string[] = [
      unlockKeyLine(oldUnlock.publicKeyOpenSsh, "acme/shop", plan.app.name),
    ];

    const rotated = await rotateSshKey(deps, plan, "unlock-key", {
      github: { owner: "acme", repo: "shop", defaultBranch: "main", api: gh.api },
      remote: (host): RemoteExec => ({
        host,
        run: async (command): Promise<CommandResult> => {
          seenScripts.push(command);
          if (
            command.includes("grep -qxF") &&
            !command.includes('>> "$k"') &&
            !command.includes("grep -vF")
          ) {
            events.push("server:prove-unlock-key");
            const expectedMatch = /expected='([^']+)'/.exec(command);
            const ok =
              expectedMatch?.[1] !== undefined && authorizedLines.includes(expectedMatch[1]);
            return { exitCode: ok ? 0 : 1, stdout: "", stderr: "" };
          }
          if (command.includes("grep -qxF") && command.includes('>> "$k"')) {
            events.push("server:add-unlock-key");
            const lineMatch = /line='([^']+)'/.exec(command);
            if (lineMatch?.[1]) authorizedLines.push(lineMatch[1]);
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (command.includes("grep -vF")) {
            events.push("server:remove-old-unlock-key");
            authorizedLines.shift();
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    });

    expect(rotated.hash).toMatch(/^[0-9a-f]{64}$/);
    const updated = await readUnlockKey(deps);
    expect(updated).toBeDefined();
    expect(updated?.publicKeyOpenSsh).not.toBe(oldUnlock.publicKeyOpenSsh);
    expect(gh.envs.get("production")?.get(UNLOCK_SSH_KEY_SECRET_NAME)).toBe(
      updated?.privateKeyOpenSsh,
    );
    expect(events).toEqual([
      "server:add-unlock-key",
      `github:set:production:${UNLOCK_SSH_KEY_SECRET_NAME}`,
      "server:prove-unlock-key",
      "server:remove-old-unlock-key",
    ]);
    // New authorized_keys line uses the exact restricted unlock command.
    expect(seenScripts.some((s) => s.includes("opscrew-unlock shop check"))).toBe(true);
    expect(authorizedLines).toHaveLength(1);
    expect(authorizedLines[0]).toContain(updated?.publicKeyOpenSsh ?? "");
  });

  it("reads crypt_volume.device_path from Terraform outputs for volume-backed encryption when services.devicePath is omitted (Finding 17)", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const base = testPlan({ postgres: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      dataEncryption: { backing: "volume", sizeGb: 20 },
    });
    await ensureDataKey(deps, { randomBytes: () => KEY1_BYTES });
    const { tfstateFile, writeFileAtomic } = await import("@opscrew/core");
    await writeFileAtomic(tfstateFile(deps.paths), '{"version":4}\n');

    const server = makeFakeLuksServer(KEY1_B64);
    const gh = makeFakeGitHub(server.events);
    gh.envs.set("production", new Map([[DATA_KEY_SECRET_NAME, KEY1_B64]]));

    const rotated = await rotateDataKey(deps, plan, {
      github: { owner: "acme", repo: "shop", api: gh.api },
      shell: server.shell,
      randomBytes: () => KEY2_BYTES,
      recipients: ["age1testrecipient"],
      encryptHeader: async (pt) => `AGE-HEADER:${pt.slice(0, 12)}`,
      engine: async () =>
        ({
          info: { name: "tofu", version: "1.9.0", path: "tofu" },
          init: async () => {},
          output: async () => ({
            crypt_volume: { device_path: "/dev/disk/by-id/scsi-0HC_Volume_999" },
          }),
        }) as unknown as import("@opscrew/contracts").IacEngine,
    });

    expect(rotated.keyId).toBe(cryptKeyId(KEY2_B64));
    expect(server.commands.some((c) => c.includes("/dev/disk/by-id/scsi-0HC_Volume_999"))).toBe(
      true,
    );
  });
});
