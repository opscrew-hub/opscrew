import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { APP, DOMAIN, SERVER_IPV4 } from "../testing";
import { caught, crashOn, everythingPrinted, run } from "./__fixtures__/assert";
import {
  abort,
  CLOUD_ADDRESS,
  type CloudHarness,
  type CloudHarnessOptions,
  cloudHarness,
  finish,
  old,
  planOf,
  toSwitch,
  visits,
} from "./__fixtures__/cloud";
import type { RetargetOptions, RetargetResult } from "./types";

const DATA = "orders before the move";

/** Refuses the approvals whose title has `what`, and answers the others as before. */
function refuse(h: CloudHarness, what: string): () => void {
  const { answer } = h.handler;
  h.handler.answer = (request) =>
    request.title.includes(what)
      ? false
      : typeof answer === "function"
        ? answer(request)
        : (answer ?? true);
  return () => {
    h.handler.answer = answer;
  };
}

/** A move whose run died at the switch: right after Cloudflare took the new records, or before it. */
async function cutSwitch(after = true): Promise<CloudHarness> {
  const h = await cloudHarness();
  await run(h, { to: "aws" });
  await h.merge();
  Object.assign(h.kill, { on: "Cloudflare", after });
  await run(h).catch(() => undefined);
  expect(h.kill.dead).toBe(true);
  Object.assign(h.kill, { on: undefined, after: false, dead: false });
  expect(visits(h).some((record) => record.includes(CLOUD_ADDRESS))).toBe(after);
  expect((await planOf(h)).retarget?.step).toBe("migrated");
  expect([old(h).app, h.runs.web]).toEqual([false, 1]);
  return h;
}

async function switched(options: CloudHarnessOptions = {}): Promise<CloudHarness> {
  const h = await cloudHarness(options);
  expect(await toSwitch(h)).toMatchObject({ step: "switched", done: true });
  return h;
}

/** Runs `act` once whole, then once for each of its changes, killed before it and right after it. */
async function cutEverywhere(
  prepare: () => Promise<CloudHarness>,
  act: (h: CloudHarness) => Promise<RetargetResult>,
  ended: (h: CloudHarness, where: string) => void,
): Promise<void> {
  const whole = await prepare();
  whole.kill.seen.length = 0;
  expect(await act(whole)).toMatchObject({ done: true });
  ended(whole, "in one run");
  const changes = [...whole.kill.seen];
  expect(changes.length).toBeGreaterThan(2);
  for (const [i, change] of changes.entries()) {
    for (const after of [false, true]) {
      const where = `cut ${after ? "after" : "before"} ${change} (${i + 1} of ${changes.length})`;
      const h = await prepare();
      h.kill.seen.length = 0;
      Object.assign(h.kill, { at: i + 1, after });
      const first = await act(h).catch(() => undefined);
      expect(h.kill.dead, where).toBe(true);
      Object.assign(h.kill, { at: Number.POSITIVE_INFINITY, dead: false });
      const result = first?.done === true ? first : await act(h).catch((e: Error) => e.message);
      expect(result, where).toMatchObject({ done: true });
      // At no point of either run did both sides work on the copied data.
      expect(h.clashes, where).toEqual([]);
      ended(h, where);
    }
  }
}

const backAtOld = (h: CloudHarness, where: string) => {
  expect(old(h), where).toMatchObject({ app: true, db: DATA });
  expect(visits(h).sort(), where).toEqual([`A ${SERVER_IPV4}`, expect.stringMatching(/^AAAA /)]);
  expect([h.infra.up, h.runs.web], where).toEqual([false, 0]);
};

describe.skipIf(!findExecutable("git"))("a move to a cloud that is cut (feature 104)", () => {
  it("goes back after the switch from every cut", { timeout: 60_000 }, async () => {
    await cutEverywhere(() => switched(), abort, backAtOld);
  });

  it("goes back from a cut switch, from every cut", { timeout: 60_000 }, async () => {
    await cutEverywhere(() => cutSwitch(), abort, backAtOld);
  });

  it("finishes from every cut", { timeout: 60_000 }, async () => {
    await cutEverywhere(
      () => switched(),
      finish,
      (h, where) => {
        expect(visits(h), where).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
        expect([h.infra.up, h.runs.web], where).toEqual([true, 1]);
      },
    );
  });
});

