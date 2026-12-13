import type { AppControlServices } from "@opscrew/agents";
import { firstAppLook, noOtherApps, ScriptedRunner } from "@opscrew/agents/testing";
import type { FetchLike } from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { InteractiveApprovalHandler } from "../approval";
import { withServices } from "../deps";
import { projectContext, run } from "../ui/__fixtures__/harness";
import { stagingProjects } from "../ui/__fixtures__/snapshots";

const projects = stagingProjects();
const { project } = projects;

async function setup(env: Record<string, string>) {
  await projects.setup({ env });
  const { root, env: projEnv } = project();
  await firstAppLook(resolveProjectPaths(root, { env: projEnv, environment: "staging" }));
}

function gitRemote(): ScriptedRunner {
  return new ScriptedRunner((_command, args) =>
    args.includes("get-url")
      ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "not scripted" },
  );
}

interface FakeContainer {
  id: string;
  service: string;
  state: string;
  startedAt: string;
  image: string;
}

function fakeAppControl(initial: FakeContainer[]) {
  let containers = initial.map((c) => ({ ...c }));
  const applied: string[] = [];
  const fetch: FetchLike = async () => new Response("ok", { status: 200 });

  const remote = (host: string) => ({
    host,
    async run(command: string) {
      if (command.includes("app-control.read")) {
        const lines = [
          "===CONTAINERS===",
          ...containers.map((c) => `${c.id}|${c.service}|${c.state}|${c.startedAt}|${c.image}`),
          "===MARKER===",
          "absent",
          "===LOCK===",
          "free",
          "===HELD===",
          "none",
          "===ACTIVE_COPIES===",
          "absent",
          "===POOL_COPIES===",
          "===CONTROLLERS===",
          "===END===",
          "",
        ];
        return { exitCode: 0, stdout: lines.join("\n"), stderr: "", timedOut: false };
      }
      if (command.includes("app-control.apply")) {
        applied.push(command);
        if (command.includes("docker compose stop")) {
          containers = containers.map((c) => ({ ...c, state: "exited" }));
        }
        if (command.includes("docker compose start")) {
          containers = containers.map((c) => ({
            ...c,
            state: "running",
            startedAt: "2026-12-11T11:00:00Z",
          }));
        }
        if (command.includes("docker compose restart")) {
          containers = containers.map((c) => ({ ...c, startedAt: "2026-12-11T11:05:00Z" }));
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  });

  const services: AppControlServices = {
    remote,
    github: { listWorkflowRuns: async () => [] } as never,
    otherApps: { remote, inspect: async () => noOtherApps() },
    randomHex: () => "1234567890ab",
    sleep: async () => {},
  };

  return { services, fetch, applied };
}

const isCancelFalse = (_value: unknown): _value is symbol => false;

describe("opscrew start, stop and restart CLI commands (T7905)", () => {
  const running: FakeContainer[] = [
    {
      id: "aaaaaaaaaaaa111111111111",
      service: "app",
      state: "running",
      startedAt: "2026-12-11T09:00:00Z",
      image: "sha256:111111111111",
    },
    {
      id: "bbbbbbbbbbbb222222222222",
      service: "db",
      state: "running",
      startedAt: "2026-12-11T09:00:00Z",
      image: "sha256:222222222222",
    },
  ];

  it("advertises options and plain descriptions (--confirm on stop only, restart applies no change)", async () => {
    await projects.setup({});
    for (const [verb, expected] of [
      ["start", "--service"],
      ["stop", "--confirm"],
      ["restart", "applies no change"],
    ] as const) {
      const ctx = projectContext(project());
      expect(await run(ctx, verb, "--help")).toBe(0);
      expect(ctx.output).toContain(expected);
      if (verb !== "stop") {
        expect(ctx.output).not.toContain("--confirm");
      }
    }
  });

  it("supports --plan-only then --approve + --confirm in a script, refuses wrong --confirm before plan, and refuses --plan-only with --approve", async () => {
    const token = fakeSecret("hcloud-token");
    await setup({ HCLOUD_TOKEN: token });
    const fake = fakeAppControl(running);
    const makeCtx = () =>
      withServices(projectContext(project(), { interactive: false }), {
        runner: gitRemote(),
        fetch: fake.fetch,
        appControl: fake.services,
      });

    // --plan-only with --approve is refused with exit code 2 (INVALID_INPUT).
    const badCombo = makeCtx();
    expect(
      await run(badCombo, "stop", "--env", "staging", "--plan-only", "--approve", "a".repeat(64)),
    ).toBe(2);
    expect(badCombo.errors).toContain("Use either --plan-only or --approve");

    // Wrong --confirm is refused before running the plan (exit 1, DESTROY_NOT_APPROVED / PHASE_PRECONDITION).
    const wrongConfirm = makeCtx();
    expect(
      await run(
        wrongConfirm,
        "stop",
        "--env",
        "staging",
        "--approve",
        "a".repeat(64),
        "--confirm",
        "wrong-name",
      ),
    ).toBe(1);
    expect(fake.applied).toHaveLength(0);

    // --plan-only prints the plan and its hash without changing anything.
    const planCtx = makeCtx();
    expect(await run(planCtx, "stop", "--env", "staging", "--plan-only")).toBe(0);
    const stopHash = /Plan hash:\s*([0-9a-f]{64})/.exec(planCtx.output)?.[1];
    expect(stopHash).toBeDefined();
    expect(fake.applied).toHaveLength(0);

    // Without --confirm, stop is refused with exit code 1.
    const noConfirmCtx = makeCtx();
    expect(
      await run(noConfirmCtx, "stop", "--env", "staging", "--approve", stopHash as string),
    ).toBe(1);
    expect(fake.applied).toHaveLength(0);

    // With --approve and --confirm <app>, stop succeeds (exit 0) and suggests `opscrew start`.
    const stopCtx = makeCtx();
    expect(
      await run(
        stopCtx,
        "stop",
        "--env",
        "staging",
        "--approve",
        stopHash as string,
        "--confirm",
        "shop-staging",
      ),
    ).toBe(0);
    expect(fake.applied).toHaveLength(1);
    expect(stopCtx.output).toContain("opscrew start");

    // Now start with --plan-only -> --approve (no --confirm needed) -> suggests `opscrew status`.
    const startPlanCtx = makeCtx();
    expect(await run(startPlanCtx, "start", "--env", "staging", "--plan-only")).toBe(0);
    const startHash = /Plan hash:\s*([0-9a-f]{64})/.exec(startPlanCtx.output)?.[1];
    expect(startHash).toBeDefined();

    const startCtx = makeCtx();
    expect(await run(startCtx, "start", "--env", "staging", "--approve", startHash as string)).toBe(
      0,
    );
    expect(fake.applied).toHaveLength(2);
    expect(startCtx.output).toContain("opscrew status");
  });

  it("asks yes/no for restart and typed app name for stop in an interactive terminal", async () => {
    const token = fakeSecret("hcloud-token");
    await setup({ HCLOUD_TOKEN: token });
    const fake = fakeAppControl(running);

    const baseStopCtx = projectContext(project(), { interactive: true });
    const stopCtx = withServices(baseStopCtx, {
      runner: gitRemote(),
      fetch: fake.fetch,
      appControl: fake.services,
      approvalHandler: new InteractiveApprovalHandler({
        stdout: baseStopCtx.stdout,
        runner: gitRemote(),
        prompts: {
          confirm: async () => true,
          text: async () => "shop-staging",
          isCancel: isCancelFalse,
        },
      }),
    });
    expect(await run(stopCtx, "stop", "--env", "staging")).toBe(0);
    expect(fake.applied).toHaveLength(1);

    const baseDeclineCtx = projectContext(project(), { interactive: true });
    const declineCtx = withServices(baseDeclineCtx, {
      runner: gitRemote(),
      fetch: fake.fetch,
      appControl: fake.services,
      approvalHandler: new InteractiveApprovalHandler({
        stdout: baseDeclineCtx.stdout,
        runner: gitRemote(),
        prompts: {
          confirm: async () => false,
          text: async () => "",
          isCancel: isCancelFalse,
        },
      }),
    });
    expect(await run(declineCtx, "restart", "--env", "staging", "--service", "app")).toBe(1);
    expect(fake.applied).toHaveLength(1);
  });

  it("refuses --yes without --approve so --yes grants nothing (T7905)", async () => {
    const token = fakeSecret("hcloud-token");
    await setup({ HCLOUD_TOKEN: token });
    const fake = fakeAppControl(running);
    const makeCtx = () =>
      withServices(projectContext(project(), { interactive: false }), {
        runner: gitRemote(),
        fetch: fake.fetch,
        appControl: fake.services,
      });

    for (const args of [
      ["stop", "--env", "staging", "--yes"],
      ["stop", "--env", "staging", "--yes", "--confirm", "shop-staging"],
      ["start", "--env", "staging", "--yes"],
      ["restart", "--env", "staging", "--yes"],
    ]) {
      const ctx = makeCtx();
      expect(await run(ctx, ...args), args.join(" ")).not.toBe(0);
    }
    expect(fake.applied).toHaveLength(0);
  });
});
