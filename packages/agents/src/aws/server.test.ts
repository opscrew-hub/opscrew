import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { DEPLOY_SECRETS } from "@opscrew/iac-templates";
import { AwsTargetSchema, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createTestPhaseDeps,
  FakeFirstBoot,
  FakeGitHub,
  HOST_KEY,
  ownPlan,
  ScriptedApprovalHandler,
} from "../testing";
import { readyEc2ComposeHost, storeEc2ComposeDeploySecrets } from "./server";

const HOST = "203.0.113.10";
const AGAIN = "run `opscrew provision` again; it continues where it stopped.";

/** The host's first boot as a test scripts it, waited for with the test's clock. */
async function ready(options: { login?: boolean; created?: boolean } = {}) {
  const server = new FakeFirstBoot({ setup: "ready", login: options.login });
  const deps = await createTestPhaseDeps({
    approvalHandler: new ScriptedApprovalHandler(() => true),
    runner: server.runner(),
  });
  await mkdir(dirname(deps.paths.files.knownHosts), { recursive: true });
  let clock = 0;
  const result = await readyEc2ComposeHost(deps, {
    host: HOST,
    again: AGAIN,
    ...(options.created === undefined ? {} : { created: options.created }),
    services: {
      tcpConnect: server.tcpConnect,
      remote: server.remote,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  }).catch((error: unknown) => error);
  return { deps, result };
}

describe("an ec2-compose host made ready for its deploy (#87)", () => {
  it("waits for SSH and the first boot, and pins the host's SSH key", async () => {
    const { result } = await ready();
    expect(result).toEqual({ host: HOST, knownHosts: `${HOST} ${HOST_KEY}\n` });
  });

  it("tells the user to replace an existing host whose first boot never added the deploy key", async () => {
    const { result } = await ready({ login: false });
    expect(result).toBeInstanceOf(OpsCrewError);
    const error = result as OpsCrewError;
    expect(error.message).toContain("doesn't let OpsCrew's deploy key in");
    expect(error.hint).toContain("tofu apply -replace=aws_instance.app");
    expect(error.hint).toContain("bypasses OpsCrew's plan-hash approval");
  });

  it("keeps the first-boot timeout error for a brand-new host instead of advising a legacy replace", async () => {
    const { result } = await ready({ login: false, created: true });
    expect(result).toBeInstanceOf(OpsCrewError);
    const error = result as OpsCrewError;
    expect(error.message).toContain("did not let the deploy user in");
    expect(error.hint).not.toContain("tofu apply -replace=aws_instance.app");
  });
});

describe("an ec2-compose host's deploy secrets in GitHub (#87)", () => {
  it("stores the host, its pinned key, the deploy key and the app's settings, and prints no value", async () => {
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    const github = new FakeGitHub();
    const plan = ec2ComposePlan();

    await storeEc2ComposeDeploySecrets(deps, {
      plan,
      github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
      host: HOST,
      knownHosts: `${HOST} ${HOST_KEY}\n`,
      services: {},
    });

    expect(github.secrets.get(DEPLOY_SECRETS.host)).toBe(HOST);
    expect(github.secrets.get(DEPLOY_SECRETS.knownHosts)).toBe(`${HOST} ${HOST_KEY}\n`);
    const key = github.secrets.get(DEPLOY_SECRETS.sshKey) ?? "";
    expect(key).toContain("PRIVATE KEY");
    expect(github.secrets.has(DEPLOY_SECRETS.appEnv)).toBe(true);
    expect(handler.requests.map((r) => r.kind)).toContain("github-secrets");
    const shown = [deps.reporter.text(), JSON.stringify(deps.audit.entries)].join("\n");
    expect(shown).not.toContain(key.trim());
  });
});

/** A plan whose target is an ec2-compose host. */
function ec2ComposePlan(): DeployPlan {
  return {
    ...ownPlan(),
    target: AwsTargetSchema.parse({
      provider: "aws",
      mode: "aws-managed",
      preset: "lean",
      region: "eu-central-1",
      compute: "ec2-compose",
      components: {
        compute: {
          service: "ec2-compose",
          config: { cpu: 2048, memoryMb: 2048, desiredCount: 1 },
          monthlyCostUsd: 12,
          why: "fixture",
        },
      },
    }),
  };
}
