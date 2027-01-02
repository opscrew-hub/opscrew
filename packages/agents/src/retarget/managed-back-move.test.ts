import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import { findExecutable } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnServer } from "../shared";
import { APP, DOMAIN, ED25519_FINGERPRINT } from "../testing";
import { caught, crashOn, everythingPrinted, run } from "./__fixtures__/assert";
import { CLOUD_ADDRESS, CLOUDS, planOf, visits } from "./__fixtures__/cloud";
import { type BackHarness, type BackHarnessOptions, backHarness } from "./__fixtures__/cloud-back";
import { abortRetarget, finishRetarget } from "./index";
import { movingDeps } from "./managed-side";
import type { RetargetOptions, RetargetResult } from "./types";

const DATA = "orders before the move";

const finish = (h: BackHarness, options: RetargetOptions = {}) =>
  finishRetarget(h.deps, { services: h.services, confirm: h.confirm, ...options });

const abort = (h: BackHarness, options: RetargetOptions = {}) => {
  h.undoing.on = true;
  return abortRetarget(h.deps, { services: h.services, confirm: h.confirm, ...options }).finally(
    () => {
      h.undoing.on = false;
    },
  );
};

/** A move whose new server is made and whose workflow is merged: the window is next. */
async function ready(options: BackHarnessOptions = {}): Promise<BackHarness> {
  const h = await backHarness(options);
  expect(await run(h, { to: h.to })).toMatchObject({ step: "created", done: false });
  await h.merge();
  return h;
}

async function switched(options: BackHarnessOptions = {}): Promise<BackHarness> {
  const h = await ready(options);
  expect(await run(h)).toMatchObject({ step: "switched", done: true });
  return h;
}

const atServer = (h: BackHarness, where = "") => {
  expect([h.host().app, h.runs.web], where).toEqual([true, 0]);
  expect(h.host().db, where).toContain(DATA);
  expect(visits(h).sort(), where).toEqual([
    `A ${h.server.ipv4}`,
    ...(h.server.ipv6 === undefined ? [] : [expect.stringMatching(/^AAAA /)]),
  ]);
};

const atCloud = (h: BackHarness, where = "") => {
  expect([h.host().app, h.runs.web, h.infra.up], where).toEqual([false, 1, true]);
  expect(h.data.app, where).toBe(DATA);
  expect(visits(h), where).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
};

const revive = (h: BackHarness) =>
  Object.assign(h.kill, {
    at: Number.POSITIVE_INFINITY,
    on: undefined,
    after: false,
    dead: false,
  });

/** Whether a run is killed right after change `i`; also before it, where the app stops or starts. */
const cutsOf = (i: number, change: string) =>
  i === 0 || /App$|app$|^Cloudflare/.test(change) ? [false, true] : [true];

