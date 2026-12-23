import { findExecutable } from "@opscrew/core";
import { APP_SERVER, type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAdapt } from "../adapt/run";
import { addonEnable } from "../addons/run";
import { adviseWithFlags } from "../advise/run";
import { controlApp } from "../app-control/run";
import { prepareMove } from "../cloudflare-move/prepare";
import { moveHarness, serverPlan, unencrypted } from "../cloudflare-move/session.fakes";
import { runDns } from "../dns";
import { addEnvironment } from "../environments/add";
import { removeEnvironment } from "../environments/remove";
import { setEnvironment } from "../environments/set";
import { readLogs } from "../logs/read";
import { portainerDisable, portainerEnable } from "../portainer";
import { promote } from "../promote/run";
import { updateWorkflows } from "../provision/workflows-update";
import { promoteReplica, rebuildReplica } from "../replica";
import { runRetarget } from "../retarget/run";
import { rollback } from "../rollback";
import { addRunnerHost } from "../runners/machine";
import { closePublicSsh } from "../secure/public-ssh";
import { hostChecksFor } from "../secure/servers";
import { createProject, createTestPhaseDeps, mailPlan, ScriptedRunner } from "../testing";
import { checkValueChange } from "../values";
import { vpnAdd, vpnGrant, vpnList, vpnMesh, vpnRemove, vpnRevoke } from "../vpn";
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
    const staging = await createTestPhaseDeps({ root, runner, environment: "staging" });
    const runs: [string, () => Promise<unknown>][] = [
      ["opscrew adapt", () => runAdapt(deps)],
      ["opscrew retarget", () => runRetarget(deps)],
      ["opscrew rollback", () => rollback(deps, {} as never)],
      ["opscrew promote", () => promote(deps, { target: "prod" })],
      ["opscrew logs", () => readLogs(deps, plan)],
      ["opscrew stop", () => controlApp(deps, { verb: "stop" })],
      ["opscrew advise", () => adviseWithFlags(deps, plan, {})],
      ["opscrew workflows update", () => updateWorkflows(deps)],
      ["opscrew values set", () => checkValueChange(deps, plan, { set: ["A"], unset: [] })],
      ["opscrew values unset", () => checkValueChange(deps, plan, { set: [], unset: ["A"] })],
      ["opscrew vpn", () => vpnAdd(deps, "laptop")],
      ["opscrew vpn", () => vpnList(deps)],
      ["opscrew vpn", () => vpnRemove(deps, "laptop")],
      ["opscrew vpn", () => vpnGrant(deps, "laptop", "db")],
      ["opscrew vpn", () => vpnRevoke(deps, "laptop", "db")],
      ["opscrew vpn", () => vpnMesh(deps, { provider: "tailscale" })],
      ["opscrew secure --close-public-ssh", () => closePublicSsh(deps, {})],
      ["opscrew dns", () => runDns(deps, { domain: "example.com" })],
      ["opscrew env add", () => addEnvironment(staging)],
      ["opscrew env add", () => addEnvironment(staging, { previews: true })],
      ["opscrew env set", () => setEnvironment(deps, { from: "main" })],
      ["opscrew db promote", () => promoteReplica(deps)],
      ["opscrew db replica rebuild", () => rebuildReplica(deps)],
      ["opscrew addon enable beszel", () => addonEnable(deps, plan, "beszel")],
      ["opscrew addon enable monitoring", () => addonEnable(deps, plan, "monitoring")],
      ["opscrew addon enable gitea", () => addonEnable(deps, plan, "gitea")],
      ["opscrew portainer enable", () => portainerEnable(deps)],
      ["opscrew portainer disable", () => portainerDisable(deps, { deleteData: true })],
      [
        "opscrew runner host add",
        () => addRunnerHost(deps, { name: "box", ssh: { user: "root", host: "192.0.2.9" } }),
      ],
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

  it("`env remove` removes the files of an environment that has no mail server yet", async () => {
    const { root } = await createProject(mailPlan());
    const deps = await createTestPhaseDeps({ root, environment: "staging" });
    const plan = mailPlan();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      app: { ...plan.app, name: `${plan.app.name}-staging` },
      environment: { name: "staging" },
    } as DeployPlan);
    expect(await removeEnvironment(deps)).toContain("opscrew/environments/staging");
  });

  it("never advises turning ufw on, which would break mailcow", () => {
    const check = hostChecksFor(mailPlan(), APP_SERVER, undefined).find(({ id }) => id === "ufw");
    const ran = (exitCode: number) => check?.evaluate({ exitCode, stdout: "", stderr: "" });
    expect(ran(1)).toMatchObject({ status: "pass" });
    expect(ran(0)).toMatchObject({ status: "fail" });
    expect(ran(0)?.remediation).toContain("ufw disable");
  });
});
