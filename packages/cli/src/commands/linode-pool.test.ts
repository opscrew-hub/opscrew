// Feature 117 (T11705): real CLI entry-point tests for Linode on-demand pools.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordServerAddress, rotateAutoscaleControllerToken } from "@opscrew/agents";
import { createTestPhaseDeps, SERVER_IPV4, testPlan } from "@opscrew/agents/testing";
import type { RemoteExec } from "@opscrew/contracts";
import { ProjectStateStore, resolveProjectPaths } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { main } from "../program";
import { createTestContext } from "../test-context";
import { deployProject } from "../ui/__fixtures__/deploy";
import { projectContext, run, type TempProject, tempProject } from "../ui/__fixtures__/harness";

const argv = (...args: string[]) => ["node", "opscrew", ...args];

const ANSWERS = [
  "expectedMonthlyUsers: <1k",
  "budgetMonthly: 50 EUR",
  "region: eu-central",
  "uptime: standard",
  "dataCriticality: important",
  "",
].join("\n");

const LINODE_POOL_TOKEN = fakeToken("{{hex:64}}", "cli-linode-pool");
const LINODE_OWN_TOKEN = fakeToken("{{hex:64}}", "cli-linode-own");
const POOL_ID = "0a1b2c3d4e5f";

let project: TempProject | undefined;
let scratchDir: string | undefined;

afterEach(async () => {
  await project?.cleanup();
  project = undefined;
  if (scratchDir !== undefined) {
    await rm(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

function linodePoolPlan() {
  const base = testPlan({ deployed: true, userSecret: false });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "linode",
      mode: "vps-compose",
      location: "eu-central",
      serverType: "g6-standard-1",
      backups: false,
    },
    scaling: {
      loadBalancer: { kind: "edge", policy: "least_conn" },
      autoscale: {
        app: base.app.name,
        environment: base.environment?.name ?? "prod",
        poolMode: "on-demand",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25 }],
        monthlyBudgetCap: { amount: 40, currency: "USD" },
      },
      pool: {
        provider: "linode",
        location: "eu-central",
        sizes: [
          {
            runs: "app",
            serverType: "g6-standard-1",
            hourlyPrice: { amount: 0.018, currency: "USD", asOf: "2026-12-28T10:00:00.000Z" },
          },
        ],
        slots: [
          {
            name: "web-2",
            address: "10.200.4.2",
            publicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA=",
          },
        ],
      },
    },
    network: {
      range: "10.200.4.0/24",
      members: [
        {
          name: "app",
          address: "10.200.4.1",
          port: 51820,
          publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
      ],
    },
  });
}

