/**
 * `opscrew retarget` of an app with copies on other servers (feature 100, decision 11): its window
 * stops the app on its own server only, so the move refuses at its start and at its window, and a
 * move already in progress can still be aborted, or finished once its data was copied.
 */
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { selfHostedServices } from "../design/sizing";
import { networked } from "../network/__fixtures__/plans";
import { updateServerAddresses } from "../shared";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { HOST_KEY, type MoveHarness, moveHarness, OLD_IPV4 } from "../testing";
import { caught, crashAfter, moveOnDisk, run } from "./__fixtures__/assert";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";
import { cloudFacts, cloudHosts } from "./network.fakes";

const DATA_IP = "203.0.113.20";

/** `plan` with a copy of the web process, or of the worker `mailer`, on the server `data`. */
function withCopy(plan: DeployPlan, kind: "web" | "worker"): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, ...(kind === "web" ? { servers: ["data"] } : {}) },
    processes: {
      ...plan.processes,
      workers:
        kind === "worker"
          ? [{ name: "mailer", command: "node mailer.js", source: "user", servers: ["data"] }]
          : plan.processes.workers,
    },
  });
}

/** The live app with Postgres on its server and Valkey on the extra server `data`. */
async function splitHarness(change: (plan: DeployPlan) => DeployPlan = (plan) => plan) {
  const h = await moveHarness();
  const { network: _none, ...base } = h.plan;
  const cache = selfHostedServices({ postgres: false, redis: true })
    .filter((service) => service.name === "cache")
    .map((service) => ({ ...service, server: "data" }));
  const split = {
    ...base,
    services: [...base.services.filter((service) => service.name !== "cache"), ...cache],
    servers: [
      {
        name: "data",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cx23",
          backups: true,
        },
      },
    ],
  } as Omit<DeployPlan, "network">;
  const { plan, privateKeys } = networked(split);
  await writeArtifact("plan", h.paths.files.plan, change(plan));
  await recordGeneratedEntries(h.deps, "network", privateKeys);
  await updateServerAddresses(h.paths, (current) => ({
    ...current,
    servers: { data: { ipv4: DATA_IP } },
  }));
  await appendFile(h.paths.files.knownHosts, `${DATA_IP} ${HOST_KEY}\n`);
  const key = (name: string) => plan.network?.members.find((m) => m.name === name)?.publicKey;
  h.services.serverHost = cloudHosts({
    [OLD_IPV4]: cloudFacts({ publicKey: key("app") }),
    [DATA_IP]: cloudFacts({ publicKey: key("data") }),
  }).adapter;
  return h;
}

/** `plan` with the scheduled check on. */
const checked = (plan: DeployPlan): DeployPlan => ({
  ...plan,
  observability: { ...plan.observability, check: { enabled: true } },
});

/** Adds the copies to the plan on disk, as an edit or an older OpsCrew left it. */
async function addCopies(h: MoveHarness): Promise<void> {
  const plan = await readArtifact("plan", h.paths.files.plan);
  await writeArtifact("plan", h.paths.files.plan, withCopy(plan, "web"));
}

/** Runs the app's web process on the server `data`. */
function runCopy(h: MoveHarness): string {
  const id = "c0".padEnd(64, "0");
  h.hosts.docker(DATA_IP).containers.set(id, {
    id,
    name: "shop-app-1",
    image: "ghcr.io/acme/shop@sha256:1",
    cmd: [],
    env: [],
    labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "app" },
    binds: [],
    mounts: [],
    state: "running",
    exitCode: 0,
    stdout: "",
    stderr: "",
  });
  return id;
}

const WHY =
  "shop also runs on server data, and a move to another server stops the app on its own server only: the copies there would keep writing while the data is copied, and those writes would be lost. Nothing was changed.";
