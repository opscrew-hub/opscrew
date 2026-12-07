import { BOOT_ID_CMD, type RebootServices } from "@opscrew/agents";
import { firstAppLook, noOtherApps, ScriptedRunner } from "@opscrew/agents/testing";
import type { FetchLike, ServerSnapshotApi } from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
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

const BOOT_A = "0f6d2c1e-8a4b-4c3d-9e2f-1a2b3c4d5e6f";
const BOOT_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

/** The provider's API and the server's shell; `bootId: null` makes it unreadable. */
function fakeRebootServices(bootId: string | null = BOOT_A): {
  services: RebootServices;
  events: string[];
  fetch: FetchLike;
} {
  const events: string[] = [];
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
    async powerOff(serverId) {
      events.push(`powerOff:${serverId}`);
    },
    async powerOn(serverId) {
      events.push(`powerOn:${serverId}`);
    },
    async rebuild() {
      return {};
    },
  };
  const fetch: FetchLike = async () => new Response("ok", { status: 200 });
  const shell = (host: string) => ({
    host,
    async run(command: string) {
      if (command === BOOT_ID_CMD) {
        if (bootId === null) throw new Error("ssh: connect timed out");
        return { exitCode: 0, stdout: `${bootId}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const services: RebootServices = {
    serverSnapshots: () => api,
    github: {
      listWorkflowRuns: async () => [],
    } as unknown as NonNullable<RebootServices["github"]>,
    remote: shell,
    otherApps: { remote: shell, inspect: noOtherApps },
    sleep: async () => {},
  };
  return { services, events, fetch };
}

const projects = stagingProjects();
const { project } = projects;

/** A deployed staging project whose computer holds the deploy login to its server. */
async function setup(options: { env?: Record<string, string> }) {
  const ctx = await projects.setup(options);
  const { root, env } = project();
  await firstAppLook(resolveProjectPaths(root, { env, environment: "staging" }));
  return ctx;
}

/** Runs `opscrew reboot --env staging --plan-only` and returns its output's plan hash. */
async function planHash(bootId: string | null = BOOT_A): Promise<{ hash: string; output: string }> {
  const ctx = await setup({ env: { HCLOUD_TOKEN: TOKEN } });
  const fake = fakeRebootServices(bootId);
  const code = await run(
    withServices(ctx, { reboot: fake.services, fetch: fake.fetch, runner: gitRemote() }),
    "reboot",
    "--env",
    "staging",
    "--plan-only",
  );
  expect(code).toBe(0);
  expect(fake.events).toEqual([]);
  const hash = ctx.output.match(/Plan hash: ([0-9a-f]{64})/)?.[1];
  if (hash === undefined) throw new Error("expected a 64-char plan hash");
  return { hash, output: ctx.output };
}

/** Runs `opscrew reboot --env staging --approve <hash> …` in a script. */
async function approved(hash: string, bootId: string | null, ...more: string[]) {
  const ctx = projectContext(project(), { interactive: false });
  const fake = fakeRebootServices(bootId);
  const code = await run(
    withServices(ctx, { reboot: fake.services, fetch: fake.fetch, runner: gitRemote() }),
    "reboot",
    "--env",
    "staging",
    ...more,
    "--approve",
    hash,
  );
  return { code, events: fake.events, output: `${ctx.output}${ctx.errors}` };
}

describe("opscrew reboot CLI", () => {
  it("prints the reboot plan, bound to the boot ID, and its hash under --plan-only", async () => {
    const { output } = await planHash();
    expect(output).toContain("Reboot the server shop-staging of staging at Hetzner Cloud");
    expect(output).toContain(`Boot ID: ${BOOT_A}. This approval works once`);
    expect(output).toContain("never forces it off");
  });

  it("reboots in a script once --approve matches, with a graceful shutdown and a start", async () => {
    const { hash } = await planHash();
    const result = await approved(hash, BOOT_A);
    expect(result.code).toBe(0);
    expect(result.events).toEqual(["powerOff:42", "powerOn:42"]);
    expect(result.output).toContain("opscrew secure");
  });

  it("refuses the same --approve hash after the server rebooted (a new boot ID)", async () => {
    const { hash } = await planHash();
    const again = await approved(hash, BOOT_B);
    expect(again.code).toBe(1);
    expect(again.events).toEqual([]);
    expect(again.output).toContain("does not match --approve");
  });

  it("leaves the reboot to the terminal when the boot ID can't be read", async () => {
    const { hash, output } = await planHash(null);
    expect(output).toContain("only a terminal can approve this reboot");
    const result = await approved(hash, null);
    expect(result.code).toBe(1);
    expect(result.events).toEqual([]);
    expect(result.output).toContain("in a terminal");
  });

  it("refuses in a script when the --approve hash does not match", async () => {
    await setup({ env: { HCLOUD_TOKEN: TOKEN } });
    const result = await approved("0".repeat(64), BOOT_A);
    expect(result.code).toBe(1);
    expect(result.events).toEqual([]);
  });

  it("exits 2 when both --plan-only and --approve are passed", async () => {
    await setup({ env: { HCLOUD_TOKEN: TOKEN } });
    const result = await approved("a".repeat(64), BOOT_A, "--plan-only");
    expect(result.code).toBe(2);
  });

  it("supports --no-wait and suggests opscrew verify in next steps", async () => {
    const { hash } = await planHash();
    const result = await approved(hash, BOOT_A, "--no-wait");
    expect(result.code).toBe(0);
    expect(result.events).toEqual(["powerOff:42", "powerOn:42"]);
    expect(result.output).toContain("opscrew verify");
  });
});
