import { spawnSync } from "node:child_process";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { applyHostPlan } from "./apply";
import {
  autoscalePoolStepScripts,
  autoscalePoolTokenFile,
  planPoolCredential,
  poolCredentialDisclosure,
  poolCredentialText,
} from "./autoscale-pool";
import { hostPlanHash } from "./hash";
import { stepScripts } from "./steps";
import type { HostStep } from "./types";

const TOKEN = fakeSecret("hcloud-token");
const CREDENTIAL = poolCredentialText({ OPSCREW_CONTROLLER_HCLOUD_TOKEN: TOKEN });

const HAVE_SH = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;

function onlyStep(credential = CREDENTIAL): HostStep {
  const [step] = planPoolCredential({ app: "shop", credential }).steps;
  if (step === undefined) throw new Error("the plan has no step");
  return step;
}

/** A server whose step always needs a change, and whose apply ends as `apply` says. */
function remoteWith(apply: Partial<CommandResult>) {
  const calls: { command: string; stdin: string | undefined }[] = [];
  const remote: RemoteExec = {
    host: "198.51.100.10",
    async run(command, options): Promise<CommandResult> {
      calls.push({ command, stdin: options?.input });
      const done = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      if (command.includes("id -u")) return { ...done, stdout: "root\n" };
      if (command.includes("autoscale-pool.check")) return { ...done, stdout: "state=change\n" };
      return command.includes("autoscale-pool.apply") ? { ...done, ...apply } : done;
    },
  };
  return { remote, calls };
}

function applyTo(remote: RemoteExec) {
  const plan = planPoolCredential({ app: "shop", credential: CREDENTIAL });
  return applyHostPlan(remote, plan, {
    approvedHash: hostPlanHash(plan),
    command: "opscrew rotate controller-token",
    secrets: { controllerToken: CREDENTIAL },
    verifyLogin: async () => true,
  });
}

describe("the autoscale-pool step", () => {
  it("is one step whose plan has the credential's hash and never the credential", () => {
    const plan = planPoolCredential({ app: "shop", credential: CREDENTIAL });
    expect(plan.steps.map((step) => step.id)).toEqual(["autoscale-pool"]);
    expect(plan.steps[0]?.params).toEqual({
      app: "shop",
      controllerTokenSha256: sha256Hex(CREDENTIAL),
    });
    expect(plan.deleteData).toBeUndefined();
    expect(JSON.stringify([plan, stepScripts(plan, onlyStep())])).not.toContain(TOKEN);
    const other = planPoolCredential({ app: "shop", credential: `${CREDENTIAL} ` });
    expect(hostPlanHash(other)).not.toBe(hostPlanHash(plan));
  });

  it("sends the credential on stdin alone, as one line", async () => {
    const { remote, calls } = remoteWith({});
    expect((await applyTo(remote)).applied).toEqual(["autoscale-pool"]);
    const sent = calls.filter((call) => call.stdin?.includes(TOKEN));
    expect(sent.map((call) => call.stdin)).toEqual([`${CREDENTIAL}\n`]);
    expect(calls.map((call) => call.command).join("\n")).not.toContain(TOKEN);
  });

  it("says nothing of the credential when the server echoes it", async () => {
    const { remote } = remoteWith({ exitCode: 1, stderr: `leaked ${CREDENTIAL} and ${TOKEN}` });
    const error = await applyTo(remote).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain("leaked");
    expect(error?.message).not.toContain(TOKEN);
  });

  it("refuses a step of another shape, such as one an older OpsCrew planned", () => {
    const params = { rotateTokenOnly: true, ...onlyStep().params };
    expect(() => autoscalePoolStepScripts({ ...onlyStep(), params })).toThrow("is invalid");
  });

  it("keeps the credential where only root reads it", () => {
    expect(autoscalePoolTokenFile("shop")).toBe("/etc/opscrew/controllers/shop/controller-token");
    const { apply } = autoscalePoolStepScripts(onlyStep());
    expect(apply).toContain("umask 077");
    expect(apply).toContain('chmod 0600 "$tmp"');
  });

  it("tells the user what the credential can do beyond the cap", () => {
    const text = poolCredentialDisclosure("project");
    expect(text).toContain("up to that project's or account's own limits");
    expect(text).toContain("beyond your monthlyBudgetCap");
    expect(text).toContain("docker group");
    expect(poolCredentialDisclosure("team")).toBe(text.replace("that project's", "that team's"));
    expect(poolCredentialDisclosure("data centre")).toBe(
      text.replace("that project's", "that data centre's"),
    );
    const accountText = poolCredentialDisclosure("account");
    expect(accountText).toContain(
      "up to that account's own limits and beyond your monthlyBudgetCap",
    );
    expect(accountText).not.toContain("account's or account's");
  });

  it.skipIf(!HAVE_SH)("has scripts a POSIX shell can read", () => {
    const { check, apply, verify } = autoscalePoolStepScripts(onlyStep());
    for (const script of [check, apply, verify]) {
      const read = spawnSync("sh", ["-n"], { input: script, encoding: "utf8", timeout: 60_000 });
      expect(read.status, read.stderr).toBe(0);
    }
  });
});