/** The same once the move is in progress. */
const STOPPED = WHY.replace(
  "Nothing was changed.",
  "OpsCrew takes the move no further, and the app keeps running on the old server on Hetzner Cloud.",
);
const SCALE_BACK =
  "cale back to one server: in opscrew/plan.yaml, remove app.servers, each worker's servers, scaling.autoscale and scaling.workerAutoscale, and take each server that then runs nothing out of servers. Run `opscrew design`, then `opscrew provision`, merge its pull request and wait for the deploy to succeed. Then run `opscrew retarget --to <target>` again; add the copies back after the move.";

describe.skipIf(!findExecutable("git"))("opscrew retarget with copies on other servers", () => {
  it.each(["web", "worker"] as const)(
    "refuses with a %s copy before any connection or change",
    async (kind) => {
      const h = await splitHarness((plan) => withCopy(plan, kind));
      const mark = h.events.length;
      const error = await caught(run(h));
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: WHY,
        hint: `S${SCALE_BACK}`,
      });
      expect(h.events.slice(mark)).toEqual([]);
      expect(h.handler.requests).toEqual([]);
      expect(await moveOnDisk(h)).toBeUndefined();
    },
  );

  it("a move in progress goes no further, and an abort undoes it", async () => {
    const h = await splitHarness();
    crashAfter(h, "deployed");
    await expect(run(h)).rejects.toThrow("interrupted");
    await addCopies(h);
    const error = await caught(run(h));
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: STOPPED,
      hint: `Run \`opscrew retarget --abort\` first (\`opscrew provision\` waits for the move in progress), then s${SCALE_BACK.replace("<target>", "digitalocean")}`,
    });
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect((await moveOnDisk(h))?.step).toBe("deployed");
    expect(await abortRetarget(h.deps, { services: h.services, confirm: h.confirm })).toMatchObject(
      { step: "aborted", done: true },
    );
  });

  it("an interrupted window starts the old app again before it refuses", async () => {
    const h = await splitHarness();
    crashAfter(h, "deployed");
    await expect(run(h)).rejects.toThrow("interrupted");
    await addCopies(h);
    const plan = await readArtifact("plan", h.paths.files.plan);
    if (plan.retarget === undefined) throw new Error("the move is recorded");
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      retarget: { ...plan.retarget, oldAppStoppedAt: "2026-10-11T12:00:00.000Z" },
    });
    h.hosts.host(OLD_IPV4).app = false;
    expect((await caught(run(h))).message).toBe(STOPPED);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();
  });

  it("a move whose data was copied can still switch, with a warning about the copies' writes", async () => {
    const h = await splitHarness();
    crashAfter(h, "migrated");
    await expect(run(h)).rejects.toThrow("interrupted");
    await addCopies(h);
    expect(await run(h)).toMatchObject({ step: "switched" });
    expect(h.reporter.text()).toContain(
      "If shop also ran on server data while the app's data was copied, what those copies wrote during the maintenance window may be missing on",
    );
  });

  it("refuses the window while a copy the plan no longer has still runs, then goes on", async () => {
    const h = await splitHarness();
    const id = runCopy(h);
    const error = await caught(run(h));
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("shop still runs on other servers (app on server data)."),
      hint: expect.stringContaining("Then run `opscrew retarget` again."),
    });
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect(await moveOnDisk(h)).toMatchObject({ step: "deployed" });
    expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();

    h.hosts.docker(DATA_IP).containers.delete(id);
    expect(await run(h)).toMatchObject({ step: "switched" });
  });

  it("gives the scheduled check every server, as provision does", async () => {
    const h = await splitHarness((plan) => ({
      ...plan,
      observability: { ...plan.observability, check: { enabled: true } },
    }));
    const servers = () =>
      JSON.parse(h.github.secrets.get("OPSCREW_CHECK_SERVER") ?? "[]") as unknown[];
    const data = { id: "data", host: DATA_IP, port: 22, user: "deploy" };
    crashAfter(h, "deployed");
    await expect(run(h)).rejects.toThrow("interrupted");
    expect(servers()).toEqual([
      expect.objectContaining({ id: "app", host: h.newServer.ipv4 }),
      expect.objectContaining(data),
    ]);
    await abortRetarget(h.deps, { services: h.services, confirm: h.confirm });
    expect(servers()).toEqual([
      expect.objectContaining({ id: "app", host: OLD_IPV4 }),
      expect.objectContaining(data),
    ]);
  });

  it.each([
    [1, "OpsCrew could not see what of shop runs on server data"],
    [255, "OpsCrew could not reach server data over SSH"],
  ])("does not start the window when server data answers with exit code %i", async (code, says) => {
    const h = await splitHarness();
    h.hosts.fail = (ip, op) =>
      ip === DATA_IP && op === "services up?"
        ? { exitCode: code, stdout: "", stderr: "" }
        : undefined;
    const error = await caught(run(h));
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining(says),
      hint: expect.stringContaining("run `opscrew retarget` again."),
    });
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();

    h.hosts.fail = undefined;
    expect(await run(h)).toMatchObject({ step: "switched" });
  });

  it("names the environment in its commands when the app has several", async () => {
    const h = await splitHarness();
    crashAfter(h, "deployed");
    await expect(run(h)).rejects.toThrow("interrupted");
    await addCopies(h);
    const staging = join(h.paths.artefactsDir, "environments", "staging");
    await mkdir(staging, { recursive: true });
    // JSON is YAML too.
    const other = JSON.stringify({ ...h.plan, environment: { name: "staging" } });
    await writeFile(join(staging, "plan.yaml"), other);
    const { hint } = await caught(run(h));
    expect(hint).toContain(
      "Run `opscrew retarget --abort --env prod` first (`opscrew provision --env prod` waits for the move in progress)",
    );
    expect(hint).toContain("Then run `opscrew retarget --to digitalocean --env prod` again;");
  });

  it("names the target the user gave in the command to run again", async () => {
    const h = await splitHarness((plan) => withCopy(plan, "web"));
    const { hint } = await caught(run(h, { to: "digitalocean" }));
    expect(hint).toContain("Then run `opscrew retarget --to digitalocean` again;");
  });

  it.each(["cloud", "own"] as const)(
    "refuses before any connection while a removed %s server is not taken down yet",
    async (kind) => {
      const h = await splitHarness();
      await updateServerAddresses(h.paths, (current) => ({
        ...current,
        ...(kind === "cloud"
          ? { servers: { ...current.servers, "web-2": { ipv4: "203.0.113.40" } } }
          : {
              ownServers: {
                "web-2": { host: "203.0.113.40", port: 22, user: "admin", agent: true },
              },
            }),
      }));
      const mark = h.events.length;
      expect(await caught(run(h, { to: "digitalocean" }))).toMatchObject({
        code: "PHASE_PRECONDITION",
        message:
          "opscrew/plan.yaml no longer lists server web-2, but OpsCrew has not taken shop off there yet: what still runs there would keep writing while the data is copied, and those writes would be lost. Nothing was changed.",
        hint: expect.stringMatching(
          kind === "own"
            ? /^Run `opscrew provision`: .+ again\. If server web-2 no longer exists, .+ `opscrew provision --server-lost web-2` /
            : /^Run `opscrew provision`: it takes the app off server web-2\. Then run `opscrew retarget --to digitalocean` again\.$/,
        ),
      });
      expect(h.events.slice(mark)).toEqual([]);
      expect(await moveOnDisk(h)).toBeUndefined();
    },
  );

  it("a server taken out during the move stops the window, with the abort first", async () => {
    const h = await splitHarness();
    crashAfter(h, "deployed");
    await expect(run(h)).rejects.toThrow("interrupted");
    await updateServerAddresses(h.paths, (current) => ({
      ...current,
      servers: { ...current.servers, "web-2": { ipv4: "203.0.113.40" } },
    }));
    const { hint } = await caught(run(h));
    expect(hint).toBe(
      "Run `opscrew retarget --abort` first, then `opscrew provision`: it takes the app off server web-2. Then run `opscrew retarget --to digitalocean` again.",
    );
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
  });

  it("looks again once the deploys are paused: one that ended since may have started a copy", async () => {
    const h = await splitHarness();
    let looks = 0;
    h.hosts.fail = (ip, op) =>
      ip === DATA_IP && op === "services up?" && ++looks === 2
        ? { exitCode: 0, stdout: "app|\n", stderr: "" }
        : undefined;
    expect((await caught(run(h))).message).toContain(
      "shop still runs on other servers (app on server data).",
    );
    expect(looks).toBe(2);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();
    expect(h.github.variables.get("OPSCREW_DEPLOY_PAUSED")).toBeUndefined();
    expect(await run(h)).toMatchObject({ step: "switched" });
  });

  it("leaves the scheduled check on when a copy started since stops the window before it opens", async () => {
    const h = await splitHarness(checked);
    let looks = 0;
    h.hosts.fail = (ip, op) =>
      ip === DATA_IP && op === "services up?" && ++looks === 2
        ? { exitCode: 0, stdout: "app|\n", stderr: "" }
        : undefined;
    expect((await caught(run(h))).message).toContain("shop still runs on other servers");
    expect(looks).toBe(2);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect(h.github.variables.has("OPSCREW_CHECK_PAUSED")).toBe(false);
    expect(await run(h)).toMatchObject({ step: "switched" });
    expect(h.github.variables.has("OPSCREW_CHECK_PAUSED")).toBe(true);
  });

  it("says after a rollback that the scheduled check stays paused, and until when", async () => {
    const h = await splitHarness(checked);
    let looks = 0;
    h.hosts.fail = (ip, op) =>
      ip === DATA_IP && op === "services up?" && ++looks === 3
        ? { exitCode: 0, stdout: "app|\n", stderr: "" }
        : undefined;
    const { message } = await caught(run(h));
    expect(message).toMatch(
      /runs again with its data unchanged\. The scheduled check stays paused until `opscrew retarget --finish` or `opscrew retarget --abort`\.$/,
    );
    expect(h.github.variables.has("OPSCREW_CHECK_PAUSED")).toBe(true);
    // The next window finds it paused.
    expect(await run(h)).toMatchObject({ step: "switched" });
  });

  it("goes back to the old side when a copy was started again while the data was copied", async () => {
    const h = await splitHarness();
    let looks = 0;
    h.hosts.fail = (ip, op) =>
      ip === DATA_IP && op === "services up?" && ++looks === 3
        ? { exitCode: 0, stdout: "app|\n", stderr: "" }
        : undefined;
    const error = await caught(run(h));
    expect(error.message).toContain(
      "The maintenance window failed: shop started again on other servers during the window (app on server data), so what it wrote there may be missing from the copy. The app on the old server on Hetzner Cloud runs again with its data unchanged, and nothing else changed.",
    );
    expect(looks).toBe(3);
    const steps = h.events.flatMap((e) =>
      e.type === "remote" && e.host === OLD_IPV4 ? [e.op] : [],
    );
    expect(steps.indexOf("start app", steps.indexOf("stop app"))).toBeGreaterThan(0);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect(await moveOnDisk(h)).toMatchObject({ step: "deployed" });
    expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeUndefined();
    expect(await run(h)).toMatchObject({ step: "switched" });
  });

  it("warns at --finish, before the old side goes, that the copies' writes may be missing", async () => {
    const h = await splitHarness();
    await run(h);
    await addCopies(h);
    let said = "";
    const result = await finishRetarget(h.deps, {
      services: h.services,
      confirm: async (preview) => {
        said = h.reporter.text();
        return h.confirm(preview);
      },
    });
    expect(result).toMatchObject({ step: "finished" });
    expect(said).toContain("If shop also ran on server data while the app's data was copied");
    expect(said).toContain("still has it until this finish removes it");
  });
});
