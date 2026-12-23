import { randomBytes } from "node:crypto";
import { cryptKeyId, UNLOCKED_BUT_HELD } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, FetchLike, ServerSnapshotApi } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { unlockCommand } from "../crypt";
import { recordServerAddress } from "../shared";
import { STOPPED_READ_ABSENT, STOPPED_READ_PRESENT } from "../status/stopped";
import {
  createTestPhaseDeps,
  noOtherApps,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { BOOT_ID_CMD, rebootServer } from "./run";

const BOOT_A = "0f6d2c1e-8a4b-4c3d-9e2f-1a2b3c4d5e6f";
const BOOT_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function encryptedPlan() {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    dataEncryption: { backing: "file", sizeGb: 20 },
  });
}

async function setupReboot(options: { stopped?: boolean; held?: string }) {
  const key = randomBytes(32).toString("base64");
  const keyId = cryptKeyId(key);
  const handler = new ScriptedApprovalHandler(() => true);
  const requests: ApprovalRequest[] = handler.requests;
  const events: string[] = [];
  let healthCalls = 0;
  let powerOnDone = false;

  const fetch: FetchLike = async () => {
    healthCalls += 1;
    events.push("health");
    return new Response("ok", { status: 200 });
  };

  const deps = await createTestPhaseDeps({
    approvalHandler: handler,
    env: { HCLOUD_TOKEN: fakeSecret("hcloud-token") },
    fetch,
    runner: new ScriptedRunner((_cmd, args) =>
      args.includes("get-url")
        ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "not scripted" },
    ),
  });
  const plan = encryptedPlan();
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

  const api: ServerSnapshotApi = {
    async findAppServers() {
      return [{ id: "42", name: "shop", status: "running" }];
    },
    async listSnapshots() {
      return [];
    },
    async snapshotServer() {
      return { snapshotId: "unused" };
    },
    async deleteSnapshot() {},
    async powerOff(id) {
      events.push(`powerOff:${id}`);
    },
    async powerOn(id) {
      powerOnDone = true;
      events.push(`powerOn:${id}`);
    },
    async rebuild() {},
  };

  const remote = () => ({
    host: SERVER_IPV4,
    async run(command: string, runOpts?: { input?: string }) {
      if (command === BOOT_ID_CMD) {
        return { exitCode: 0, stdout: `${powerOnDone ? BOOT_B : BOOT_A}\n`, stderr: "" };
      }
      if (command.includes(".stopped")) {
        return {
          exitCode: 0,
          stdout: options.stopped
            ? `${STOPPED_READ_PRESENT}\n${JSON.stringify({ stoppedAt: "2026-12-13T04:00:00Z", runId: "local-0123456789ab" })}\n`
            : `${STOPPED_READ_ABSENT}\n`,
          stderr: "",
        };
      }
      if (command === unlockCommand("shop", "user")) {
        events.push(`unlock:${runOpts?.input === `${key}\n` ? "ok" : "bad-key"}`);
        const stdout = options.held === undefined ? "" : `Unlocked. A move${UNLOCKED_BUT_HELD}\n`;
        return { exitCode: 0, stdout, stderr: "" };
      }
      if (command.includes(".snapshots/.held")) {
        return { exitCode: 0, stdout: `${options.held}\n`, stderr: "" };
      }
      if (command.includes("tail -n 1")) {
        return { exitCode: 0, stdout: "2026-12-13T06:00:00Z user unlocked\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });

  return {
    deps,
    requests,
    events,
    key,
    keyId,
    healthCalls: () => healthCalls,
    services: {
      serverSnapshots: () => api,
      github: { listWorkflowRuns: async () => [] } as unknown as NonNullable<
        Parameters<typeof rebootServer>[1]
      >["services"] extends { github?: infer G }
        ? NonNullable<G>
        : never,
      remote,
      otherApps: { remote, inspect: noOtherApps },
      sleep: async () => {},
      readDataKey: async () => ({ key, keyId, created: false }),
    },
  };
}

describe("rebootServer with encryption at rest (T8115)", () => {
  it("states the locked-after-reboot sentence, unlocks after powerOn, then checks health", async () => {
    const s = await setupReboot({ stopped: false });
    const result = await rebootServer(s.deps, { services: s.services });
    expect(result).toMatchObject({ checked: true, unlocked: true });
    expect(s.requests[0]?.details).toContain("After a reboot, the data stays locked");
    expect(s.requests[0]?.details).toContain("OpsCrew unlocks the encrypted data");
    expect(s.requests[0]?.details).not.toContain(s.key);
    expect(s.events).toEqual(["powerOff:42", "powerOn:42", "unlock:ok", "health"]);
  });

  it("says what holds the app after the unlock, and checks no health", async () => {
    const s = await setupReboot({ held: "move cloudflare:1" });
    const result = await rebootServer(s.deps, { services: s.services });
    expect(result).toMatchObject({ checked: false, unlocked: true });
    expect(s.events).toEqual(["powerOff:42", "powerOn:42", "unlock:ok"]);
    const text = s.deps.reporter.text();
    expect(text).toContain("unlocked the encrypted data. A move of the app holds the app, so");
    expect(text).toContain("Finish or undo the move first");
  });

  it("with .stopped unlocks after powerOn and does not wait for health", async () => {
    const s = await setupReboot({ stopped: true });
    const result = await rebootServer(s.deps, { services: s.services });
    expect(result).toMatchObject({ checked: false, unlocked: true });
    expect(s.requests[0]?.details).toContain("After a reboot, the data stays locked");
    expect(s.requests[0]?.details).toContain("stays stopped");
    expect(s.events).toEqual(["powerOff:42", "powerOn:42", "unlock:ok"]);
    expect(s.healthCalls()).toBe(0);
  });
});