describe("CLI Linode on-demand pools (T11705)", () => {
  it("opscrew design preserves scaling.pool provider: linode and renders account wording", async () => {
    project = await tempProject("nextjs-postgres");
    await writeFile(path.join(project.dir, "answers.yaml"), ANSWERS);
    const firstCtx = projectContext(project);
    expect(await run(firstCtx, "analyze", "--no-ai")).toBe(0);
    expect(
      await run(firstCtx, "interview", "--answers", path.join(project.dir, "answers.yaml")),
    ).toBe(0);
    expect(await run(firstCtx, "design")).toBe(0);
    const option = /Chose the recommended option, ([a-z0-9-]+)\./.exec(
      firstCtx.output,
    )?.[1] as string;

    const planFile = resolveProjectPaths(project.root, { env: project.env }).files.plan;
    const raw = parse(await readFile(planFile, "utf8")) as Record<string, unknown>;
    const appName = (raw.app as { name: string }).name;
    raw.scaling = {
      loadBalancer: { kind: "edge", policy: "least_conn" },
      autoscale: {
        app: appName,
        environment: "prod",
        poolMode: "on-demand",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25 }],
        monthlyBudgetCap: { amount: 40, currency: "USD" },
      },
      pool: { provider: "linode", location: "eu-central" },
    };
    await writeFile(planFile, stringify(raw));

    const secondCtx = projectContext(project);
    expect(await run(secondCtx, "design", "--option", option), secondCtx.errors).toBe(0);

    const plan = await readArtifact("plan", planFile);
    expect(plan.scaling?.pool).toMatchObject({
      provider: "linode",
      location: "eu-central",
      slots: [expect.objectContaining({ name: "web-2" })],
    });
    const allOut = `${secondCtx.output}${secondCtx.errors}`;
    expect(allOut).toContain("The token of the pool's own account");
    expect(allOut).not.toMatch(/\ba account\b/i);
  });

  it("opscrew provision --plan-only with a Linode pool stops cleanly when credentials are missing", async () => {
    project = await deployProject(linodePoolPlan());
    const ctx = projectContext(project);
    const code = await run(ctx, "provision", "--plan-only");
    expect(code).not.toBe(0);
    expect(`${ctx.output}${ctx.errors}`).toContain("LINODE_TOKEN");
  });

  it("opscrew rotate controller-token refuses missing or unisolated Linode pool tokens with account wording and zero mutations", async () => {
    scratchDir = await mkdtemp(path.join(tmpdir(), "opscrew-cli-linode-rotate-"));
    const paths = resolveProjectPaths(scratchDir, { env: {} });
    const plan = linodePoolPlan();
    await writeArtifact("plan", paths.files.plan, plan);
    await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
    await mkdir(path.dirname(paths.files.deployKey), { recursive: true });
    await writeFile(paths.files.deployKey, "placeholder key\n");
    await writeFile(
      path.join(paths.stateDir, "pool.json"),
      JSON.stringify({
        version: 1,
        app: "shop",
        environment: "prod",
        poolId: POOL_ID,
        provider: "linode",
        location: "eu-central",
        servers: [
          {
            name: "web-2",
            serverType: "g6-standard-1",
            hourlyPrice: { amount: 0.018, currency: "USD" },
          },
        ],
      }),
    );
    await new ProjectStateStore(paths.files.state).markPhase("provision", "ok");

    // 1. Missing OPSCREW_CONTROLLER_LINODE_TOKEN via real CLI entry point
    const missingCtx = createTestContext({ cwd: scratchDir, env: {} });
    expect(await main(argv("rotate", "controller-token"), missingCtx)).not.toBe(0);
    expect(`${missingCtx.output}${missingCtx.errors}`).toContain("OPSCREW_CONTROLLER_LINODE_TOKEN");

    // 2. Unisolated token (same token as LINODE_TOKEN): real linodeServerPool.probe() refuses
    //    with "an account of its own" wording and zero remote mutations.
    const remoteCalls: string[] = [];
    const remote: RemoteExec = {
      host: SERVER_IPV4,
      async run(command) {
        remoteCalls.push(command);
        return {
          exitCode: 0,
          stdout: "==opscrew-pool:program\n==opscrew-pool:end\n",
          stderr: "",
          timedOut: false,
        };
      },
    };
    const deps = await createTestPhaseDeps({
      env: {
        OPSCREW_CONTROLLER_LINODE_TOKEN: LINODE_POOL_TOKEN,
        LINODE_TOKEN: LINODE_POOL_TOKEN,
      },
    });
    const error = await rotateAutoscaleControllerToken(deps, plan, {
      command: "opscrew rotate controller-token",
      phase: "provision",
      remote,
    }).then(
      () => undefined,
      (e: unknown) => e as { message?: string; hint?: string },
    );
    const errText = `${error?.message ?? ""} ${error?.hint ?? ""}`;
    expect(errText).toContain("OPSCREW_CONTROLLER_LINODE_TOKEN");
    expect(errText).toContain("LINODE_TOKEN");
    expect(errText).toContain("an account of its own");
    expect(errText).not.toContain(LINODE_POOL_TOKEN);
    expect(errText).not.toContain(LINODE_OWN_TOKEN);
    expect(remoteCalls.some((c) => c.includes("autoscale-pool.apply"))).toBe(false);
  });
});