describe.skipIf(!findExecutable("git"))("a move from AWS to a server (feature 104)", () => {
  it("makes the server, fills it in the window, switches the domain and finishes", async () => {
    const h = await backHarness();
    const first = await run(h, { to: h.to });
    expect(first).toMatchObject({ step: "created", done: false });
    // The app at the cloud serves until the window, which comes after the workflow's merge.
    expect(h.runs.web).toBe(1);
    expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
    expect((await planOf(h)).retarget?.from.plan).toEqual(h.plan);
    await h.merge();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    atServer(h);
    // Once as a trial, once in the window; no dump stays anywhere.
    expect(h.jobs.filter((job) => job.startsWith("dump"))).toEqual([
      "dump move-trial",
      "dump move-window",
    ]);
    expect([...h.bucket.keys()]).toEqual([]);
    const stop = h.kill.seen.indexOf("stopApp");
    expect(stop).toBeGreaterThan(h.kill.seen.indexOf("runDataTask dump"));
    expect(stop).toBeLessThan(h.kill.seen.lastIndexOf("runDataTask dump"));
    expect(h.clashes).toEqual([]);
    // Run again it only sees to it that the server's proxy runs, and the app at the cloud doesn't.
    const seen = h.kill.seen.length;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.kill.seen.slice(seen)).toEqual(["docker compose up -d caddy", "stopApp"]);

    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
    atServer(h);
    expect(h.infra.up).toBe(false);
    expect(h.imported.filter((one) => /\.(a|aaaa)\[0\]$/.test(one)).length).toBeGreaterThan(0);
    const plan = await planOf(h);
    expect(plan.retarget).toBeUndefined();
    expect(plan.target).toMatchObject({ provider: h.to, mode: "vps-compose" });
    expect(plan.infra.dir).toBe(h.plan.infra.dir);
    // Every secret stays out of what it printed.
    expect(everythingPrinted(h)).not.toContain("https://bucket.example/");
  });

  it("aborts before the window and after the switch", async () => {
    const early = await ready();
    expect(await abort(early)).toMatchObject({ step: "aborted", done: true });
    atCloud(early);
    expect(await planOf(early)).toMatchObject({ target: early.plan.target });
    expect((await planOf(early)).retarget).toBeUndefined();
    expect(early.undo.applied.map(({ kind }) => kind)).toContain("destroy");

    const late = await switched();
    expect(await abort(late)).toMatchObject({ step: "aborted", done: true });
    atCloud(late);
    const asked = late.handler.requests.find(({ title }) => title.startsWith("Go back to"));
    expect(asked).toMatchObject({ kind: "cloudflare-apply", confirmPhrase: APP });
    expect(asked?.details).toContain("is lost with that");
    expect(late.clashes).toEqual([]);
  });

  it("keeps the app on the server when the one at the cloud doesn't come up again", async () => {
    const h = await switched({ files: { "a.png": "one" } });
    h.app.deployed = false;
    const error = await caught(abort(h));
    expect(error.message).toContain(
      "didn't answer its health check within 5 minutes. The app runs",
    );
    expect((await planOf(h)).retarget).toMatchObject({ step: "switched" });
    expect((await planOf(h)).retarget?.abort).toBeUndefined();
    atServer(h);
    expect(h.undo.applied).toEqual([]);
    // The move can still end either way.
    h.app.deployed = true;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    h.versions.length = 0;
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });

    // The same after a cut, when the user then declines the way back.
    const cut = await switched();
    Object.assign(cut.kill, { on: "startApp", after: true });
    const { answer } = cut.handler;
    // The user doesn't say that the app there is off: it runs.
    cut.handler.answer = (request) => !request.title.startsWith("Run shop on ") && answer(request);
    await abort(cut).catch(() => undefined);
    revive(cut);
    cut.handler.answer = (request) => !request.title.startsWith("Go back to") && answer(request);
    expect((await caught(abort(cut))).message).toContain("was not approved. The app runs");
    atServer(cut);
    cut.handler.answer = answer;
    expect(await abort(cut)).toMatchObject({ step: "aborted", done: true });
    atCloud(cut);
    expect(cut.clashes).toEqual([]);
  });

  it("starts the app at the cloud again when Cloudflare fails right after the window", async () => {
    const h = await ready();
    const { answer } = h.handler;
    h.handler.answer = (request) => {
      if (request.title.includes("Maintenance window")) h.lost.reads = true;
      return answer(request);
    };
    expect((await caught(run(h))).message).toContain("The switch failed");
    h.lost.reads = false;
    atCloud(h);
    h.handler.answer = answer;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    atServer(h);
  });

  it.each([
    ["--finish", finish, "finished"],
    ["--abort", abort, "aborted"],
  ] as const)("does the last steps of %s after a cut that ended the move", async (_, act, step) => {
    const h = await switched();
    crashOn(h, `retarget ${step}`);
    await expect(act(h)).rejects.toThrow("interrupted");
    expect((await planOf(h)).retarget).toBeUndefined();
    const result = await act(h);
    expect(result).toMatchObject({ step, done: true });
    expect(result.next.join("\n")).toContain("so the repository describes the deployment");
    // Once: then no move is there any more.
    expect((await caught(act(h))).message).toContain("No move is in progress");
  });

  it("brings AWS's own www record back after a declined --finish, and deletes it in no abort", async () => {
    const h = await ready();
    const name = `www.${DOMAIN}`;
    const records = () =>
      h.zone.records.filter((one) => one.name === name).map(({ content }) => content);
    const plan = await planOf(h);
    await writeArtifact("plan", h.paths.files.plan, { ...plan, dns: { ...plan.dns, www: true } });
    const own = { name, proxied: false, comment: OPSCREW_MANAGED_COMMENT };
    h.accounts.addRecord(h.zone, { ...own, type: "CNAME", content: CLOUD_ADDRESS });
    // The server's files change with it: another pull request.
    expect(await run(h)).toMatchObject({ step: "created", done: false });
    await h.merge();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(records()).toEqual([DOMAIN]);
    // The declined run took the server's records into the server's infrastructure state.
    const { answer } = h.handler;
    h.handler.answer = (request) =>
      request.title.startsWith("Destroy AWS")
        ? false
        : typeof answer === "function"
          ? answer(request)
          : true;
    await caught(finish(h));
    h.handler.answer = answer;
    expect(h.imported.join()).toContain("www[0]");
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(records()).toEqual([CLOUD_ADDRESS]);
    atCloud(h);
  });

  it("leaves no copy of the database on the user's own server after --abort", async () => {
    const h = await ready();
    crashOn(h, "load db");
    await expect(run(h)).rejects.toThrow("interrupted");
    // What a killed run leaves there.
    const { volumes } = h.hosts.docker(h.server.ipv4);
    const name = `opscrew-move-dump-${APP}`;
    volumes.set(name, { labels: {}, files: new Map() });
    const plan = await planOf(h);
    const own = { mode: "vps-compose", arch: "amd64", access: "public", edge: "caddy" } as const;
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      target: { provider: "own", ...own },
    });
    await recordOwnServer(movingDeps(h.deps).paths, {
      host: h.server.ipv4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      hostKey: ED25519_FINGERPRINT,
    });
    const said = await abort(h).then(() => "", String);
    expect([...volumes.keys()], said).not.toContain(name);
  });

  it("goes on, once begun, when app.single is set", async () => {
    const h = await ready();
    const plan = await planOf(h);
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      app: { ...plan.app, single: true },
      deploy: { ...plan.deploy, strategy: "recreate" },
    });
    // The server's files change with it: another pull request.
    expect(await run(h)).toMatchObject({ step: "created", done: false });
    await h.merge();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    atServer(h);
  });

  it("runs the release command once, in the window", async () => {
    const h = await switched({ release: true });
    expect(h.host().db).toBe(`${DATA} (migrated)`);
  });

  it("starts the app at the cloud again when the window fails, and repeats it", async () => {
    const h = await ready();
    crashOn(h, "load db");
    await expect(run(h)).rejects.toThrow("interrupted");
    // That was the trial: nothing had stopped.
    expect(h.kill.seen).not.toContain("stopApp");
    h.fail.job = (job, name) => (job === "dump" && name === "move-window" ? "server" : undefined);
    expect((await caught(run(h))).message).toContain("The maintenance window failed");
    atCloud(h);
    h.fail.job = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    atServer(h);
    expect(h.clashes).toEqual([]);
  });

  it.each(["goes on", "is aborted"])(
    "starts it first after a kill in the window, when the move %s",
    async (then) => {
      const h = await ready();
      Object.assign(h.kill, { on: "stopApp", after: true });
      await run(h).catch(() => undefined);
      expect(h.kill.dead).toBe(true);
      expect(h.runs.web).toBe(0);
      revive(h);
      const seen = h.kill.seen.length;
      const result = then === "goes on" ? await run(h) : await abort(h);
      expect(result).toMatchObject({ done: true });
      // At once: nothing has started the app on the server yet.
      expect(h.kill.seen[seen]).toBe("startApp");
      if (then === "goes on") atServer(h);
      else atCloud(h);
      expect(h.clashes).toEqual([]);
    },
  );

  // In two parts: together they come close to the time limit on GitHub's runners.
  it.each([0, 1])(
    "goes on or back from every cut of the window and the switch, part %i",
    {
      timeout: 240_000,
    },
    async (part) => {
      const whole = await ready();
      whole.kill.seen.length = 0;
      expect(await run(whole)).toMatchObject({ done: true });
      const changes = [...whole.kill.seen];
      expect(changes).toContain("stopApp");
      for (const [i, change] of changes.entries()) {
        if (i % 2 !== part) continue;
        for (const after of cutsOf(i, change)) {
          const back = (i + Number(after)) % 2 === 0;
          const where = `cut ${after ? "after" : "before"} ${change} (${i + 1} of ${changes.length}), then ${back ? "--abort" : "again"}`;
          const h = await ready();
          h.kill.seen.length = 0;
          Object.assign(h.kill, { at: i + 1, after });
          await run(h).catch(() => undefined);
          expect(h.kill.dead, where).toBe(true);
          revive(h);
          const result = await (back ? abort(h) : run(h)).catch((e: Error) => e.message);
          expect(result, where).toMatchObject({ done: true });
          expect(h.clashes, where).toEqual([]);
          if (back) atCloud(h, where);
          else atServer(h, where);
        }
      }
    },
  );

  it("ends from every cut of --abort and --finish", { timeout: 240_000 }, async () => {
    for (const [act, ended] of [
      [abort, atCloud],
      [finish, atServer],
    ] as const) {
      const whole = await switched();
      whole.kill.seen.length = 0;
      expect(await act(whole)).toMatchObject({ done: true });
      const changes = [...whole.kill.seen];
      expect(changes.length).toBeGreaterThan(1);
      for (const [i, change] of changes.entries()) {
        for (const after of cutsOf(i, change)) {
          const where = `${act.name} cut ${after ? "after" : "before"} ${change} (${i + 1} of ${changes.length})`;
          const h = await switched();
          h.kill.seen.length = 0;
          Object.assign(h.kill, { at: i + 1, after });
          const first = await act(h).catch(() => undefined);
          expect(h.kill.dead, where).toBe(true);
          revive(h);
          const result = first?.done === true ? first : await act(h).catch((e: Error) => e.message);
          expect(result, where).toMatchObject({ done: true });
          expect(h.clashes, where).toEqual([]);
          ended(h, where);
        }
      }
    }
  });

  it("copies the files, the changed ones again in the window", async () => {
    const h = await ready({ files: { "a.png": "one", "b.png": "two" } });
    const { openDump } = h.cloud;
    let dumps = 0;
    // The app writes a file and deletes one between the copy before the window and its stop.
    const { answer } = h.handler;
    h.handler.answer = (request) => {
      if (request.title.includes("Maintenance window")) {
        dumps += 1;
        h.put("c.png", "three");
        const gone = h.versions.find(({ name }) => name === "b.png");
        if (gone !== undefined) Object.assign(gone, { current: false });
      }
      return answer(request);
    };
    expect(openDump).toBeDefined();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(dumps).toBe(1);
    expect(Object.fromEntries(h.newBucket)).toEqual({ "a.png": "one", "c.png": "three" });
    expect(everythingPrinted(h)).not.toContain("https://files.example/");

    // A file that only the cloud has stops the end; the ones that were copied may stay there.
    h.put("d.png", "four");
    expect((await caught(finish(h))).message).toContain(
      "1 file in the app's bucket on AWS changed after the move copied it, so it is only there: d.png",
    );
    for (const one of h.versions) if (one.name === "d.png") Object.assign(one, { current: false });
    expect(h.infra.up).toBe(true);
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
    expect(h.infra.up).toBe(false);
  });

  it("says before a way back that the cloud's bucket was emptied", async () => {
    const files = { "a.png": "one", "b.png": "two" };
    const h = await switched({ files });
    h.versions.splice(0, 1);
    const { answer } = h.handler;
    h.handler.answer = (request) => !request.title.includes("without 1 file") && answer(request);
    const seen = h.kill.seen.length;
    expect((await caught(abort(h))).message).toContain("Nothing was changed");
    expect(h.kill.seen.slice(seen)).toEqual([]);
    const asked = h.handler.requests.find(({ title }) => title.includes("without 1 file"));
    expect(asked).toMatchObject({ confirmPhrase: APP });
    expect(asked?.details).toContain("in the new bucket");
    atServer(h);
    // A script stops there.
    h.deps.interactive = false;
    expect((await caught(abort(h))).message).toContain("1 file that the move copied is no longer");
    h.deps.interactive = true;
    h.handler.answer = answer;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    atCloud(h);
  });

  it("goes by hashes alone in a script, and by the user's own DNS", async () => {
    const h = await backHarness({ dns: "other", interactive: false });
    const go = async (
      act: (h: BackHarness, options: RetargetOptions) => Promise<RetargetResult>,
      options: RetargetOptions = {},
    ) => {
      h.cli.approve = undefined;
      h.cli.confirm = APP;
      h.cli.allowDowntime = options.allowDowntime;
      let result = await act(h, options);
      for (let i = 0; i < 6 && result.pendingPlanHash !== undefined; i += 1) {
        h.cli.approve = result.pendingPlanHash;
        result = await act(h, { ...options, approvePlanHash: result.pendingPlanHash });
      }
      return result;
    };
    expect(await go(run, { to: h.to })).toMatchObject({ step: "created", done: false });
    await h.merge();
    const window = await go(run);
    expect(window.next.join("\n")).toContain("--allow-downtime");
    expect(h.runs.web).toBe(1);
    const waits = await go(run, { allowDowntime: true });
    expect(waits).toMatchObject({ step: "migrated", done: false });
    expect(waits.next.join("\n")).toContain(h.server.ipv4);
    expect([h.host().app, h.runs.web]).toEqual([true, 0]);
    h.byHand.moved = false;
    expect(await go(run, { dnsSwitched: true })).toMatchObject({ step: "switched", done: true });
    // Back again: it waits for the user's own record.
    const back = await go(abort);
    expect(back.done).toBe(false);
    expect(back.next.join("\n")).toContain(`CNAME ${DOMAIN}`);
    expect([h.host().app, h.runs.web]).toEqual([false, 1]);
    h.byHand.moved = true;
    expect(await go(abort)).toMatchObject({ step: "aborted", done: true });
    expect(h.infra.up).toBe(true);
    expect(h.clashes).toEqual([]);
  });

  it.each([
    ["postgres", "gcp"],
    ["mysql", "gcp"],
    ["postgres", "azure"],
    ["mysql", "azure"],
  ] as const)("moves an app with %s from %s", async (kind, cloud) => {
    const h = await ready({ cloud, kind });
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([h.host().app, h.runs.web]).toEqual([true, 0]);
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect([h.host().app, h.runs.web, h.infra.up]).toEqual([false, 1, true]);
    expect(visits(h)).toEqual([`${CLOUDS[cloud].record} ${CLOUDS[cloud].address}`]);
    expect(h.clashes).toEqual([]);

    const ends = await switched({ cloud, kind });
    expect(await finish(ends)).toMatchObject({ step: "finished", done: true });
    expect(ends.infra.up).toBe(false);
    expect((await planOf(ends)).target).toMatchObject({ provider: ends.to });
  });

  it("moves MySQL too", async () => {
    const h = await switched({ kind: "mysql" });
    expect([h.host().app, h.runs.web]).toEqual([true, 0]);
    const held = h.hosts.docker(h.server.ipv4).folders.get(`/srv/data/${APP}/mysql`)?.files;
    expect([...(held?.keys() ?? [])]).toContain("app/orders.ibd");
    expect(h.clashes).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("workers and scheduled jobs on the way back (110)", () => {
  const beside = (h: BackHarness) => ({
    server: h.host().beside === true,
    cloud: h.besideWorks(),
  });
  const none = { workers: { mailer: 0 }, jobs: { cron: 0 } };
  const every = { workers: { mailer: 2 }, jobs: { cron: 1 } };

  it.each(["aws", "azure", "gcp"] as const)(
    "stop at the cloud before the last copy and start on the server after the switch: %s",
    async (cloud) => {
      const h = await ready({ cloud, beside: true });
      const from = h.kill.seen.length;
      const plan = await planOf(h);
      // As the user has them in the plan: two copies, and a job that nothing in the code names.
      expect(plan.processes.workers).toMatchObject([{ name: "mailer", count: 2 }]);
      expect(plan.processes.cron).toMatchObject([{ name: "cron", command: "node cron.js" }]);
      expect(h.runs).toEqual({ web: 1, ...every });
      expect(beside(h)).toEqual({ server: false, cloud: true });
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(h.runs).toEqual({ web: 0, ...none });
      expect(beside(h)).toEqual({ server: true, cloud: false });
      const seen = h.kill.seen.slice(from);
      const at = (change: string) => seen.findIndex((one) => one.startsWith(change));
      expect(at("stopApp")).toBeGreaterThan(-1);
      expect(at("stopApp")).toBeLessThan(seen.lastIndexOf("runDataTask dump"));
      expect(at("Cloudflare")).toBeGreaterThan(at("stopApp"));
      expect(at("docker compose up -d mailer cron")).toBeGreaterThan(at("Cloudflare"));
      const window = h.handler.requests.find(({ title }) => title.startsWith("Maintenance"));
      expect(window?.details).toMatch(/Stop the app and mailer and cron on /);
      expect(window?.details).toContain("OpsCrew starts mailer and cron on");
      expect(h.clashes).toEqual([]);

      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      expect(h.runs).toEqual({ web: 1, ...every });
      expect(h.clashes).toEqual([]);
    },
  );

  it.each(["is aborted", "goes on"])(
    "did nothing yet when a run is cut before the switch and the move %s",
    async (then) => {
      const h = await ready({ beside: true });
      Object.assign(h.kill, { on: "Cloudflare", after: false });
      await run(h).catch(() => undefined);
      expect(h.kill.dead).toBe(true);
      expect((await planOf(h)).retarget?.step).toBe("migrated");
      // The app on the server waits for visitors, and its workers for the switch.
      expect(h.host().app).toBe(true);
      expect(beside(h)).toEqual({ server: false, cloud: false });
      revive(h);
      if (then === "goes on") {
        expect(await run(h)).toMatchObject({ step: "switched", done: true });
        expect(beside(h)).toEqual({ server: true, cloud: false });
        return;
      }
      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      atCloud(h);
      expect(h.runs).toEqual({ web: 1, ...every });
      expect(h.kill.seen).not.toContain("docker compose up -d mailer cron");
      expect(h.clashes).toEqual([]);
    },
  );

  it("never work on the data before the switch, so a cut run goes back without loss", {
    timeout: 240_000,
  }, async () => {
    const whole = await ready({ beside: true });
    const from = whole.kill.seen.length;
    expect(await run(whole)).toMatchObject({ step: "switched", done: true });
    const seen = whole.kill.seen.slice(from);
    const copied = seen.lastIndexOf("runDataTask dump");
    const written = seen.findIndex((change) => change.startsWith("Cloudflare"));
    expect(copied).toBeGreaterThanOrEqual(0);
    expect(written).toBeGreaterThan(copied);
    for (let i = copied; i <= written; i++) {
      for (const after of i === written ? [false] : [false, true]) {
        const where = `cut ${after ? "after" : "before"} ${seen[i]} (${i + 1})`;
        const h = await ready({ beside: true });
        Object.assign(h.kill, { at: h.kill.seen.length + i + 1, after });
        await run(h).catch(() => undefined);
        expect(h.kill.dead, where).toBe(true);
        expect(beside(h), where).toEqual({ server: false, cloud: false });
        revive(h);
        const asked = h.handler.requests.length;
        expect(await abort(h), where).toMatchObject({ step: "aborted", done: true });
        atCloud(h, where);
        expect(h.runs, where).toEqual({ web: 1, ...every });
        const phrases = h.handler.requests.slice(asked).map((one) => one.confirmPhrase ?? "");
        expect(
          phrases.filter((phrase) => phrase.startsWith("lose")),
          where,
        ).toEqual([]);
        expect(h.clashes, where).toEqual([]);
      }
    }
  });

  it("start in the next run when the first one ended right after the switch", async () => {
    const h = await ready({ beside: true });
    Object.assign(h.kill, { on: "docker compose up -d mailer cron", after: false });
    await run(h).catch(() => undefined);
    expect(h.kill.dead).toBe(true);
    expect((await planOf(h)).retarget?.step).toBe("switched");
    expect(beside(h)).toEqual({ server: false, cloud: false });
    revive(h);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(beside(h)).toEqual({ server: true, cloud: false });
  });

  it("wait without data to copy too, until the app at the cloud is stopped", async () => {
    const h = await ready({ beside: true, postgres: false });
    h.fail.stop = true;
    // Only the user could say that the app there is off, and they don't.
    const { answer } = h.handler;
    h.handler.answer = (request) =>
      !request.title.includes(", without the app on AWS") && answer(request);
    const error = await caught(run(h));
    expect(h.host().app).toBe(true);
    expect(beside(h)).toEqual({ server: false, cloud: true });
    expect(error.message).toContain("didn't confirm that the app on AWS is off");
    expect(error.message).toMatch(/still runs on .*, without mailer and cron\./);
    h.fail.stop = undefined;
    h.handler.answer = answer;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(beside(h)).toEqual({ server: true, cloud: false });
    expect(h.clashes).toEqual([]);
  });

  it.each(["goes on", "is aborted"])(
    "never run beside the cloud's app without data to copy, whatever cuts a move that %s",
    { timeout: 300_000 },
    async (then) => {
      const without = { beside: true, postgres: false } as const;
      const whole = await ready(without);
      const from = whole.kill.seen.length;
      expect(await run(whole)).toMatchObject({ step: "switched", done: true });
      expect(whole.clashes).toEqual([]);
      const seen = whole.kill.seen.slice(from);
      const start = seen.findIndex((change) => change.startsWith("Cloudflare"));
      expect(start).toBeGreaterThan(-1);
      for (let i = start; i < seen.length; i++) {
        for (const after of i === start ? [false, true] : [true]) {
          const where = `cut ${after ? "after" : "before"} ${seen[i]} (${i + 1})`;
          const h = await ready(without);
          Object.assign(h.kill, { at: h.kill.seen.length + i + 1, after });
          await run(h).catch(() => undefined);
          expect(h.kill.dead, where).toBe(true);
          revive(h);
          if (then === "goes on") {
            expect(await run(h), where).toMatchObject({ step: "switched", done: true });
            expect(beside(h), where).toEqual({ server: true, cloud: false });
          } else {
            expect(await abort(h), where).toMatchObject({ step: "aborted", done: true });
            expect(h.runs, where).toEqual({ web: 1, ...every });
          }
          expect(h.clashes, where).toEqual([]);
        }
      }
    },
  );

  it.each([undefined, false] as const)(
    "never run beside the cloud's app after an --abort that is undone (postgres: %s)",
    async (postgres) => {
      const h = await ready({ beside: true, ...(postgres === undefined ? {} : { postgres }) });
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      h.app.deployed = false;
      expect((await caught(abort(h))).message).toContain("The app runs on ");
      expect(h.host().app).toBe(true);
      expect(beside(h)).toEqual({ server: true, cloud: false });
      expect(h.clashes).toEqual([]);
      h.app.deployed = true;
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(beside(h)).toEqual({ server: true, cloud: false });
      expect(h.clashes).toEqual([]);
    },
  );

  it("wait after an undone --abort while nobody can say that the cloud's app is stopped", async () => {
    const h = await ready({ beside: true, postgres: false });
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    h.app.deployed = false;
    h.fail.stop = true;
    const { answer } = h.handler;
    h.handler.answer = (request) =>
      !request.title.includes(", without the app on AWS") && answer(request);
    const { message } = await caught(abort(h));
    expect(message).toMatch(
      /The app runs on .* again\..* OpsCrew left mailer and cron stopped there/,
    );
    expect([h.host().app, h.host().beside]).toEqual([true, false]);
    Object.assign(h.fail, { stop: undefined });
    h.app.deployed = true;
    h.handler.answer = answer;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(beside(h)).toEqual({ server: true, cloud: false });
  });
});