describe.skipIf(!findExecutable("git"))("the way back of a move to a cloud (feature 104)", () => {
  it("brings the records back after a switch that was cut, and says what is lost", async () => {
    const h = await cutSwitch();
    expect(old(h).app).toBe(false);
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    backAtOld(h, "");
    const asked = h.handler.requests.find(({ title }) => title.startsWith("Go back to"));
    expect(asked).toMatchObject({ kind: "cloudflare-apply", confirmPhrase: APP });
    expect(asked?.details).toContain("What the app wrote on AWS is lost with that");
    expect((await planOf(h)).target).toEqual(h.plan.target);
    // The kept certificate record is the app's own and is explained as that.
    expect(everythingPrinted(h)).not.toContain("another deployment's record");
    expect(everythingPrinted(h)).toContain("They proved shop.example.com to AWS");
  });

  it.each(["gcp", "azure"] as const)("stops and starts the app on %s too", async (cloud) => {
    const h = await cloudHarness({ cloud });
    await run(h, { to: cloud });
    await h.merge();
    crashOn(h, "load db");
    await caught(run(h));
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    backAtOld(h, cloud);
    expect(h.clashes).toEqual([]);
  });

  it("changes nothing while the way back waits for its approval", async () => {
    const h = await switched();
    refuse(h, "Go back to");
    expect((await caught(abort(h))).message).toContain("was not approved");
    expect(old(h).app).toBe(false);
    expect(h.runs.web).toBe(1);
    expect(h.data.app).toBe(DATA);
    expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
  });

  it("asks for the user's own record when it may lead to the cloud already", async () => {
    const h = await cloudHarness({ dns: "other", interactive: false });
    const go = async (
      act: (h: CloudHarness, options: RetargetOptions) => Promise<RetargetResult>,
      options: RetargetOptions = {},
    ) => {
      h.cli.approve = undefined;
      h.cli.confirm = APP;
      h.cli.allowDowntime = options.allowDowntime;
      let result = await act(h, options);
      for (let i = 0; i < 3 && result.pendingPlanHash !== undefined; i += 1) {
        h.cli.approve = result.pendingPlanHash;
        result = await act(h, { ...options, approvePlanHash: result.pendingPlanHash });
      }
      return result;
    };
    h.byHand.proved = true;
    await go(run, { to: "aws" });
    await h.merge();
    expect(await go(run, { allowDowntime: true })).toMatchObject({ step: "migrated" });
    // Changed at the provider, and never said.
    h.byHand.moved = true;
    const first = await abort(h);
    expect(first.pendingPlanHash).toBeDefined();
    expect(old(h).app).toBe(false);
    expect(h.runs.web).toBe(1);
    const waits = await go(abort);
    expect(waits.done).toBe(false);
    expect(waits.next.join("\n")).toContain(`A ${DOMAIN} → ${SERVER_IPV4}`);
    expect([old(h).app, h.runs.web, h.infra.up]).toEqual([true, 0, true]);
    // Asked again it still waits: nothing is deleted while the domain leads there.
    expect((await go(abort)).done).toBe(false);
    expect(h.infra.up).toBe(true);
    h.byHand.moved = false;
    expect(await go(abort)).toMatchObject({ step: "aborted", done: true });
    expect(h.infra.up).toBe(false);
    expect(h.clashes).toEqual([]);
  });

  /** A move whose domain is switched at the user's own DNS, behind a proxy. */
  const hiddenMove = async (interactive: boolean) => {
    const h = await cloudHarness({ dns: "other" });
    h.byHand.proved = true;
    await run(h, { to: "aws" });
    await h.merge();
    h.byHand.moved = true;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    h.byHand.hidden = true;
    h.deps.interactive = interactive;
    return h;
  };

  it("takes the user's typed word where a proxy hides the domain, once the old app answers", async () => {
    const h = await hiddenMove(true);
    const usual = refuse(h, "Confirm that shop.example.com");
    const refused = await caught(abort(h));
    expect(refused.message).toContain("You didn't confirm that shop.example.com leads to");
    expect([old(h).app, h.runs.web, h.infra.up]).toEqual([true, 0, true]);
    usual();
    h.byHand.moved = false;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    const asked = h.handler.requests.findLast(({ title }) => title.startsWith("Confirm that"));
    expect(asked).toMatchObject({ confirmPhrase: DOMAIN });
    expect(asked?.details).toContain("OpsCrew could NOT check that shop.example.com leads to it");
    expect(h.infra.up).toBe(false);
    expect(h.clashes).toEqual([]);
  });

  it("asks for no word while the old app doesn't answer", async () => {
    const h = await hiddenMove(true);
    h.hosts.fail = (_host, op) => (op === "health" ? new Error("no answer") : undefined);
    expect((await caught(abort(h))).message).toContain("didn't answer its health check");
    expect(h.handler.requests.some(({ title }) => title.startsWith("Confirm that"))).toBe(false);
    expect(h.infra.up).toBe(true);
  });

  it("stops a script with that question", async () => {
    const h = await hiddenMove(false);
    const error = await caught(
      (async () => {
        const first = await abort(h);
        h.cli.approve = first.pendingPlanHash;
        h.cli.confirm = APP;
        return abort(h, { approvePlanHash: first.pendingPlanHash });
      })(),
    );
    expect(error).toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("Does it lead to the old server"),
      hint: expect.stringContaining("typing the domain"),
    });
    expect([old(h).app, h.runs.web, h.infra.up]).toEqual([true, 0, true]);
  });

  it("stops the app at the cloud before the old one starts, when the window fails", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    crashOn(h, "load db");
    expect((await caught(run(h))).message).toContain("The maintenance window failed");
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
    expect(h.app.saw.at(-1)).toBe(DATA);
    expect(h.clashes).toEqual([]);
  });

  it.each(["goes on", "is aborted"])(
    "stops it first when a window was cut and %s",
    async (then) => {
      const h = await cloudHarness();
      await run(h, { to: "aws" });
      await h.merge();
      Object.assign(h.kill, { on: "runDataTask load", after: true });
      await run(h).catch(() => undefined);
      Object.assign(h.kill, { on: undefined, after: false, dead: false });
      expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
      const seen = h.kill.seen.length;
      const result = then === "goes on" ? await run(h) : await abort(h);
      expect(result).toMatchObject({ done: true });
      const after = h.kill.seen.slice(seen);
      expect(after.indexOf("stopApp")).toBeGreaterThanOrEqual(0);
      expect(after.indexOf("stopApp")).toBeLessThan(
        after.findIndex((name) => name.startsWith("docker compose up")),
      );
      expect(h.clashes).toEqual([]);
      expect([old(h).app, h.runs.web]).toEqual(then === "goes on" ? [false, 1] : [true, 0]);
    },
  );

  it("stops it when a switch that was cut is declined, or changed by hand and declined", async () => {
    const h = await cutSwitch(false);
    const usual = refuse(h, "Write the Cloudflare DNS records");
    await caught(run(h));
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
    expect(h.clashes).toEqual([]);
    usual();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });

    const other = await cloudHarness({ dns: "other" });
    other.byHand.proved = true;
    await run(other, { to: "aws" });
    await other.merge();
    refuse(other, "Switch shop");
    expect((await caught(run(other))).message).toContain("Nothing was switched");
    expect([old(other).app, other.runs.web]).toEqual([true, 0]);
    expect(other.clashes).toEqual([]);
  });

  it("takes the copy out where the app can't be stopped, and starts nothing when neither works", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    h.fail.stop = true;
    crashOn(h, "load db");
    expect((await caught(run(h))).message).toContain("still serves");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([true, 1, "empty"]);
    expect(everythingPrinted(h)).toContain("so it took the copied data out of its database there");
    expect(h.clashes).toEqual([]);

    h.fail.job = (job) => (job === "undo" ? "server" : undefined);
    crashOn(h, "load db");
    const error = await caught(run(h));
    expect(error.message).toContain("could neither stop the app on AWS");
    expect(error.message).toContain("didn't start the app on");
    expect(old(h).app).toBe(false);
    // Once the cloud answers again, the next run brings the old app back first.
    Object.assign(h.fail, { stop: false, job: undefined });
    crashOn(h, "load db");
    await caught(run(h));
    expect(old(h).app).toBe(true);
    expect(h.clashes).toEqual([]);
  });

  it("starts nothing while nobody knows where the visitors are", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    const client = h.services.sharedCloudflare as unknown as Record<string, unknown>;
    const write = client.createZoneRecords as (...args: unknown[]) => Promise<unknown>;
    client.createZoneRecords = async (...args: unknown[]) => {
      await write.apply(client, args);
      h.lost.reads = true;
      throw new Error("the answer was lost");
    };
    const error = await caught(run(h));
    expect(error.message).toContain(`It isn't known whether ${DOMAIN} leads to AWS`);
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
    expect((await planOf(h)).retarget?.step).toBe("migrated");
    // Neither does the way back, until Cloudflare answers.
    expect((await caught(abort(h))).message).toContain("couldn't read where");
    expect(old(h).app).toBe(false);
    client.createZoneRecords = write;
    h.lost.reads = false;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it("goes back to the records as they were at the last attempt", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    const client = h.services.sharedCloudflare as unknown as Record<string, unknown>;
    const write = client.createZoneRecords;
    client.createZoneRecords = async () => {
      throw new Error("cloudflare is down");
    };
    expect((await caught(run(h))).message).toContain("The switch failed");
    client.createZoneRecords = write;
    // The user turns the proxy off in between.
    for (const record of h.zone.records) if (record.name === DOMAIN) record.proxied = false;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(await abort(h)).toMatchObject({ done: true });
    const back = h.zone.records.filter(({ name, type }) => name === DOMAIN && type !== "CAA");
    expect(back.map(({ proxied }) => proxied)).toEqual([false, false]);
  });

  it("can still be aborted after a finish that was declined", async () => {
    const h = await switched();
    const usual = refuse(h, "Delete shop");
    await caught(finish(h));
    usual();
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    backAtOld(h, "");
  });

  it("starts anew where an ended move left files, and never over one under way", async () => {
    const h = await cloudHarness();
    const moving = join(h.paths.stateDir, "moving");
    await mkdir(moving, { recursive: true });
    const gone = { ...h.plan, deployment: { ...h.plan.deployment, destroyedAt: h.plan.createdAt } };
    await writeFile(join(moving, "old-plan.yaml"), JSON.stringify(gone));
    await run(h, { to: "aws" });
    // The plan of a move under way was put back: its infrastructure is still there.
    const kept = `${h.paths.files.plan}.kept`;
    await cp(h.paths.files.plan, kept);
    await writeFile(h.paths.files.plan, JSON.stringify(h.plan));
    const error = await caught(run(h, { to: "aws" }));
    expect(error.message).toContain("still has the infrastructure of an earlier move");
    await cp(kept, h.paths.files.plan);
    await h.merge();
    // The branch's plan is the old one until the move ends.
    await cp(kept, h.paths.files.plan);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
    expect(h.destroyer.applied.map(({ kind }) => kind)).toContain("destroy");
  });

  it("deletes the dump after a load that failed, and names one it couldn't delete", async () => {
    const h = await cloudHarness();
    h.fail.job = (job) => (job === "load" ? "server" : undefined);
    await caught(run(h, { to: "aws" }));
    expect([...h.bucket.keys()]).toEqual([]);
    h.fail.deleteDump = true;
    await caught(run(h));
    expect(everythingPrinted(h)).toContain("couldn't delete the database's copy move-trial.dump");
  });
});

