import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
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
  it("goes back after the switch from every cut", async () => {
    await cutEverywhere(() => switched(), abort, backAtOld);
  });

  it("goes back from a cut switch, from every cut", async () => {
    await cutEverywhere(() => cutSwitch(), abort, backAtOld);
  });

  it("finishes from every cut", async () => {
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
    h.fail.job = (job) => (job === "load" ? "server" : undefined);
    expect((await caught(run(h))).message).toContain("still serves");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([true, 1, "empty"]);
    expect(everythingPrinted(h)).toContain("Taking the copied data out of the database on AWS");
    expect(h.clashes).toEqual([]);

    let loading = false;
    h.fail.job = (job) => {
      if (job === "load") loading = true;
      return loading ? "server" : undefined;
    };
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

describe.skipIf(!findExecutable("git"))("a way back that can't be walked (feature 104)", () => {
  const container = (h: CloudHarness) => {
    const { containers } = h.hosts.docker(SERVER_IPV4);
    const kept = [...containers].filter(
      ([, { labels }]) => labels["com.docker.compose.service"] === "app",
    );
    expect(kept).toHaveLength(1);
    return {
      lose: () => {
        for (const [id] of kept) containers.delete(id);
      },
      bring: () => {
        for (const [id, one] of kept) containers.set(id, one);
      },
    };
  };
  /** The old app no longer starts. */
  const broken = (h: CloudHarness) => {
    h.hosts.fail = (_host, op) => (op === "start app" ? new Error("no such image") : undefined);
  };

  /** A move up to the question whether the user's own DNS was changed, which is declined. */
  const declined = async (at: Partial<CloudHarness["byHand"]>, closed = false) => {
    const h = await cloudHarness({ dns: "other" });
    h.byHand.proved = true;
    await run(h, { to: "aws" });
    await h.merge();
    const { answer } = h.handler;
    h.handler.answer = (request) => {
      if (request.title.startsWith("Maintenance") && closed) {
        h.hosts.fail = (_host, op) => {
          if (op === "stop app") h.hosts.host(SERVER_IPV4).closed = true;
          return undefined;
        };
        Object.assign(h.byHand, at);
      }
      if (!request.title.startsWith("Switch shop")) {
        return typeof answer === "function" ? answer(request) : (answer ?? true);
      }
      Object.assign(h.byHand, at);
      return false;
    };
    const error = await caught(run(h));
    h.handler.answer = answer;
    return { h, error };
  };

  it("stops nothing when the user says no after the record was changed", async () => {
    const { h, error } = await declined({ moved: true });
    expect(error.message).toContain(`${DOMAIN} leads to AWS already`);
    expect(error.message).toContain("started and stopped nothing");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
    expect((await planOf(h)).retarget?.step).toBe("migrated");
    // The way back asks, and deletes nothing while the domain leads to the cloud.
    expect((await abort(h)).done).toBe(false);
    expect(h.handler.requests.some(({ title }) => title.startsWith("Go back to"))).toBe(true);
    expect([old(h).app, h.runs.web, h.infra.up]).toEqual([true, 0, true]);
    h.byHand.moved = false;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(h.clashes).toEqual([]);
  });

  it("stops nothing when it can't tell where the domain leads", async () => {
    const { h, error } = await declined({ hidden: true });
    expect(error.message).toContain(`It isn't known whether ${DOMAIN} leads to AWS now`);
    expect(error.hint).toContain("asks you to type the domain");
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(h.handler.requests.some(({ title }) => title.startsWith("Confirm that"))).toBe(true);
    expect([old(h).app, h.infra.up]).toEqual([true, false]);
  });

  it("goes on where the old side was closed after the record was changed", async () => {
    const { h, error } = await declined({ moved: true }, true);
    expect(everythingPrinted(h)).toContain("leads to AWS already, so the move goes on");
    expect(error.message).toContain("leads to AWS already");
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
    // The user's no still counts: the move waits for the next run.
    expect((await planOf(h)).retarget?.step).toBe("migrated");
  });

  it("asks before it deletes a cloud that the domain was sent to after a no", async () => {
    const { h, error } = await declined({});
    expect(error.message).toContain("Nothing was switched");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([true, 0, "empty"]);
    h.byHand.moved = true;
    expect((await abort(h)).done).toBe(false);
    expect([old(h).app, h.infra.up]).toEqual([true, true]);
    h.byHand.moved = false;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
  });

  it("begins no new window over what visitors wrote at the cloud", async () => {
    const { h } = await declined({});
    // OpsCrew stopped it, and a push started it again.
    h.runs.web = 1;
    h.byHand.moved = true;
    const error = await caught(run(h));
    expect(error.message).toContain("would replace what visitors wrote there");
    h.byHand.moved = false;
    // Its record shown again, it can be declined again: nothing refuses the window now.
    refuse(h, "Maintenance");
    expect((await caught(run(h))).message).toContain("window was not approved");
  });

  it("changes nothing where the old side can't start the app, and names --finish", async () => {
    const h = await switched();
    const app = container(h);
    app.lose();
    const error = await caught(abort(h));
    expect(error.message).toContain("The app's container isn't on");
    expect(error.message).toContain("Nothing was changed; the app stays on AWS");
    expect(error.hint).toContain("`opscrew retarget --finish` keeps the app on AWS");
    expect(h.handler.requests.some(({ title }) => title.startsWith("Go back to"))).toBe(false);
    expect([h.runs.web, h.data.app]).toEqual([1, DATA]);
    expect((await planOf(h)).retarget?.abort).toBeUndefined();
    app.bring();
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    backAtOld(h, "");
  });

  it("changes nothing where the old server doesn't answer, and finishes without it", async () => {
    const h = await switched();
    h.hosts.breakDocker(SERVER_IPV4, `ssh: connect to host ${SERVER_IPV4}: refused`);
    const error = await caught(abort(h));
    expect(error.message).toContain("doesn't answer");
    expect(error.message).not.toContain(SERVER_IPV4);
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
  });

  it("keeps the only good copy when a switch is declined with the old side gone", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    const client = h.services.sharedCloudflare as unknown as Record<string, unknown>;
    const write = client.createZoneRecords;
    client.createZoneRecords = async () => {
      container(h).lose();
      throw new Error("cloudflare is down");
    };
    const error = await caught(run(h));
    expect(error.message).toContain("The app's container isn't on");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
    expect((await caught(abort(h))).message).toContain("Nothing was changed");
    expect([h.runs.web, h.data.app]).toEqual([1, DATA]);
    client.createZoneRecords = write;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it.each([
    ["finish", finish],
    ["a new abort", abort],
  ] as const)("starts the cloud's app again when the old one fails, then %s", async (_, act) => {
    const h = await switched();
    broken(h);
    const error = await caught(abort(h));
    expect(error.message).toContain("could not start the app on");
    expect(error.message).toContain("The app runs on AWS again");
    expect(error.message).not.toContain("offline");
    expect(error.hint).toContain("--finish");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
    expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
    expect((await planOf(h)).retarget).toMatchObject({ step: "switched" });
    expect((await planOf(h)).retarget?.abort).toBeUndefined();
    h.hosts.fail = undefined;
    expect(await act(h)).toMatchObject({ done: true });
    expect(h.clashes).toEqual([]);
  });

  /** An abort whose run died right after it stopped the app at the cloud. */
  const cutAbort = async () => {
    const h = await switched();
    Object.assign(h.kill, { on: "stopApp", after: true });
    await abort(h).catch(() => undefined);
    Object.assign(h.kill, { on: undefined, after: false, dead: false });
    expect([old(h).app, h.runs.web]).toEqual([false, 0]);
    return h;
  };

  it.each([true, false])(
    "undoes an abort that was cut and is declined (mark kept: %s)",
    async (mark) => {
      const h = await cutAbort();
      const plan = await planOf(h);
      if (plan.retarget === undefined) throw new Error("The move is recorded.");
      // A process that dies writes nothing more; the fake one took its mark off.
      const retarget = {
        ...plan.retarget,
        ...(mark ? { abort: { step: "started" as const } } : {}),
      };
      await writeArtifact("plan", h.paths.files.plan, { ...plan, retarget });
      const usual = refuse(h, "Go back to");
      const error = await caught(abort(h));
      expect(error.message).toContain("The way back was not approved. The app runs on AWS again");
      expect([old(h).app, h.runs.web]).toEqual([false, 1]);
      usual();
      expect(await finish(h)).toMatchObject({ step: "finished", done: true });
      expect(h.clashes).toEqual([]);
    },
  );

  it("makes a cut inside the undo good with the next command", async () => {
    const h = await switched();
    broken(h);
    Object.assign(h.kill, { on: "startApp", after: false });
    const error = await caught(abort(h));
    expect(error.message).toContain("is still stopped too");
    expect(error.hint).toContain("`opscrew retarget`");
    Object.assign(h.kill, { on: undefined, dead: false });
    expect([old(h).app, h.runs.web]).toEqual([false, 0]);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
    expect(h.clashes).toEqual([]);
  });

  /** The old server is gone for good, right after the app was started there again. */
  const dies = (h: CloudHarness) => {
    old(h).app = false;
    h.hosts.breakDocker(SERVER_IPV4, `ssh: connect to host ${SERVER_IPV4}: timed out`);
    h.hosts.fail = () => ({ exitCode: 255, stdout: "", stderr: "ssh: connect: timed out" });
  };
  /** The answer of the old app's next start is lost: `then` happens instead. */
  const loseStart = (h: CloudHarness, then: () => void) => {
    const { run: usual } = h.hosts;
    let armed = true;
    h.hosts.run = async (ip, command) => {
      const result = await usual(ip, command);
      if (armed && old(h).app && command.includes("docker compose up -d")) {
        armed = false;
        then();
        throw new Error("connection reset");
      }
      return result;
    };
  };
  const OFF = "Run shop on AWS, without the app";
  const LOSS = "without the newer data on";
  const NEWER = "lose the newer data on AWS";
  const OLDER = /^lose the newer data on the old server/;
  const phrases = (h: CloudHarness) =>
    h.handler.requests.flatMap(({ confirmPhrase }) => confirmPhrase ?? []);
  /** The old app starts without OpsCrew: its server comes back, or someone starts it. */
  const startOld = (h: CloudHarness) => {
    old(h).app = true;
    for (const container of h.hosts.docker(SERVER_IPV4).containers.values()) {
      if (container.labels["com.docker.compose.service"] !== "app") continue;
      Object.assign(container, { state: "running", startedAt: "2026-12-01T00:00:00Z" });
    }
  };
  const moveFile = (h: CloudHarness) => join(h.paths.stateDir, "moving", "move.json");

  it("keeps the data of a cloud that it can't stop, when the old app doesn't start", async () => {
    const h = await switched();
    broken(h);
    h.fail.stop = true;
    const error = await caught(abort(h));
    expect(error.message).toContain("couldn't stop the app on AWS");
    expect(error.message).toContain("The app runs on AWS again, with its data");
    expect(error.hint).toContain("Check your sign-in to AWS");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
    Object.assign(h.fail, { stop: false });
    h.hosts.fail = undefined;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    backAtOld(h, "");
    expect(h.clashes).toEqual([]);
  });

  it.each([true, false])(
    "never runs both after a start whose answer was lost (the server back: %s)",
    async (back) => {
      const h = await switched();
      loseStart(h, () => {
        if (!back) dies(h);
      });
      const usual = back ? undefined : refuse(h, OFF);
      const error = await caught(abort(h));
      if (!back) {
        // Only the user can know that the server is off.
        expect(error.message).toContain("You didn't confirm that the app on");
        expect(h.runs.web).toBe(0);
        usual?.();
        expect((await caught(abort(h))).message).toContain("The app runs on AWS again");
        const asked = h.handler.requests.findLast(({ title }) => title.startsWith(OFF));
        expect(asked).toMatchObject({
          confirmPhrase: expect.stringMatching(/^shop is off on the old server/),
        });
        expect([h.runs.web, h.data.app]).toEqual([1, DATA]);
        expect(await finish(h)).toMatchObject({ step: "finished", done: true });
      }
      expect([old(h).app, h.runs.web].filter(Boolean)).toHaveLength(1);
      expect(h.clashes).toEqual([]);
    },
  );

  /** A window whose run died once the copy was loaded, with the old server gone since. */
  const cutWithCopy = async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    Object.assign(h.kill, { on: "runDataTask load", after: true });
    await run(h).catch(() => undefined);
    Object.assign(h.kill, { on: undefined, after: false, dead: false });
    expect([old(h).app, h.data.app]).toEqual([false, DATA]);
    return h;
  };

  it("goes on with a whole copy when the old server is gone for good", async () => {
    const h = await cutWithCopy();
    dies(h);
    const error = await caught(abort(h));
    expect(error.message).toContain("AWS has a whole copy of its data");
    expect(error.hint).toContain("`opscrew retarget` goes on to AWS");
    expect(h.data.app).toBe(DATA);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([h.runs.web, h.data.app]).toEqual([1, DATA]);
    expect(h.app.saw.at(-1)).toBe(DATA);
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
  });

  it("goes on with it too when the old app no longer starts", async () => {
    const h = await cutWithCopy();
    broken(h);
    const usual = refuse(h, LOSS);
    // It may have served since: the user says that this may go.
    const error = await caught(run(h));
    expect(error.message).toContain("could not start the app on");
    expect([h.data.app, h.runs.web]).toEqual([DATA, 0]);
    usual();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
    expect(h.clashes).toEqual([]);
  });

  it("starts the cloud's app when the old server dies while the domain leads back", async () => {
    const h = await cloudHarness({ dns: "other" });
    h.byHand.proved = true;
    await run(h, { to: "aws" });
    await h.merge();
    h.byHand.moved = true;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    const waits = await abort(h);
    expect(waits.next.join("\n")).toContain("Don't push to main until this is done");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([true, 0, DATA]);
    dies(h);
    const usual = refuse(h, OFF);
    const error = await caught(abort(h));
    expect(error.message).toContain("You didn't confirm that the app on");
    expect(error.hint).toContain("`opscrew retarget --abort`");
    expect(h.runs.web).toBe(0);
    usual();
    expect((await caught(abort(h))).message).toContain("The app runs on AWS again");
    // Both are asked, each by a phrase of its own.
    const asked = h.handler.requests.findLast(({ title }) => title.includes(LOSS));
    expect(asked).toMatchObject({ confirmPhrase: expect.stringMatching(OLDER) });
    expect(asked?.details).toContain("is lost when you go on");
    expect((await planOf(h)).retarget?.oldAppStoppedAt).toBeDefined();
    expect([h.runs.web, h.data.app]).toEqual([1, DATA]);
    // The domain is the user's to send there again, or never left.
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
  });

  it.each([
    ["abort", abort],
    ["the next run", run],
  ] as const)("says what runs after a cut way back before the switch: %s", async (what, act) => {
    const h = await cutSwitch(false);
    Object.assign(h.kill, { on: "stopApp", after: true });
    await abort(h).catch(() => undefined);
    Object.assign(h.kill, { on: undefined, after: false, dead: false });
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 0, DATA]);
    dies(h);
    if (what === "abort") {
      const error = await caught(act(h));
      expect(error.message).toContain("The app runs on AWS again, with its data");
      expect(error.hint).toContain("`opscrew retarget` goes on to AWS");
      expect(h.runs.web).toBe(1);
    }
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([h.runs.web, h.data.app]).toEqual([1, DATA]);
  });

  it("stops a script with that question", async () => {
    const h = await cutAbort();
    const file = moveFile(h);
    const record = JSON.parse(await readFile(file, "utf8"));
    expect(record.turn).toMatchObject({ to: "may-run", copy: "released" });
    record.turn.from = "may-run";
    await writeFile(file, JSON.stringify(record));
    dies(h);
    h.deps.interactive = false;
    const error = await caught(abort(h));
    expect(error.message).toContain("OpsCrew can't check that the app on");
    expect(error.message).not.toContain("runs on AWS");
    expect(error.hint).toContain('typing "shop is off on the old server');
    expect(h.runs.web).toBe(0);
  });

  it("leads nobody back to an old app that doesn't answer, without a database too", async () => {
    const h = await switched({ postgres: false });
    h.hosts.fail = (_host, op) => (op === "health" ? new Error("no answer") : undefined);
    const error = await caught(abort(h));
    expect(error.message).toContain("didn't answer its health check");
    expect(visits(h)).toEqual([`CNAME ${CLOUD_ADDRESS}`]);
    expect([h.runs.web, h.infra.up]).toEqual([1, true]);
    h.hosts.fail = undefined;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect([old(h).app, h.infra.up]).toEqual([true, false]);
  });

  /** A switch at the user's own DNS, with the domain there. */
  const switchedByHand = async (options: CloudHarnessOptions = {}) => {
    const h = await cloudHarness({ dns: "other", ...options });
    h.byHand.proved = true;
    await run(h, { to: "aws" });
    await h.merge();
    h.byHand.moved = true;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    return h;
  };

  it("stops the cloud's app again at each repeat, when a push started it", async () => {
    const h = await switchedByHand();
    expect((await abort(h)).done).toBe(false);
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
    h.runs.web = 1;
    expect((await abort(h)).done).toBe(false);
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
    // Also while it waits for the record.
    const { sleep } = h.services;
    let started = false;
    h.services.sleep = async (ms) => {
      if (!started) h.runs.web = 1;
      started = true;
      return sleep?.(ms);
    };
    h.stops.length = 0;
    expect((await abort(h)).done).toBe(false);
    expect([started, h.runs.web]).toEqual([true, 0]);
    // The first stop of a run asks what runs there; the ones after it know of that one.
    expect(h.stops[0]).toBe(false);
    expect(h.stops.slice(1)).toContain(true);
    expect(everythingPrinted(h)).toContain("was started again since OpsCrew stopped it");
  });

  it.each(["in the same run", "in the next one"])(
    "asks for what visitors wrote there after the abort's approval, %s",
    async (when) => {
      const h = await switchedByHand();
      if (when === "in the next one") {
        expect((await abort(h)).done).toBe(false);
        h.runs.web = 1;
      } else {
        const { sleep } = h.services;
        let started = false;
        h.services.sleep = async (ms) => {
          if (!started) h.runs.web = 1;
          else h.byHand.moved = false;
          started = true;
          return sleep?.(ms);
        };
      }
      const usual = refuse(h, LOSS);
      const error = await caught(abort(h));
      expect(error.message).toContain("You didn't confirm that what only AWS has may be lost");
      expect(error.message).toContain("is stopped");
      // Neither side's data went, and the old app serves on.
      expect([old(h).app, h.runs.web, h.data.app, h.infra.up]).toEqual([true, 0, DATA, true]);
      usual();
      h.byHand.moved = false;
      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      expect(phrases(h)).toContain(NEWER);
      expect(h.clashes).toEqual([]);
    },
  );

  it("starts an old app that somebody stopped by hand while the domain leads back", async () => {
    const h = await switchedByHand();
    expect((await abort(h)).done).toBe(false);
    old(h).app = false;
    for (const container of h.hosts.docker(SERVER_IPV4).containers.values()) {
      if (container.labels["com.docker.compose.service"] === "app") container.state = "exited";
    }
    h.byHand.moved = false;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect([old(h).app, h.infra.up]).toEqual([true, false]);
  });

  it("asks a script nothing after a cut abort before the switch, where nobody was there", async () => {
    const h = await cutSwitch(false);
    const record = JSON.parse(await readFile(moveFile(h), "utf8"));
    Object.assign(record.turn, { to: "stopped", newest: "same", visitors: "from" });
    await writeFile(moveFile(h), JSON.stringify(record));
    h.runs.web = 0;
    const before = phrases(h).length;
    // What `--abort` deletes at the cloud is asked for; no loss is.
    await abort(h).catch(() => undefined);
    expect(
      phrases(h)
        .slice(before)
        .filter((phrase) => phrase.startsWith("lose ")),
    ).toEqual([]);
    expect(old(h).app).toBe(true);
  });

  it("names the way back where a loss after the switch is declined", async () => {
    const h = await switched();
    startOld(h);
    refuse(h, LOSS);
    const error = await caught(finish(h));
    expect(error.message).toContain("The app still runs on AWS");
    expect(error.hint).toContain("`opscrew retarget --abort` goes back");
    expect([h.runs.web, h.infra.up]).toEqual([1, true]);
  });

  it("doesn't take a container that was made anew and never started for one that ran", async () => {
    const h = await switched();
    const { containers } = h.hosts.docker(SERVER_IPV4);
    for (const [id, one] of [...containers]) {
      if (one.labels["com.docker.compose.service"] !== "app") continue;
      containers.delete(id);
      const { startedAt: _never, ...made } = one;
      containers.set("made-anew", { ...made, id: "made-anew", state: "created" });
    }
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(phrases(h).filter((phrase) => OLDER.test(phrase))).toEqual([]);
  });

  it("stops it again in the next window that fails", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    h.fail.job = (job, name) => (job === "load" && name === "move-window" ? "server" : undefined);
    await caught(run(h));
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
    h.runs.web = 1;
    await caught(run(h));
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
  });

  it("asks before it goes back over what the cloud's app wrote when it ran again", async () => {
    const h = await cutSwitch(false);
    // An abort was cut once the app there was stopped, and that was noted. A push started it.
    const record = JSON.parse(await readFile(moveFile(h), "utf8"));
    Object.assign(record.turn, { to: "stopped", newest: "same", visitors: "from" });
    await writeFile(moveFile(h), JSON.stringify(record));
    const usual = refuse(h, LOSS);
    const error = await caught(abort(h));
    expect(error.message).toContain("You didn't confirm that what only AWS has may be lost");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
    usual();
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(phrases(h)).toContain(NEWER);
    backAtOld(h, "");
  });

  it("asks before it switches over what the old app wrote when it ran again", async () => {
    const h = await cutSwitch(false);
    startOld(h);
    const usual = refuse(h, LOSS);
    const error = await caught(run(h));
    expect(error.message).toContain("has may be lost");
    // The old side has all of it, so it serves on.
    expect([old(h).app, h.runs.web]).toEqual([true, 0]);
    expect(visits(h).some((record) => record.includes(CLOUD_ADDRESS))).toBe(false);
    usual();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
  });

  it("copies again when the old app was started during the copy", async () => {
    const h = await cloudHarness();
    await run(h, { to: "aws" });
    await h.merge();
    h.fail.job = (job, name) => {
      if (job === "load" && name === "move-window") startOld(h);
      return undefined;
    };
    const error = await caught(run(h));
    expect(error.message).toContain("was started again while its data was copied");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([true, 0, "empty"]);
    h.fail.job = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it("asks for what the cloud has when a switch at the user's own DNS is declined", async () => {
    // From this computer the domain still leads to the old address: that proves nothing.
    const { h } = await declined({});
    expect(phrases(h)).toContain(NEWER);
    const kept = await cloudHarness({ dns: "other" });
    kept.byHand.proved = true;
    await run(kept, { to: "aws" });
    await kept.merge();
    refuse(kept, "Switch shop");
    const usual = refuse(kept, LOSS);
    const error = await caught(run(kept));
    expect(error.message).toContain("what only AWS has may be lost");
    expect(error.message).toContain("The app runs on AWS again");
    expect([old(kept).app, kept.runs.web, kept.data.app]).toEqual([false, 1, DATA]);
    usual();
    // The records were shown: the way back asks for its approval.
    refuse(kept, "Go back to");
    expect((await caught(abort(kept))).message).toContain("was not approved");
    expect([kept.runs.web, kept.data.app, kept.infra.up]).toEqual([1, DATA, true]);
  });

  it("stops on a computer without the move's record of what runs", async () => {
    const h = await cutSwitch(false);
    const { turn: _turn, ...record } = JSON.parse(await readFile(moveFile(h), "utf8"));
    await writeFile(moveFile(h), JSON.stringify(record));
    const error = await caught(abort(h));
    expect(error.message).toContain("This computer doesn't have the move's own files");
    expect([old(h).app, h.runs.web, h.data.app]).toEqual([false, 1, DATA]);
  });

  it("says that the cloud's app may still run where it couldn't be stopped", async () => {
    const h = await switchedByHand({ postgres: false });
    h.fail.stop = true;
    const { done, next } = await abort(h);
    expect(done).toBe(false);
    expect(next[0]).toContain("OpsCrew couldn't stop the one on AWS");
    expect(next[0]).not.toContain("is stopped on AWS");
    expect(everythingPrinted(h)).toContain("OpsCrew couldn't stop the app on AWS (");
    expect([old(h).app, h.runs.web]).toEqual([true, 1]);
    h.fail.stop = false;
    expect((await abort(h)).next[0]).toContain("is stopped on AWS");
    expect(h.runs.web).toBe(0);
  });

  it("says how the old server's delete protection comes back", async () => {
    const h = await switched();
    const usual = refuse(h, "Delete shop");
    await caught(finish(h));
    usual();
    expect(h.handler.requests.some(({ title }) => title.startsWith("Lift delete"))).toBe(true);
    const { next } = await abort(h);
    expect(next.join("\n")).toContain("Run `opscrew provision`: it turns the delete protection");
    expect((await abortedPlain()).join("\n")).not.toContain("delete protection");
  });

  const abortedPlain = async () => (await abort(await switched())).next;
});

describe.skipIf(!findExecutable("git"))("the workers of an app that moves (feature 104)", () => {
  const workers = { found: "mailer", own: "reports" };

  it("wait on AWS until the switch", async () => {
    const h = await cloudHarness({ workers });
    let said = "";
    await run(h, {
      to: "aws",
      confirmStart: async ({ changes }) => {
        said = changes.join("\n");
        return true;
      },
    });
    expect(said).toContain("mailer and reports stay stopped on AWS until the switch is done");
    expect(said).toContain("a placeholder that does nothing, never the app's code");
    // Right after the last apply: before the trial copy, too.
    const stopped = h.kill.seen.indexOf("stopApp");
    expect(stopped).toBeGreaterThan(h.kill.seen.lastIndexOf("apply there"));
    expect(stopped).toBeLessThan(h.kill.seen.indexOf("runDataTask load"));
    expect(said).toContain("don't come along");
    expect(h.runs).toEqual({ web: 1, workers: { mailer: 0, reports: 0 }, jobs: {} });
    await h.merge();
    // A window that fails leaves them stopped, with the app.
    h.fail.job = (job, name) => (job === "load" && name === "move-window" ? "server" : undefined);
    await caught(run(h));
    expect(h.runs).toEqual({ web: 0, workers: { mailer: 0, reports: 0 }, jobs: {} });
    h.fail.job = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.runs).toEqual({ web: 1, workers: { mailer: 2, reports: 2 }, jobs: {} });
    expect(h.clashes).toEqual([]);
  });

  it("never go to AWS's option with a server, whose workers a move couldn't stop", async () => {
    const h = await cloudHarness({ workers });
    const error = await caught(run(h, { to: "aws", option: "lean" }));
    expect(error.message).toContain("it needs the app on ecs-fargate and ecs-ec2");
    expect(h.applied).toEqual([]);
  });

  it("start again on AWS when the way back is undone, as they were", async () => {
    const h = await cloudHarness({ workers });
    expect(await toSwitch(h)).toMatchObject({ step: "switched", done: true });
    h.hosts.fail = (_host, op) => (op === "start app" ? new Error("no such image") : undefined);
    await caught(abort(h));
    expect(h.runs).toEqual({ web: 1, workers: { mailer: 2, reports: 2 }, jobs: {} });
    h.hosts.fail = undefined;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(h.clashes).toEqual([]);
  });

  const all = { workers, jobs: ["nightly"] };
  const none = { workers: { mailer: 0, reports: 0 }, jobs: { nightly: 0 } };
  const every = { workers: { mailer: 2, reports: 2 }, jobs: { nightly: 1 } };
  const names = ["mailer", "nightly", "reports"];
  /** How the old side stops its workers and jobs, after its web process. */
  const STOP_OLD = "docker compose stop mailer reports cron";

  it.each(["aws", "azure", "gcp"] as const)(
    "and its scheduled commands stop and start on both sides: %s",
    async (cloud) => {
      const h = await cloudHarness({ cloud, ...all });
      await run(h, { to: cloud });
      expect(h.runs).toEqual({ web: 1, ...none });
      await h.merge();
      // The window that fails comes after the first deploy, which must start none of them.
      h.fail.job = (job, name) => (job === "load" && name === "move-window" ? "server" : undefined);
      await caught(run(h));
      expect(h.runs).toEqual({ web: 0, ...none });
      expect(old(h).app).toBe(true);
      // Azure's deploys leave out what is stopped.
      expect([...h.filled].sort()).toEqual(cloud === "azure" ? [] : names);
      h.fail.job = undefined;
      const deploys = h.app.saw.length;
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(h.runs).toEqual({ web: 1, ...every });
      expect([...h.filled].sort()).toEqual(names);
      expect(h.app.saw.slice(deploys)).toEqual(cloud === "azure" ? [DATA, DATA] : [DATA]);
      expect(old(h).app).toBe(false);
      expect(h.kill.seen).toContain("docker compose stop mailer reports cron");

      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      expect(old(h).app).toBe(true);
      expect(h.runs).toEqual({ web: 0, workers: {}, jobs: {} });
      expect(h.clashes).toEqual([]);
    },
  );

  it.each(["aws", "azure", "gcp"] as const)(
    "wait for the old app to stop where there is no data to copy: %s",
    async (cloud) => {
      const h = await cloudHarness({ cloud, ...all, postgres: false });
      await run(h, { to: cloud });
      await h.merge();
      const seen: unknown[] = [];
      const { waitForWorkflowRun } = h.github;
      h.github.waitForWorkflowRun = async (...input) => {
        const ended = await waitForWorkflowRun(...input);
        seen.push([old(h).app, structuredClone(h.runs.jobs), structuredClone(h.runs.workers)]);
        return ended;
      };
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      const first = [true, none.jobs, none.workers];
      expect(seen).toEqual(
        cloud === "azure" ? [first, [false, every.jobs, every.workers]] : [first],
      );
      expect(h.runs).toEqual({ web: 1, ...every });
      expect([...h.filled].sort()).toEqual(names);
      // At each change, not only when a deploy ends: the old ones run until right before these start.
      expect(h.clashes).toEqual([]);
      const { seen: changes } = h.kill;
      expect(changes.lastIndexOf("startApp")).toBeGreaterThan(changes.lastIndexOf(STOP_OLD));
      expect(changes.lastIndexOf(STOP_OLD)).toBeGreaterThan(0);
    },
  );

  const sidesOf = (h: CloudHarness) => [old(h).app, h.oldBeside.run, h.runs];
  /** The old app starts and doesn't pass its health check; with `stays` it can't be stopped then. */
  const silent = (h: CloudHarness, stays = false) => {
    let started = false;
    h.hosts.fail = (_host, op) => {
      started ||= op === "start app";
      return op === "health" || (stays && started && op === "stop app")
        ? new Error("no answer")
        : undefined;
    };
  };

  const clouds = ["aws", "azure", "gcp"] as const;
  const both = clouds.flatMap((cloud) => [true, false].map((postgres) => ({ cloud, postgres })));

  it.each(both)(
    "never run on both sides after a way back that is undone: $cloud, with a database: $postgres",
    async ({ cloud, postgres }) => {
      const h = await cloudHarness({ cloud, ...all, postgres });
      expect(await toSwitch(h, { to: cloud })).toMatchObject({ step: "switched", done: true });
      silent(h);
      const error = await caught(abort(h));
      expect(error.message).toContain("runs on");
      expect(error.message).not.toContain("OpsCrew left mailer");
      // The old app had started: it is stopped again before these start.
      expect(sidesOf(h)).toEqual([false, false, { web: 1, ...every }]);
      expect(h.clashes).toEqual([]);
      h.hosts.fail = undefined;
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      expect([old(h).app, h.oldBeside.run]).toEqual([true, true]);
      expect(h.clashes).toEqual([]);
    },
  );

  it.each(clouds)(
    "wait on %s, and are named, while the old app can't be stopped after an undone way back",
    async (cloud) => {
      const h = await cloudHarness({ cloud, ...all, postgres: false });
      await toSwitch(h, { to: cloud });
      silent(h, true);
      const usual = refuse(h, "without the app on");
      const error = await caught(abort(h));
      expect(error.message).toContain(
        "OpsCrew left mailer, reports and nightly stopped there, since it couldn't make sure that the app on the old server",
      );
      expect(error.message).toContain("`opscrew retarget` does that, then starts them.");
      // The app there answers its visitors meanwhile.
      expect(sidesOf(h)).toEqual([true, true, { web: 1, ...none }]);
      // The commands that go on keep to it too, and ask.
      for (const act of [run, finish]) {
        const asked = await caught(act(h));
        expect(asked.message).toContain("You didn't confirm that the app on the old server");
        expect(asked.message).toContain("without mailer, reports and nightly");
        expect(sidesOf(h)).toEqual([true, true, { web: 1, ...none }]);
      }
      const { details } = h.handler.requests.at(-1) ?? {};
      expect(details).toContain("Its workers and scheduled commands would then run on both sides.");
      expect(details).not.toContain("old data");
      usual();
      h.hosts.fail = undefined;
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(sidesOf(h)).toEqual([false, false, { web: 1, ...every }]);
      expect(h.clashes).toEqual([]);
    },
  );

  it("start on the user's word when the old server is gone for good, without a database too", async () => {
    const h = await cloudHarness({ ...all, postgres: false });
    await run(h, { to: "aws" });
    await h.merge();
    const { waitForWorkflowRun } = h.github;
    h.github.waitForWorkflowRun = async (...input) => {
      const ended = await waitForWorkflowRun(...input);
      old(h).app = false;
      h.oldBeside.run = false;
      h.hosts.breakDocker(SERVER_IPV4, `ssh: connect to host ${SERVER_IPV4}: timed out`);
      h.hosts.fail = () => ({ exitCode: 255, stdout: "", stderr: "ssh: connect: timed out" });
      return ended;
    };
    const usual = refuse(h, "without the app on");
    expect((await caught(run(h))).message).toContain("You didn't confirm that the app on");
    expect(h.runs).toEqual({ web: 1, ...none });
    usual();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.runs).toEqual({ web: 1, ...every });
    expect(await finish(h)).toMatchObject({ step: "finished", done: true });
  });

  it.each(clouds)(
    "keep the old app from starting while the one on %s can't be stopped, without a database",
    async (cloud) => {
      const h = await cloudHarness({ cloud, ...all, postgres: false });
      await toSwitch(h, { to: cloud });
      h.fail.stop = true;
      const error = await caught(abort(h));
      expect(error.message).toContain("the workers and scheduled commands of both would run");
      expect(error.hint).toContain("Check your sign-in to");
      expect(error.hint).toContain("`opscrew retarget --abort` again");
      expect(sidesOf(h)).toEqual([false, false, { web: 1, ...every }]);
      h.fail.stop = false;
      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      expect([old(h).app, h.oldBeside.run]).toEqual([true, true]);
      expect(h.clashes).toEqual([]);
    },
  );

  const thens = { "goes on": run, "is finished": finish, "is aborted": abort } as const;
  const undone = [true, false].flatMap((postgres) =>
    (["goes on", "is finished", "is aborted"] as const).map((then) => ({ postgres, then })),
  );

  it.each(undone)(
    "never run on both sides when an undone way back is cut anywhere, with a database: $postgres, then it $then",
    async ({ postgres, then }) => {
      const act = thens[then];
      const undo = async (at: number, after: boolean) => {
        const h = await switched({ ...all, postgres });
        silent(h);
        h.kill.seen.length = 0;
        Object.assign(h.kill, { at, after });
        await caught(abort(h));
        return h;
      };
      const changes = [...(await undo(Number.POSITIVE_INFINITY, false)).kill.seen];
      expect(changes).toContain("startApp");
      for (const [i, change] of changes.entries()) {
        for (const after of [false, true]) {
          const where = `cut ${after ? "after" : "before"} ${change} (${i + 1})`;
          const h = await undo(i + 1, after);
          expect(h.kill.dead, where).toBe(true);
          Object.assign(h.kill, { at: Number.POSITIVE_INFINITY, after: false, dead: false });
          h.hosts.fail = undefined;
          // A move that is being aborted can only be aborted.
          const aborting = (await planOf(h)).retarget?.abort !== undefined;
          const result = await (aborting ? abort : act)(h).catch((e: Error) => e.message);
          expect(result, where).toMatchObject({ done: true });
          const back = aborting || act === abort;
          expect([old(h).app, h.oldBeside.run], where).toEqual([back, back]);
          if (!back) expect(h.runs, where).toEqual({ web: 1, ...every });
          expect(h.clashes, where).toEqual([]);
        }
      }
    },
  );

  const moves = both.flatMap((one) =>
    (["goes on", "is aborted"] as const).map((then) => ({ ...one, then })),
  );

  it.each(moves)(
    "never run on both sides when a move is cut anywhere: $cloud, with a database: $postgres, then it $then",
    async ({ cloud, postgres, then }) => {
      const prepare = async () => {
        const h = await cloudHarness({ cloud, ...all, postgres });
        await run(h, { to: cloud });
        await h.merge();
        h.kill.seen.length = 0;
        return h;
      };
      const whole = await prepare();
      expect(await run(whole)).toMatchObject({ step: "switched", done: true });
      const { seen } = whole.kill;
      expect(seen.lastIndexOf("startApp")).toBeGreaterThan(seen.indexOf(STOP_OLD));
      for (const [i, change] of seen.entries()) {
        for (const after of [false, true]) {
          const where = `cut ${after ? "after" : "before"} ${change} (${i + 1})`;
          const h = await prepare();
          Object.assign(h.kill, { at: i + 1, after });
          await run(h).catch(() => undefined);
          expect(h.kill.dead, where).toBe(true);
          Object.assign(h.kill, { at: Number.POSITIVE_INFINITY, after: false, dead: false });
          const goesOn = then === "goes on";
          const result = await (goesOn ? run : abort)(h).catch((e: Error) => e.message);
          expect(result, where).toMatchObject({ done: true });
          expect([old(h).app, h.oldBeside.run], where).toEqual([!goesOn, !goesOn]);
          if (goesOn) expect(h.runs, where).toEqual({ web: 1, ...every });
          expect(h.clashes, where).toEqual([]);
        }
      }
    },
  );

  it.each(["aws", "azure", "gcp"] as const)(
    "never work on the data before the switch, so a cut run goes back without loss: %s",
    async (cloud) => {
      const prepare = async () => {
        const h = await cloudHarness({ cloud, ...all });
        await run(h, { to: cloud });
        await h.merge();
        h.kill.seen.length = 0;
        return h;
      };
      const whole = await prepare();
      expect(await run(whole)).toMatchObject({ step: "switched", done: true });
      const { seen } = whole.kill;
      const copied = seen.indexOf("runDataTask load");
      const written = seen.findIndex((name) => name.startsWith("Cloudflare"));
      expect(copied).toBeGreaterThanOrEqual(0);
      // The first one that is cut before the records' change dies right after `migrated`.
      expect(written).toBeGreaterThan(copied);
      expect(seen.lastIndexOf("startApp")).toBeGreaterThan(written);
      for (let at = copied; at <= written; at++) {
        for (const after of [false, true]) {
          const where = `cut ${after ? "after" : "before"} ${seen[at]} (${at + 1})`;
          const h = await prepare();
          Object.assign(h.kill, { at: at + 1, after });
          await run(h).catch(() => undefined);
          expect(h.kill.dead, where).toBe(true);
          if (at === written) expect((await planOf(h)).retarget?.step, where).toBe("migrated");
          expect(h.runs, where).toMatchObject(none);
          Object.assign(h.kill, { at: Number.POSITIVE_INFINITY, after: false, dead: false });
          const asked = h.handler.requests.length;
          expect(await abort(h), where).toMatchObject({ step: "aborted", done: true });
          backAtOld(h, where);
          // Nothing newer is at the cloud, unless visitors may have been there.
          const phrases = h.handler.requests.slice(asked).map((one) => one.confirmPhrase ?? "");
          expect(
            phrases.filter((phrase) => phrase.startsWith("lose")),
            where,
          ).toEqual([]);
          expect(h.clashes, where).toEqual([]);
        }
      }
    },
  );

  it("may lose work on Azure only after the switch, when the last deploy reached one of them", async () => {
    const h = await cloudHarness({ cloud: "azure", ...all });
    await run(h, { to: "azure" });
    await h.merge();
    const { waitForWorkflowRun } = h.github;
    h.github.waitForWorkflowRun = async (...input) => {
      if (Object.values(h.runs.workers).some((count) => count > 0)) {
        h.filled.add("mailer");
        h.deploys.conclusion = "failure";
      }
      return waitForWorkflowRun(...input);
    };
    const error = await caught(run(h));
    expect(`${error.message} ${error.hint}`).toContain("mailer, reports and nightly may not yet");
    expect((await planOf(h)).retarget?.step).toBe("switched");
    expect([...h.filled]).toEqual(["mailer"]);
    expect([old(h).app, h.runs.web]).toEqual([false, 1]);
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    const asked = h.handler.requests.find(({ title }) => title.startsWith("Go back to"));
    expect(asked?.details).toContain("What the app wrote on Azure is lost with that");
    backAtOld(h, "");
    expect(h.clashes).toEqual([]);
  });

  it("wait on the cloud for the switch when the old app can't come back before it", async () => {
    const h = await cloudHarness({ ...all, dns: "other" });
    h.byHand.proved = true;
    await run(h, { to: "aws" });
    await h.merge();
    const usual = refuse(h, "Switch shop");
    h.hosts.fail = (_host, op) => (op === "start app" ? new Error("no such image") : undefined);
    expect((await caught(run(h))).message).toContain("The app runs on AWS again");
    expect(h.runs).toEqual({ web: 1, ...none });
    h.hosts.fail = undefined;
    usual();
    h.byHand.moved = true;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.runs).toEqual({ web: 1, ...every });
    expect(h.clashes).toEqual([]);
  });

  it("get the version on Azure that a deploy left them out of", async () => {
    const h = await cloudHarness({ cloud: "azure", ...all });
    expect(await toSwitch(h, { to: "azure" })).toMatchObject({ step: "switched", done: true });
    // A way back that is undone stops them and starts them again: a push between the two missed them.
    h.hosts.fail = (_host, op) => (op === "start app" ? new Error("no such image") : undefined);
    await caught(abort(h));
    h.hosts.fail = undefined;
    h.filled.clear();
    const deploys = h.app.saw.length;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.app.saw.slice(deploys)).toEqual([DATA]);
    expect([...h.filled].sort()).toEqual(names);
    expect(h.runs).toEqual({ web: 1, ...every });
    // Once they have it, no run deploys again.
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.app.saw).toHaveLength(deploys + 1);
  });

  it("get the app on Azure after a second window too, when the first switch was declined", async () => {
    const h = await cloudHarness({ cloud: "azure", ...all, dns: "other" });
    h.byHand.proved = true;
    await run(h, { to: "azure" });
    await h.merge();
    const usual = refuse(h, "Switch shop");
    expect((await caught(run(h))).message).toContain("Nothing was switched");
    expect([old(h).app, h.runs.web, h.filled.size]).toEqual([true, 0, 0]);
    usual();
    h.handler.answer = (request) => {
      if (request.title.startsWith("Switch shop")) h.byHand.moved = true;
      return request.confirmPhrase === undefined
        ? true
        : { approved: true, confirmation: request.confirmPhrase };
    };
    const deploys = h.app.saw.length;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.app.saw.slice(deploys)).toEqual([DATA, DATA]);
    expect([...h.filled].sort()).toEqual(names);
    expect(h.clashes).toEqual([]);
  });

  it("get the app on Azure in the next run when the last deploy fails", async () => {
    const h = await cloudHarness({ cloud: "azure", ...all, postgres: false });
    await run(h, { to: "azure" });
    await h.merge();
    const { waitForWorkflowRun } = h.github;
    h.github.waitForWorkflowRun = async (...input) => {
      if (!old(h).app) h.deploys.conclusion = "failure";
      return waitForWorkflowRun(...input);
    };
    const error = await caught(run(h));
    expect(`${error.message} ${error.hint}`).toContain("mailer, reports and nightly may not yet");
    expect(h.filled.size).toBe(0);
    h.github.waitForWorkflowRun = waitForWorkflowRun;
    h.deploys.conclusion = "success";
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect([...h.filled].sort()).toEqual(names);
  });

  it("are named with the last deploy they need on Azure", async () => {
    const h = await cloudHarness({ cloud: "azure", ...all });
    let said = "";
    const confirmStart = async ({ changes }: { changes: readonly string[] }) => {
      said = changes.join("\n");
      return true;
    };
    await run(h, { to: "azure", confirmStart });
    expect(said).toContain("mailer, reports and nightly stay stopped on Azure until the switch");
    expect(said).toContain(
      "from the start of the maintenance window until then they run on neither",
    );
    expect(said).toContain("After the switch one more deploy gives them the app");
    await h.merge();
    await run(h);
    const window = h.handler.requests.find(({ title }) => title.startsWith("Maintenance"));
    expect(window?.details).toContain(
      "After the switch, once the app answers its visitors on Azure",
    );
    expect(window?.details).toContain("starts mailer, reports and nightly there and deploys once");
    expect(window?.details).toContain("From step 1 until then mailer, reports and nightly run on");
    // The last deploy is no downtime.
    const alone = await cloudHarness({ cloud: "azure" });
    await toSwitch(alone, { to: "azure" });
    const other = alone.handler.requests.find(({ title }) => title.startsWith("Maintenance"));
    expect(window?.title).toBe(other?.title);
  });

  it.each(["azure", "gcp"] as const)(
    "come along when only the code has them yet: %s",
    async (cloud) => {
      const h = await cloudHarness({ cloud });
      const file = h.paths.files.architecture;
      const architecture = await readArtifact("architecture", file);
      const cronJobs = [{ schedule: "0 5 * * *", command: "php cron.php", source: "cron.php" }];
      const facts = { ...architecture.facts, cronJobs } as typeof architecture.facts;
      await writeArtifact("architecture", file, { ...architecture, facts });
      await run(h, { to: cloud });
      expect((await planOf(h)).processes.cron.map(({ name }) => name)).toEqual(["cron"]);
      expect(h.kill.seen).toContain("stopApp");
    },
  );

  it("are refused before anything is made when the cloud can't time a job", async () => {
    const h = await cloudHarness({ cloud: "azure" });
    const file = h.paths.files.architecture;
    const architecture = await readArtifact("architecture", file);
    const cronJobs = [{ schedule: "0 0 1 * 1", command: "php cron.php", source: "cron.php" }];
    const facts = { ...architecture.facts, cronJobs } as typeof architecture.facts;
    await writeArtifact("architecture", file, { ...architecture, facts });
    const error = await caught(run(h, { to: "azure" }));
    expect(`${error.message} ${error.hint}`).toContain("0 0 1 * 1");
    expect(h.applied).toEqual([]);
    expect((await planOf(h)).target).toEqual(h.plan.target);
  });
});

