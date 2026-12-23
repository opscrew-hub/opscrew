import { findExecutable } from "@opscrew/core";
import { APP_SERVER } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAdapt } from "../adapt/run";
import { adviseWithFlags } from "../advise/run";
import { controlApp } from "../app-control/run";
import { prepareMove } from "../cloudflare-move/prepare";
import { moveHarness, serverPlan, unencrypted } from "../cloudflare-move/session.fakes";
import { readLogs } from "../logs/read";
import { promote } from "../promote/run";
import { mailPlan } from "../provision/__fixtures__/mail-server";
import { runRetarget } from "../retarget/run";
import { rollback } from "../rollback";
import { hostChecksFor } from "../secure/servers";
import { createProject, createTestPhaseDeps, ScriptedRunner } from "../testing";
import { refuseMailServer } from "./mail-server";

let close: () => void;
beforeAll(() => {
  close = setMailServerEnabledForTests(true);
});
afterAll(() => close());

describe("commands with nothing to do for a mail server (103)", () => {
  it("leaves every other app alone", () => {
    const { mailServer: _mail, ...plan } = mailPlan();
    expect(() => refuseMailServer(plan, "opscrew adapt", "x", "y")).not.toThrow();
  });

  it("stop before anything changes and say what to do instead", async () => {
    const plan = mailPlan();
    const { root } = await createProject(plan);
    const runner = new ScriptedRunner();
    const deps = await createTestPhaseDeps({ root, runner });
    const runs: [string, () => Promise<unknown>][] = [
      ["opscrew adapt", () => runAdapt(deps)],
      ["opscrew retarget", () => runRetarget(deps)],
      ["opscrew rollback", () => rollback(deps, {} as never)],
      ["opscrew promote", () => promote(deps, { target: "prod" })],
      ["opscrew logs", () => readLogs(deps, plan)],
      ["opscrew stop", () => controlApp(deps, { verb: "stop" })],
      ["opscrew advise", () => adviseWithFlags(deps, plan, {})],
    ];
    for (const [command, run] of runs) {
      const error = await run().then(
        () => undefined,
        (e: unknown) => e as { code: string; message: string; hint: string },
      );
      expect(error?.code, command).toBe("PHASE_PRECONDITION");
      expect(error?.message).toContain(`\`${command}\``);
      expect(error?.message).toContain("Nothing was changed.");
      expect(error?.hint).not.toBe("");
    }
    expect(runner.calls).toEqual([]);
  });

  it.skipIf(!findExecutable("git"))(
    "a move to another Cloudflare account stops before it changes either one",
    async () => {
      const h = await moveHarness({
        plans: () => ({
          prod: unencrypted({
            ...mailPlan({ cloud: true }),
            deployment: serverPlan().deployment,
          }),
        }),
      });
      const error = await prepareMove(h.deps, {
        services: h.services,
        to: "New",
        confirmStart: async () => true,
      }).then(
        () => undefined,
        (e: unknown) => e as { code: string; message: string },
      );
      expect(error?.message).toContain("`opscrew cloudflare move` does not work with one");
      expect(error?.message).toContain("Nothing was changed.");
      expect(h.readOnly()).toBe(true);
    },
  );

  it("never advises turning ufw on, which would break mailcow", () => {
    const check = hostChecksFor(mailPlan(), APP_SERVER, undefined).find(({ id }) => id === "ufw");
    const ran = (exitCode: number) => check?.evaluate({ exitCode, stdout: "", stderr: "" });
    expect(ran(1)).toMatchObject({ status: "pass" });
    expect(ran(0)).toMatchObject({ status: "fail" });
    expect(ran(0)?.remediation).toContain("ufw disable");
  });
});
