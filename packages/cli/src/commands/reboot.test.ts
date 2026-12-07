import { REBOOT_REQUIRED_CMD, type RebootServices } from "@opscrew/agents";
import { noOtherApps, ScriptedRunner } from "@opscrew/agents/testing";
import type { FetchLike, ServerSnapshotApi } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { projectContext, run } from "../ui/__fixtures__/harness";
import { stagingProjects } from "../ui/__fixtures__/snapshots";

const TOKEN = fakeSecret("hcloud-token");

function gitRemote(): ScriptedRunner {
  return new ScriptedRunner((_command, args) =>
    args.includes("get-url")
      ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "not scripted" },
  );
}

function fakeRebootServices(): {
  services: RebootServices;
  restarted: string[];
  fetch: FetchLike;
} {
  const restarted: string[] = [];
  const api: ServerSnapshotApi = {
    async findAppServers(_app, names = []) {
      return names.includes("shop-staging")
        ? [{ id: "42", name: "shop-staging", status: "running" }]
        : [];
    },
    async listSnapshots() {
      return [];
    },
    async snapshotServer() {
      return { snapshotId: "unused" };
    },
    async deleteSnapshot() {},
    async powerOff() {},
    async powerOn() {},
    async rebuild() {
      return {};
    },
    async restart(serverId) {
      restarted.push(serverId);
    },
  };
  const fetch: FetchLike = async () => new Response("ok", { status: 200 });
  const services: RebootServices = {
    serverSnapshots: () => api,
    github: {
      listWorkflowRuns: async () => [],
    } as unknown as NonNullable<RebootServices["github"]>,
    remote: (host) => ({
      host,
      async run(cmd) {
        return {
          exitCode: 0,
          stdout: cmd === REBOOT_REQUIRED_CMD ? "yes\n" : "",
          stderr: "",
        };
      },
    }),
    otherApps: {
      remote: (host) => ({
        host,
        async run() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
      inspect: noOtherApps,
    },
    sleep: async () => {},
  };
  return { services, restarted, fetch };
}

const { setup, project } = stagingProjects();

describe("opscrew reboot CLI", () => {
  it("prints the reboot plan and SHA-256 hash under --plan-only without restarting", async () => {
    const ctx = await setup({ env: { HCLOUD_TOKEN: TOKEN } });
    const { services, restarted, fetch } = fakeRebootServices();
    const code = await run(
      withServices(ctx, { reboot: services, fetch, runner: gitRemote() }),
      "reboot",
      "--env",
      "staging",
      "--plan-only",
    );

    expect(code).toBe(0);
    expect(restarted).toEqual([]);
    expect(ctx.output).toContain("Reboot the server shop-staging of staging at Hetzner Cloud");
    expect(ctx.output).toMatch(/Plan hash: [0-9a-f]{64}/);
  });

  it("reboots in non-interactive mode when --approve matches the printed SHA-256 hash", async () => {
    const planCtx = await setup({ env: { HCLOUD_TOKEN: TOKEN } });
    const first = fakeRebootServices();
    expect(
      await run(
        withServices(planCtx, { reboot: first.services, fetch: first.fetch, runner: gitRemote() }),
        "reboot",
        "--env",
        "staging",
        "--plan-only",
      ),
    ).toBe(0);
    const hash = planCtx.output.match(/Plan hash: ([0-9a-f]{64})/)?.[1];
    if (hash === undefined) throw new Error("expected a 64-char plan hash");

    const applyCtx = projectContext(project(), { interactive: false });
    const second = fakeRebootServices();
    const code = await run(
      withServices(applyCtx, { reboot: second.services, fetch: second.fetch, runner: gitRemote() }),
      "reboot",
      "--env",
      "staging",
      "--approve",
      hash,
    );

    expect(code).toBe(0);
    expect(second.restarted).toEqual(["42"]);
    expect(applyCtx.output).toContain("opscrew secure");
  });

  it("refuses in non-interactive mode when --approve hash does not match", async () => {
    const ctx = await setup({ env: { HCLOUD_TOKEN: TOKEN } });
    const { services, restarted, fetch } = fakeRebootServices();
    const code = await run(
      withServices(ctx, { reboot: services, fetch, runner: gitRemote() }),
      "reboot",
      "--env",
      "staging",
      "--approve",
      "0".repeat(64),
    );

    expect(code).toBe(1);
    expect(restarted).toEqual([]);
  });

  it("exits 2 when both --plan-only and --approve are passed", async () => {
    const ctx = await setup({ env: { HCLOUD_TOKEN: TOKEN } });
    const { services, fetch } = fakeRebootServices();
    const code = await run(
      withServices(ctx, { reboot: services, fetch, runner: gitRemote() }),
      "reboot",
      "--env",
      "staging",
      "--plan-only",
      "--approve",
      "a".repeat(64),
    );
    expect(code).toBe(2);
  });

  it("supports --no-wait and suggests opscrew verify in next steps", async () => {
    const planCtx = await setup({ env: { HCLOUD_TOKEN: TOKEN } });
    const first = fakeRebootServices();
    expect(
      await run(
        withServices(planCtx, { reboot: first.services, fetch: first.fetch, runner: gitRemote() }),
        "reboot",
        "--env",
        "staging",
        "--plan-only",
      ),
    ).toBe(0);
    const hash = planCtx.output.match(/Plan hash: ([0-9a-f]{64})/)?.[1];
    if (hash === undefined) throw new Error("expected a 64-char plan hash");

    const applyCtx = projectContext(project(), { interactive: false });
    const second = fakeRebootServices();
    const code = await run(
      withServices(applyCtx, { reboot: second.services, fetch: second.fetch, runner: gitRemote() }),
      "reboot",
      "--env",
      "staging",
      "--no-wait",
      "--approve",
      hash,
    );

    expect(code).toBe(0);
    expect(second.restarted).toEqual(["42"]);
    expect(applyCtx.output).toContain("opscrew verify");
  });
});
