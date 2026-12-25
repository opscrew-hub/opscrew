import { mkdir, rm } from "node:fs/promises";
import type { PortainerClient } from "@opscrew/connector-portainer";
import type { AppControlContainer, StoppedMarker } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { makeFakeHostFactory } from "../app-control/__fixtures__/hosts";
import { appProgressFile, markWindow, recordWindowStop } from "../cloudflare-move/progress";
import { localPlan } from "../localhost/__fixtures__/computer";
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

const DATA_IPV4 = "203.0.113.20";
const STOP: StoppedMarker = { stoppedAt: "2026-12-12T10:00:00Z", runId: "local-0123456789ab" };

/** A container of the app, last started an hour before {@link STOP}. */
const container = (
  service: string,
  state = "exited",
  startedAt = "2026-12-12T09:00:00Z",
): AppControlContainer => ({
  id: `${service}000000000000`,
  service,
  state,
  startedAt,
  image: `sha256:${"a".repeat(64)}`,
});

interface Server {
  containers: AppControlContainer[];
  marker?: StoppedMarker;
  poolSlots?: string;
}

/** The app's servers by address, as `opscrew stop` reads them and as `status` does. */
function servers(by: Record<string, Server>) {
  const { remote: control } = makeFakeHostFactory(by);
  return (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      if (command.includes("app-control.read")) return control(host).run(command, options);
      const marker = by[host]?.marker;
      return {
        exitCode: 0,
        stdout: !command.includes(".stopped")
          ? ""
          : marker === undefined
            ? `${STOPPED_READ_ABSENT}\n`
            : `${STOPPED_READ_PRESENT}\n${JSON.stringify(marker)}\n`,
        stderr: "",
      };
    },
  });
}

/** An app on its server and, with `copy`, on `data` too, where its database is. */
async function splitApp(copy = false) {
  const base = networked(splitPlan()).plan;
  const plan = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, ...(copy ? { servers: ["data"] } : {}) },
    deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
  });
  const deps = await createTestPhaseDeps();
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: SERVER_IPV4 },
    servers: { data: { ipv4: DATA_IPV4 } },
  }));
  const read = (app: Server, data: Server) =>
    appStoppedReport(deps, plan, {
      services: { remote: servers({ [SERVER_IPV4]: app, [DATA_IPV4]: data }) },
    });
  return Object.assign(read, { deps });
}

/** `pool.slots` with one server made on demand in `state`. */
const slots = (state: string) => `slots 1 1 - 5\nweb-9 ${state} 12 used 1 2 - 0\nend`;

