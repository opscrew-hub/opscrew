import type { PortainerClient } from "@opscrew/connector-portainer";
import type { RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { recordPortainerConnection, recordServerAddress, updateServerAddresses } from "../shared";
import { FakeHold } from "../shared/__fixtures__/app-hold";
import { takeHold } from "../shared/app-hold";
import { CLOSED_READ_PAGE, CLOSED_READ_PRESENT } from "../shared/closed";
import {
  createTestPhaseDeps,
  fakeCertificate,
  PORTAINER_URL,
  portainerPlan,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { componentStatusReport } from "./run";
import {
  appStoppedReport,
  parseStoppedReadOutput,
  STOPPED_READ_ABSENT,
  STOPPED_READ_PRESENT,
  stoppedStatusLines,
} from "./stopped";

describe("status/stopped (T7910)", () => {
  it("reports stopped with since, servers, start command and expected site check when .stopped is valid", async () => {
    const base = networked(splitPlan()).plan;
    const plan = DeployPlanSchema.parse({
      ...base,
      deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
    });
    const deps = await createTestPhaseDeps();
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: SERVER_IPV4 },
      servers: { data: { ipv4: "203.0.113.20" } },
    }));
    const marker = JSON.stringify({
      stoppedAt: "2026-12-12T10:00:00Z",
      runId: "local-0123456789ab",
    });
    const remote = (host: string): RemoteExec => ({
      host,
      run: async (cmd) => ({
        exitCode: 0,
        stdout: cmd.includes(".stopped")
          ? `${STOPPED_READ_PRESENT}\n${marker}\n`
          : "shop-app-1|exited\nshop-db-1|exited\n",
        stderr: "",
      }),
    });

    const rep = await appStoppedReport(deps, plan, { services: { remote } });
    expect(rep.status).toEqual({
      kind: "stopped",
      since: "2026-12-12T10:00:00Z",
      servers: ["app", "data"],
      unreadable: [],
    });
    expect(rep.lines).toEqual([
      "The app: stopped (since 2026-12-12 10:00 UTC) on app and data. Start it with `opscrew start`.",
      "  Site check: a failing site check is expected while the app is stopped, not a fault.",
    ]);
  });

  it("says a promotion holds the app, not that it is stopped, by the marker its hold leaves", async () => {
    const base = networked(splitPlan()).plan;
    const plan = DeployPlanSchema.parse({
      ...base,
      deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
    });
    const deps = await createTestPhaseDeps();
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: SERVER_IPV4 },
      servers: { data: { ipv4: "203.0.113.20" } },
    }));
    const hold = new FakeHold();
    const run: RemoteExec["run"] = async (command, options) => {
      const answer = hold.answer(command, options?.input);
      if (answer === undefined) throw new Error(`not expected: ${command}`);
      return answer;
    };
    await takeHold(
      deps,
      { name: "app", remote: { host: SERVER_IPV4, run }, port: 22 },
      plan,
      { by: "promotion", what: "db", again: "opscrew db promote" },
      { since: "2026-12-24T10:00:00.000Z", flags: "", stopped: true },
    );
    const remote = (address: string): RemoteExec => ({
      host: address,
      run: async (cmd) => ({
        exitCode: 0,
        stdout: !cmd.includes(".stopped")
          ? "shop-app-1|running\nshop-db-1|running\n"
          : address === SERVER_IPV4
            ? `${STOPPED_READ_PRESENT}\n${hold.stopped}\n`
            : `${STOPPED_READ_ABSENT}\n`,
        stderr: "",
      }),
    });

    const { status, lines } = await appStoppedReport(deps, plan, { services: { remote } });
    expect(status).toEqual({
      kind: "stopped",
      since: "2026-12-24T10:00:00Z",
      servers: ["app"],
      unreadable: [],
      by: "promotion",
    });
    expect(lines).toEqual([
      "The app: a database promotion holds it (since 2026-12-24 10:00 UTC), so no deploy, restore or controller changes it. If none runs now, run the same `opscrew db promote` again: it finishes the promotion, or ends it without promoting while the old primary still runs.",
    ]);
  });

  it("reports Portainer stack status 2 as stopped (Portainer reports the stack stopped)", async () => {
    const base = portainerPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      services: [],
      deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
    });
    const token = fakeSecret("generic-password", "portainer-status");
    const deps = await createTestPhaseDeps({ env: { PORTAINER_API_KEY: token } });
    await recordPortainerConnection(deps.paths, {
      url: PORTAINER_URL,
      certFingerprint: fakeCertificate().fingerprint,
      environmentId: 3,
      environmentName: "local",
      arch: "amd64",
    });
    const client = {
      listStacks: async () => [{ id: 7, name: "opscrew-shop", status: 2, endpointId: 3 }],
      listContainers: async () => [
        { id: "c1", project: "opscrew-shop", service: "app", running: false, publishedPorts: [] },
      ],
      dockerInfo: async () => ({ cpus: 2, memoryBytes: 4_000_000_000 }),
      containerStats: async () => ({ cpuPercent: 0, memoryUsedBytes: 0, memoryLimitBytes: 0 }),
      containerInspect: async () => ({ restarts: 0, startedAt: undefined }),
    } as unknown as PortainerClient;

    const full = await componentStatusReport(deps, plan, {
      services: { portainer: { client: () => client } },
    });
    expect(full.stopped).toEqual({ kind: "portainer-stopped" });
    expect(full.lines.join("\n")).toContain(
      "The app: stopped (Portainer reports the stack stopped). Start it with `opscrew start`.",
    );
    expect(full.lines.join("\n")).toContain(
      "Site check: a failing site check is expected while the app is stopped, not a fault.",
    );
  });

  it("shows no app-stopped line for a one-service stop (no marker) and leaves output unchanged", async () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
      processes: {
        workers: [{ name: "mailer", command: "node mailer.js", source: "procfile" }],
        cron: [],
      },
    });
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const remote = (host: string): RemoteExec => ({
      host,
      run: async (cmd) => ({
        exitCode: 0,
        stdout: cmd.includes(".stopped")
          ? `${STOPPED_READ_ABSENT}\n`
          : "shop-app-1|running\nshop-mailer-1|exited\nshop-db-1|running\n",
        stderr: "",
      }),
    });

    const full = await componentStatusReport(deps, plan, { services: { remote } });
    expect(full.stopped).toBeUndefined();
    const out = full.lines.join("\n");
    expect(out).not.toContain("The app: stopped");
    expect(out).not.toContain("Site check:");
    expect(out).toContain("The worker (mailer): stopped");
  });

  it("says that the app is closed for maintenance: since when, why, and where not yet (107)", async () => {
    const base = networked(splitPlan()).plan;
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["data"] },
      deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
    });
    const deps = await createTestPhaseDeps();
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: SERVER_IPV4 },
      servers: { data: { ipv4: "203.0.113.20" } },
    }));
    const marker = JSON.stringify({
      closedAt: "2026-12-24T10:00:00Z",
      runId: "local-0123456789ab",
      reason: "The move",
      services: ["app"],
    });
    const report = (app: string, data: string) =>
      appStoppedReport(deps, plan, {
        services: {
          remote: (host) => ({
            host,
            run: async () => ({
              exitCode: 0,
              stdout: `${STOPPED_READ_ABSENT}\n${host === SERVER_IPV4 ? app : data}`,
              stderr: "",
            }),
          }),
        },
      });
    const closed = `\n${CLOSED_READ_PRESENT}\n${marker}\n`;
    const both = await report(closed, closed);
    expect(both.status).toEqual({ kind: "absent" });
    expect(both.closed).toEqual({
      since: "2026-12-24T10:00:00Z",
      reason: "The move",
      servers: ["app", "data"],
    });
    expect(both.lines[0]).toBe(
      "The app: closed for maintenance (since 2026-12-24 10:00 UTC) on app and data: The move. Visitors get its maintenance page, and a deploy leaves it closed. Open it with `opscrew maintenance off`.",
    );

    const part = await report(closed, "");
    expect(part.closed).toMatchObject({ servers: ["app"], open: ["data"] });
    expect(part.lines.join("\n")).toContain("It is not closed on data");
    // Only the page is left of an `off` that stopped at its last step.
    expect((await report(`\n${CLOSED_READ_PAGE}\n`, "")).closed).toEqual({
      servers: ["app"],
      open: ["data"],
    });
    expect((await report("", "")).closed).toBeUndefined();
  });

  it("reports an unreadable marker without ever quoting its raw text", () => {
    const secret = fakeSecret("stripe-live-key", "corrupt-marker");
    const reading = parseStoppedReadOutput(`${STOPPED_READ_PRESENT}\nnot json ${secret}\n`);
    expect(reading).toEqual({ kind: "unreadable" });

    const plan = testPlan({ deployed: true });
    const lines = stoppedStatusLines(
      plan,
      { kind: "unreadable", servers: ["app"] },
      " --env staging",
    );
    expect(lines).toEqual([
      "The app: the stopped marker on app can't be read. Start it with `opscrew start --env staging` or stop it again with `opscrew stop --env staging`.",
    ]);
    expect(lines.join("\n")).not.toContain(secret);
  });
});