describe.skipIf(!findExecutable("git"))("a domain changed by hand during a move (#607)", () => {
  it.each(["aws", "azure", "gcp"] as const)(
    "loses no record on %s while the move can still go back",
    async (cloud) => {
      const h = await cloudHarness({ cloud });
      const before = visits(h);
      // The infrastructure is there and the record that proves the domain, and nothing after them.
      Object.assign(h.kill, { on: "Cloudflare", after: true });
      await run(h, { to: cloud }).catch(() => undefined);
      expect(h.kill.dead).toBe(true);
      Object.assign(h.kill, { on: undefined, after: false, dead: false });
      const at = () =>
        h.zone.records
          .filter(({ name }) => name.endsWith(DOMAIN))
          .map(({ type, name, content }) => `${type} ${name} ${content}`);
      const records = at();
      expect(records.length).toBeGreaterThan(before.length);

      const plan = await planOf(h);
      await writeArtifact("plan", h.paths.files.plan, {
        ...plan,
        dns: { ...plan.dns, domain: "store.example.com" },
      });
      await run(h).catch(() => undefined);
      expect(everythingPrinted(h)).toContain(`${APP} leaves ${DOMAIN} during its move`);
      expect(at()).toEqual(expect.arrayContaining(records));
      expect(h.handler.requests.filter(({ title }) => title.startsWith("Delete the"))).toEqual([]);

      await writeArtifact("plan", h.paths.files.plan, {
        ...(await planOf(h)),
        dns: plan.dns,
      });
      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      expect(visits(h)).toEqual(before);
      expect(old(h)).toMatchObject({ app: true, db: DATA });
    },
  );
});