describe("what the containers say wins over the mark of `opscrew stop` (#590)", () => {
  it("says stopped on purpose, since when and where, while no process of the app runs", async () => {
    const read = await splitApp();
    const down = { containers: [container("app")], marker: STOP };
    const both = await read(down, { containers: [container("db")], marker: STOP });
    expect(both.stopped).toEqual({ since: STOP.stoppedAt, servers: ["app", "data"] });
    // The stop didn't get to the database, or a snapshot started it: the app is stopped all the same.
    const db = await read(down, {
      containers: [container("db", "running", "2026-12-12T11:00:00Z")],
    });
    expect(db.stopped).toEqual({ since: STOP.stoppedAt, servers: ["app"] });
    expect(db.lines[0]).toContain("The app: stopped (since 2026-12-12 10:00 UTC) on app.");
  });

  it("doesn't for an app that runs, on its server or on a copy the stop didn't get to", async () => {
    const read = await splitApp(true);
    const byHand = await read(
      { containers: [container("app", "running", "2026-12-12T11:00:00Z")], marker: STOP },
      { containers: [container("app"), container("db")], marker: STOP },
    );
    expect(byHand.stopped).toBeUndefined();
    expect(byHand.lines).toEqual([
      "The app: it runs on app, though `opscrew stop` left its mark on app and data (2026-12-12 10:00 UTC): `opscrew start --service` started part of it, somebody started it without OpsCrew, or a stop or a start ended on its way. The scheduled check, the uptime Worker, autoscaling and scheduled snapshots still count it as stopped. Run `opscrew start` to start the rest and take the mark away, or `opscrew stop` to stop it.",
    ]);
    const halfway = await read(
      { containers: [container("app")], marker: STOP },
      { containers: [container("app", "running"), container("db", "running")] },
    );
    expect(halfway.stopped).toBeUndefined();
    expect(halfway.lines[0]).toContain("The app: it runs on data, though");
  });

  it("doesn't for an app that somebody started again and that went down since", async () => {
    const read = await splitApp();
    const crashed = await read(
      { containers: [container("app", "exited", "2026-12-12T11:00:00Z")], marker: STOP },
      { containers: [container("db")], marker: STOP },
    );
    expect(crashed.stopped).toBeUndefined();
    expect(crashed.lines).toEqual([
      "The app: down, and not by `opscrew stop`: it ran again after that stop (2026-12-12 10:00 UTC) and has stopped or crashed since. `opscrew logs` shows its last lines. Run `opscrew start` to start it, or `opscrew stop` to say that it should stay stopped.",
    ]);
  });

  it("doesn't for a mark left on another server only, or when the containers can't be read", async () => {
    const read = await splitApp();
    const left = await read(
      { containers: [container("app")] },
      { containers: [container("db")], marker: STOP },
    );
    expect(left.stopped).toBeUndefined();
    expect(left.lines[0]).toContain("left its mark on data only");

    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
    });
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const marked = servers({ [SERVER_IPV4]: { containers: [], marker: STOP } });
    const silent = await appStoppedReport(deps, plan, {
      services: {
        remote: (host) => ({
          host,
          run: async (command, options) =>
            command.includes("app-control.read")
              ? { exitCode: 1, stdout: "", stderr: "" }
              : marked(host).run(command, options),
        }),
      },
    });
    expect(silent.stopped).toBeUndefined();
    expect(silent.lines).toContain(
      "  OpsCrew could not check that it is still so. Run `opscrew status` again.",
    );
  });

  it("says that a copy may still run on a server made on demand until the pool lets it go", async () => {
    const read = await splitApp();
    const down = { containers: [container("app")], marker: STOP };
    const data = { containers: [container("db")], marker: STOP };
    const ready = await read({ ...down, poolSlots: slots("ready") }, data);
    expect(ready.stopped).toBeUndefined();
    expect(ready.lines[0]).toBe(
      "The app: stopped (since 2026-12-12 10:00 UTC) on app and data. Start it with `opscrew start`.",
    );
    expect(ready.lines).toContain(
      "  A copy of it may still run on web-9, a server made on demand: the autoscaler lets that server go within minutes. Then run `opscrew status` again.",
    );
    expect(ready.lines.join("\n")).not.toContain("opscrew stop");
    // That server is off, or gone.
    for (const state of ["down", "none", "leaving"]) {
      const off = await read({ ...down, poolSlots: slots(state) }, data);
      expect(off.stopped).toEqual({ since: STOP.stoppedAt, servers: ["app", "data"] });
      expect(off.lines).toHaveLength(2);
    }
    // Nothing says whether a copy runs.
    const unread = await read({ ...down, poolSlots: "slots 1 1 - 5\nweb-9 rea" }, data);
    expect(unread.stopped).toBeUndefined();
    expect(unread.lines.join("\n")).toContain("could not check that it is still so");
    // What is known already says more.
    const runs = await read(
      { containers: [container("app", "running")], marker: STOP, poolSlots: slots("ready") },
      data,
    );
    expect(runs.lines[0]).toContain("The app: it runs on app, though");
  });

  it("only calls it stopped on purpose by the mark of `opscrew stop` itself", async () => {
    const read = await splitApp();
    const by = (runId: string) =>
      read(
        { containers: [container("app")], marker: { ...STOP, runId } },
        { containers: [container("db")] },
      );
    for (const runId of ["local-0123456789ab", "51762021483-2"]) {
      expect((await by(runId)).stopped).toEqual({ since: STOP.stoppedAt, servers: ["app"] });
    }
    const move = await by("move-cloudflare");
    expect(move.stopped).toBeUndefined();
    expect(move.lines).toEqual([
      "The app: a move to another Cloudflare account holds it (since 2026-12-12 10:00 UTC). Don't start it with `opscrew start`: it would run on the old account's settings. Run `opscrew cloudflare move --finish` again: it finishes the move and starts the app.",
    ]);
    // A server that was lost and answered again, and one that nothing here knows.
    for (const runId of ["local-lost", "restore-7"]) {
      const other = await by(runId);
      expect(other.stopped).toBeUndefined();
      expect(other.lines).toEqual([
        "The app: marked as stopped on app (since 2026-12-12 10:00 UTC), but not by `opscrew stop`. Make sure that nothing else is changing the app, such as a move, before you run `opscrew start`, which starts it and takes the mark away.",
      ]);
    }
  });

  it("names the Cloudflare move for an app that `opscrew stop` had stopped before it", async () => {
    const read = await splitApp();
    const down = { containers: [container("app")], marker: STOP };
    const data = { containers: [container("db")], marker: STOP };
    const { environment } = read.deps.paths;
    // The move leaves the mark that is there already, so only its own record says that it goes on.
    await recordWindowStop(read.deps, environment);
    const during = await read(down, data);
    expect(during.stopped).toBeUndefined();
    expect(during.lines[0]).toContain("The app: a move to another Cloudflare account holds it");
    await markWindow(read.deps, "endedAt");
    expect((await read(down, data)).stopped).toEqual({
      since: STOP.stoppedAt,
      servers: ["app", "data"],
    });
    await recordWindowStop(read.deps, "another");
    expect((await read(down, data)).stopped).toBeDefined();
    // A record that can't be read settles nothing.
    await rm(appProgressFile(read.deps.paths));
    await mkdir(appProgressFile(read.deps.paths));
    const unread = await read(down, data);
    expect(unread.stopped).toBeUndefined();
    expect(unread.lines.join("\n")).toContain("OpsCrew could not check that it is still so.");
  });

  it("reads the same on this computer", async () => {
    const deps = await createTestPhaseDeps();
    const read = (state: Server) =>
      appStoppedReport(deps, localPlan(), { services: { remote: servers({ localhost: state }) } });
    expect((await read({ containers: [container("app")], marker: STOP })).stopped).toEqual({
      since: STOP.stoppedAt,
      servers: ["app"],
    });
    const runs = await read({
      containers: [container("app", "running", "2026-12-12T11:00:00Z")],
      marker: STOP,
    });
    expect(runs.stopped).toBeUndefined();
    const other = await read({
      containers: [container("app")],
      marker: { ...STOP, runId: "other" },
    });
    expect(other.stopped).toBeUndefined();
    expect((await read({ containers: [container("app")] })).lines).toEqual([]);
  });
});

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
        stdout: cmd.includes("app-control.read")
          ? "===CONTAINERS===\n===END===\n"
          : cmd.includes(".stopped")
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

    const { status, stopped, lines } = await appStoppedReport(deps, plan, {
      services: { remote },
    });
    expect(stopped).toBeUndefined();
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
    let running = false;
    const client = {
      listStacks: async () => [{ id: 7, name: "opscrew-shop", status: 2, endpointId: 3 }],
      listContainers: async () => [
        { id: "c1", project: "opscrew-shop", service: "app", running, publishedPorts: [] },
      ],
      dockerInfo: async () => ({ cpus: 2, memoryBytes: 4_000_000_000 }),
      containerStats: async () => ({ cpuPercent: 0, memoryUsedBytes: 0, memoryLimitBytes: 0 }),
      containerInspect: async () => ({ restarts: 0, startedAt: undefined }),
    } as unknown as PortainerClient;

    const full = await componentStatusReport(deps, plan, {
      services: { portainer: { client: () => client } },
    });
    // No time of it from a Portainer.
    expect(full.stopped).toEqual({ servers: ["app"] });
    expect(full.lines.join("\n")).toContain(
      "The app: stopped (Portainer reports the stack stopped). Start it with `opscrew start`.",
    );
    expect(full.lines.join("\n")).toContain(
      "Site check: a failing site check is expected while the app is stopped, not a fault.",
    );

    // Somebody started its containers beside Portainer: it runs, whatever the stack says.
    running = true;
    const byHand = await componentStatusReport(deps, plan, {
      services: { portainer: { client: () => client } },
    });
    expect(byHand.stopped).toBeUndefined();
    expect(byHand.lines.join("\n")).not.toContain("The app: stopped");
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
