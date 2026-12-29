// Feature 116: runner age key and pinned sops in runners/cloud/machine/server (T11608, FR-11608, D5, D7).
import { isAgeRecipient } from "@opscrew/core";
import { LOCAL_TOOLS } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { FakeRunnerGitHub, ownPlan } from "../testing";
import { desiredRunnerSops, planServerRunner, reportRunnerSopsOutcome } from "./server";

describe("desiredRunnerSops & reportRunnerSopsOutcome (FR-11608, D5, D7)", () => {
  it("returns undefined without encryptedEnvFile and uses LOCAL_TOOLS.sops when set", () => {
    const plain = DeployPlanSchema.parse({
      ...ownPlan(),
      environment: { runner: "server" },
    });
    expect(desiredRunnerSops(plain, "amd64")).toBeUndefined();

    const encrypted = DeployPlanSchema.parse({
      ...ownPlan(),
      environment: { runner: "server", encryptedEnvFile: ".env.production" },
    });
    const amd64 = desiredRunnerSops(encrypted, "amd64");
    expect(amd64).toEqual({
      version: LOCAL_TOOLS.sops.version,
      url: LOCAL_TOOLS.sops.assets["linux-amd64"].url,
      sha256: LOCAL_TOOLS.sops.assets["linux-amd64"].sha256,
      arch: "amd64",
    });
    const arm64 = desiredRunnerSops(encrypted, "arm64");
    expect(arm64).toEqual({
      version: LOCAL_TOOLS.sops.version,
      url: LOCAL_TOOLS.sops.assets["linux-arm64"].url,
      sha256: LOCAL_TOOLS.sops.assets["linux-arm64"].sha256,
      arch: "arm64",
    });
  });

  it("includes sops in planServerRunner for a private repository with encryptedEnvFile", async () => {
    const api = new FakeRunnerGitHub();
    const plan = DeployPlanSchema.parse({
      ...ownPlan(),
      environment: { runner: "server", encryptedEnvFile: ".env.production" },
    });
    const planned = await planServerRunner({ api, owner: "acme", repo: "shop" }, plan, {
      arch: "amd64",
      host: "203.0.113.10",
    });
    expect(planned.step).toBeDefined();
    expect(planned.sops).toEqual(desiredRunnerSops(plan, "amd64"));
  });

  it("prints the public age key on install and D5 rotation warning on removal", () => {
    const infos: string[] = [];
    const warns: string[] = [];
    const reporter = {
      step: () => {},
      info: (msg: string) => infos.push(msg),
      warn: (msg: string) => warns.push(msg),
      error: () => {},
      success: () => {},
    };
    const recipient = "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";
    expect(isAgeRecipient(recipient)).toBe(true);
    const plan = DeployPlanSchema.parse({
      ...ownPlan(),
      environment: { runner: "server", encryptedEnvFile: ".env.production" },
    });

    reportRunnerSopsOutcome({ reporter }, { runnerAgeRecipients: { shop: recipient } }, plan);
    expect(infos).toHaveLength(1);
    expect(infos[0]).toContain(recipient);
    expect(infos[0]).toContain(".sops.yaml");
    expect(infos[0]).toContain("sops updatekeys .env.production");
    expect(infos[0]).not.toContain("AGE-SECRET-KEY-");

    reportRunnerSopsOutcome(
      { reporter },
      { removedRunnerAgeRecipients: { shop: recipient } },
      plan,
    );
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(recipient);
    expect(warns[0]).toContain(".sops.yaml");
    expect(warns[0]).toContain("sops updatekeys");
    expect(warns[0]).toContain("sops rotate");
  });
});
