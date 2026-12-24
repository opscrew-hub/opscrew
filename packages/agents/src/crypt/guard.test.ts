import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runMove } from "../move";
import { runRetarget } from "../retarget";
import { createTestPhaseDeps, testPlan } from "../testing";
import {
  isDataEncrypted,
  readUnlockedState,
  refuseEncryptedMove,
  requireNoUnfinishedMove,
  requireUnlocked,
  requireUnlockedHost,
} from "./guard";

function encryptedPlan() {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    dataEncryption: { backing: "file", sizeGb: 20 },
  });
}

function fakeRemote(unlocked: boolean): { remote: RemoteExec; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    remote: {
      host: "198.51.100.10",
      async run(command: string) {
        calls.push(command);
        return { exitCode: 0, stdout: unlocked ? "unlocked\n" : "locked\n", stderr: "" };
      },
    },
  };
}

describe("crypt guards (T8115)", () => {
  it("detects encrypted plans and skips SSH completely for unencrypted plans", async () => {
    const plain = testPlan({ deployed: true });
    expect(isDataEncrypted(plain)).toBe(false);
    const { remote, calls } = fakeRemote(false);
    await requireUnlocked(plain, remote, { what: "take a snapshot" });
    expect(calls).toEqual([]);
  });

  it("reads unlocked and locked states and refuses locked operations with `opscrew unlock` hint", async () => {
    const plan = encryptedPlan();
    expect(isDataEncrypted(plan)).toBe(true);

    const open = fakeRemote(true);
    expect(await readUnlockedState(open.remote, plan.app.name)).toBe("unlocked");
    await requireUnlocked(plan, open.remote, {
      what: "take a snapshot",
      environment: "prod",
      flags: "",
    });
    expect(open.calls.length).toBeGreaterThan(0);

    const locked = fakeRemote(false);
    expect(await readUnlockedState(locked.remote, plan.app.name)).toBe("locked");
    await expect(
      requireUnlocked(plan, locked.remote, {
        what: "start the app",
        environment: "staging",
        flags: " --env staging",
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("locked after a restart"),
      hint: expect.stringContaining("opscrew unlock --env staging"),
    });
  });

  it("skips local computer hosts in requireUnlockedHost and refuses locked remote hosts", async () => {
    const plan = encryptedPlan();
    let ran = 0;
    await requireUnlockedHost(
      plan,
      {
        local: true,
        async run() {
          ran += 1;
          return { exitCode: 0, stdout: "locked\n" };
        },
      },
      { what: "restore a snapshot" },
    );
    expect(ran).toBe(0);

    await expect(
      requireUnlockedHost(
        plan,
        {
          local: false,
          async run() {
            return { exitCode: 0, stdout: "locked\n" };
          },
        },
        { what: "run a restore drill", environment: "prod", flags: "" },
      ),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("opscrew unlock"),
    });
  });

  it("refuses while a move of the data into or out of the volume is unfinished (#536)", async () => {
    const answers = (stdout: string) => ({
      host: "198.51.100.10",
      local: false,
      run: async () => ({ exitCode: 0, stdout, stderr: "" }),
    });
    const options = { what: "restore a snapshot", environment: "staging", flags: " --env staging" };
    const refused = {
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("unfinished"),
      hint: expect.stringContaining("`opscrew provision --env staging`"),
    };
    const plan = encryptedPlan();
    await expect(requireUnlocked(plan, answers("moving\n"), options)).rejects.toMatchObject(
      refused,
    );
    await expect(requireUnlockedHost(plan, answers("moving\n"), options)).rejects.toMatchObject(
      refused,
    );
    // Starting and stopping the app touches no data.
    await requireUnlocked(plan, answers("moving\n"), { ...options, midMove: true });

    // The move out goes on after the plan has no encryption any more.
    const plain = testPlan({ deployed: true });
    await expect(
      requireNoUnfinishedMove(plain, answers("moving\n"), options),
    ).rejects.toMatchObject(refused);
    await requireNoUnfinishedMove(plain, answers("none\n"), options);
    await requireNoUnfinishedMove(plain, { ...answers("moving\n"), local: true }, options);
  });

  it("refuses retarget and service move on encrypted environments with the way round", async () => {
    const plain = testPlan({ deployed: true });
    expect(() => refuseEncryptedMove(plain, { what: "retarget this environment" })).not.toThrow();

    const enc = encryptedPlan();
    expect(() =>
      refuseEncryptedMove(enc, {
        what: "retarget this environment",
        environment: "prod",
        flags: "",
      }),
    ).toThrow(OpsCrewError);

    const deps = await createTestPhaseDeps({});
    await writeArtifact("plan", deps.paths.files.plan, enc);
    await expect(runRetarget(deps, {})).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("encryption at rest"),
      hint: expect.stringContaining("Turn encryption off first"),
    });

    const movePlan = {
      ...enc,
      move: {
        service: "postgres",
        from: "app",
        to: "data",
        step: "started" as const,
        copy: "dump" as const,
      },
    };
    await expect(runMove(deps, { plan: movePlan, services: {} })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("encryption at rest"),
      hint: expect.stringContaining("Turn encryption off first"),
    });
  });
});
