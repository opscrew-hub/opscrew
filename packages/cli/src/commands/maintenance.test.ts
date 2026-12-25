/** `opscrew maintenance on`, `off` and `page` (feature 107): scripts, reports and what they print. */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppControlServices } from "@opscrew/agents";
import { firstAppLook, noOtherApps, ScriptedRunner } from "@opscrew/agents/testing";
import type { CommandResult } from "@opscrew/contracts";
import { RunReportSchema, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { projectContext, run } from "../ui/__fixtures__/harness";
import { stagingProjects } from "../ui/__fixtures__/snapshots";

const projects = stagingProjects();
const { project } = projects;

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/** One server with the app `shop-staging`, which the steps of the command close and open. */
function fakeServer() {
  const steps: string[] = [];
  let marker: string | undefined;
  let state = "running";
  const remote = (host: string) => ({
    host,
    async run(command: string) {
      if (command.includes("app-control.read")) {
        return ok(
          [
            "===CONTAINERS===",
            `aaaaaaaaaaaa111111111111|app|${state}|2026-12-24T09:00:00Z|sha256:111111111111`,
            "===MARKER===",
            "absent",
            "===CLOSED===",
            ...(marker === undefined ? ["absent"] : ["present", marker]),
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
          ].join("\n"),
        );
      }
      if (command.includes("maintenance.read")) return ok("site ready\nend\n");
      if (command.includes("maintenance.step")) {
        steps.push(command);
        marker =
          /^printf '%s\\n' '(\{"closedAt".*\})' > "\$_marker"$/m.exec(command)?.[1] ?? marker;
        if (/^docker compose stop app$/m.test(command)) state = "exited";
        if (/^docker compose up -d --no-deps app$/m.test(command)) state = "running";
        if (/^rm -f \.maintenance/m.test(command)) marker = undefined;
      }
      return ok();
    },
  });
  const services: AppControlServices = {
    remote,
    github: { listWorkflowRuns: async () => [] } as never,
    otherApps: { remote, inspect: async () => noOtherApps() },
    randomHex: () => "1234567890ab",
    sleep: async () => {},
  };
  return { services, steps };
}

async function setup() {
  const secret = fakeSecret("hcloud-token");
  await projects.setup({ env: { HCLOUD_TOKEN: secret } });
  const { root, env } = project();
  await firstAppLook(resolveProjectPaths(root, { env, environment: "staging" }));
  const server = fakeServer();
  const runner = () =>
    new ScriptedRunner((_command, args) =>
      args.includes("get-url")
        ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "not scripted" },
    );
  const context = () =>
    withServices(projectContext(project(), { interactive: false }), {
      runner: runner(),
      fetch: async () => new Response("ok", { status: 200 }),
      appControl: server.services,
    });
  /** Runs the command with a report, and returns its exit code, output and report. */
  const maintenance = async (...args: string[]) => {
    const ctx = context();
    const file = path.join(root, "report.json");
    const code = await run(ctx, "--report", file, "maintenance", ...args, "--env", "staging");
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(secret);
    return { code, ctx, report: RunReportSchema.parse(JSON.parse(raw)) };
  };
  return { root, server, maintenance };
}

describe("opscrew maintenance (107)", () => {
  it("closes and opens the app in a script: a plan, then its hash, with the app's name to close", async () => {
    const { server, maintenance } = await setup();
    const planned = await maintenance("on", "--reason", "The move", "--plan-only");
    expect(planned.code, planned.ctx.errors).toBe(0);
    expect(planned.report.status).toBe("needs-approval");
    expect(planned.report.plans[0]).toMatchObject({
      kind: "remote-exec",
      needsConfirm: true,
      confirmPhrase: "shop-staging",
    });
    const hash = planned.report.plans[0]?.planHash ?? "";
    expect(server.steps).toEqual([]);

    // Without the app's name nothing closes.
    expect((await maintenance("on", "--reason", "The move", "--approve", hash)).code).toBe(1);
    expect(server.steps).toEqual([]);

    const closed = await maintenance(
      ...["on", "--reason", "The move", "--approve", hash, "--confirm", "shop-staging", "--json"],
    );
    expect(closed.code, closed.ctx.errors).toBe(0);
    expect(JSON.parse(closed.ctx.output)).toEqual({
      verb: "on",
      environment: "staging",
      closed: true,
      since: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      reason: "The move",
      page: { source: "opscrew", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      changed: true,
      summary: expect.stringContaining("Closed the app shop-staging in staging"),
      planHash: hash,
      servers: [{ name: "app", services: ["app"] }],
      warnings: [],
    });
    expect(closed.report.status).toBe("ok");
    expect(closed.report.changes.length).toBeGreaterThan(0);
    expect(closed.report.nextSteps.join("\n")).toContain("opscrew maintenance off --env staging");

    // The hash worked once.
    const again = await maintenance(
      ...["on", "--reason", "The move", "--approve", hash, "--confirm", "shop-staging"],
    );
    expect(again.code).toBe(1);
    expect(again.report.failure?.code).toBe("PLAN_HASH_MISMATCH");

    const opening = await maintenance("off", "--plan-only");
    expect(opening.report.plans[0]?.needsConfirm).toBe(false);
    const opened = await maintenance("off", "--approve", opening.report.plans[0]?.planHash ?? "");
    expect(opened.code, opened.ctx.errors).toBe(0);
    expect(opened.ctx.output).toContain("Opened the app shop-staging");
    expect(opened.ctx.output).toContain("opscrew status --env staging");
  });

  it("says that an open app isn't closed, and has nothing to open", async () => {
    const { server, maintenance } = await setup();
    const { code, ctx } = await maintenance("off", "--json");
    expect(code).toBe(0);
    expect(JSON.parse(ctx.output)).toMatchObject({ closed: false, changed: false, servers: [] });
    expect(server.steps).toEqual([]);
  });

  it("refuses --json with --plan-only, and another app's name, before it reads a server", async () => {
    const { server, maintenance } = await setup();
    expect((await maintenance("on", "--json", "--plan-only")).code).toBe(2);
    const wrong = await maintenance("on", "--approve", "a".repeat(64), "--confirm", "other");
    expect(wrong.code).toBe(1);
    expect(server.steps).toEqual([]);
  });

  it("writes the page for the user to change, and never over theirs", async () => {
    const { root, server, maintenance } = await setup();
    const file = path.join(root, "opscrew", "maintenance.html");
    const written = await maintenance("page");
    expect(written.code, written.ctx.errors).toBe(0);
    expect(written.ctx.output).toContain("opscrew/maintenance.html");
    expect(await readFile(file, "utf8")).toContain("<!doctype html>");

    await writeFile(file, "<p>Mine</p>");
    const kept = await maintenance("page", "--json");
    expect(JSON.parse(kept.ctx.output)).toEqual({
      file: "opscrew/maintenance.html",
      written: false,
    });
    expect(await readFile(file, "utf8")).toBe("<p>Mine</p>");
    expect(server.steps).toEqual([]);

    const planned = await maintenance("on", "--plan-only");
    expect(planned.ctx.output).toContain("your page opscrew/maintenance.html");
  });
});