describe.skipIf(!findExecutable("git"))("the workers of an app that moves (feature 104)", () => {
  const workers = { found: "mailer", own: "reports" };

  it("wait on AWS until the window's deploy", async () => {
    const h = await cloudHarness({ workers });
    let said = "";
    await run(h, {
      to: "aws",
      confirmStart: async ({ changes }) => {
        said = changes.join("\n");
        return true;
      },
    });
    expect(said).toContain("mailer and reports stay stopped on AWS until the window");
    expect(said).toContain("a placeholder that does nothing, never the app's code");
    // Right after the last apply: before the trial copy, too.
    const stopped = h.kill.seen.indexOf("stopApp");
    expect(stopped).toBeGreaterThan(h.kill.seen.lastIndexOf("apply there"));
    expect(stopped).toBeLessThan(h.kill.seen.indexOf("runDataTask load"));
    expect(said).toContain("don't come along");
    expect(h.runs).toEqual({ web: 1, workers: { mailer: 0, reports: 0 } });
    await h.merge();
    // A window that fails leaves them stopped, with the app.
    h.fail.job = (job, name) => (job === "load" && name === "move-window" ? "server" : undefined);
    await caught(run(h));
    expect(h.runs).toEqual({ web: 0, workers: { mailer: 0, reports: 0 } });
    h.fail.job = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.runs).toEqual({ web: 1, workers: { mailer: 2, reports: 2 } });
    expect(h.clashes).toEqual([]);
  });

  it.each([
    { cloud: "gcp", named: { found: "mailer" } },
    { cloud: "gcp", named: { own: "reports" } },
    { cloud: "azure", named: { own: "reports" } },
  ] as const)(
    "are refused where only the web process runs: $cloud $named",
    async ({ cloud, named }) => {
      const h = await cloudHarness({ cloud, workers: named });
      const error = await caught(run(h, { to: cloud }));
      expect(error.message).toContain(`${Object.values(named)[0]} wouldn't run there`);
      expect(error.hint).toContain("enabled: false");
      expect(h.applied).toEqual([]);
      expect((await planOf(h)).target).toEqual(h.plan.target);
    },
  );
});
