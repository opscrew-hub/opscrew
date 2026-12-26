/**
 * Findings 18 to 30 of the moves' reviews, asked of the way back from a cloud, and the first two of
 * that way's own review (A and B).
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnServer } from "../shared";
import { deleteSnapshot } from "../snapshot/delete";
import { takeSnapshot } from "../snapshot/take";
import { createdServerFacts, ED25519_FINGERPRINT, secondAppRecord } from "../testing";
import { caught, crashOn, everythingPrinted, run } from "./__fixtures__/assert";
import { planOf } from "./__fixtures__/cloud";
import { type BackHarness, type BackHarnessOptions, backHarness } from "./__fixtures__/cloud-back";
import { abortRetarget, givenUpServer } from "./index";
import { movingDeps } from "./managed-side";

const abort = (h: BackHarness) => {
  h.undoing.on = true;
  return abortRetarget(h.deps, { services: h.services, confirm: h.confirm }).finally(() => {
    h.undoing.on = false;
  });
};

async function ready(options: BackHarnessOptions = {}): Promise<BackHarness> {
  const h = await backHarness(options);
  expect(await run(h, { to: h.to })).toMatchObject({ step: "created", done: false });
  await h.merge();
  return h;
}

async function switched(): Promise<BackHarness> {
  const h = await ready();
  expect(await run(h)).toMatchObject({ step: "switched", done: true });
  return h;
}

/** Says no to the switch, after `first`; whether a window was asked for before is forgotten. */
async function declined(h: BackHarness, first: () => void = () => undefined): Promise<void> {
  const { answer } = h.handler;
  h.handler.answer = (request) => {
    if (!request.title.startsWith("Switch ")) return answer(request);
    first();
    return false;
  };
  await caught(run(h));
  h.handler.answer = answer;
  h.handler.requests.length = 0;
}

/** Says no whenever a title has `text`; the call it returns ends that. */
function refuse(h: BackHarness, text: string): () => void {
  const { answer } = h.handler;
  h.handler.answer = (request) => !request.title.includes(text) && answer(request);
  return () => {
    h.handler.answer = answer;
  };
}

/** How the question begins whether the app at the cloud is off, which only the user can know. */
const OFF = ", without the app on AWS";
/** And how whether what only one side has may go. */
const LOSS = "without the newer data on";
const NEWER = /^lose the newer data on /m;
const phrases = (h: BackHarness) =>
  h.handler.requests.flatMap(({ confirmPhrase }) => confirmPhrase ?? []);

const file = (h: BackHarness) => join(movingDeps(h.deps).paths.stateDir, "move.json");
const recordOf = async (h: BackHarness) => JSON.parse(await readFile(file(h), "utf8"));

const running = (h: BackHarness) => ({ server: h.host().app, cloud: h.runs.web > 0 });

/** The app on the server starts without OpsCrew: a reboot, a deploy or a person. */
function startServer(h: BackHarness): void {
  h.host().app = true;
  for (const container of h.hosts.docker(h.server.ipv4).containers.values()) {
    if (container.labels["com.docker.compose.service"] !== "app") continue;
    Object.assign(container, { state: "running", startedAt: "2026-12-01T00:00:00Z" });
  }
}

/** A run that was killed after the window, right before it changed the domain's records. */
async function cutSwitch(): Promise<BackHarness> {
  const h = await ready();
  Object.assign(h.kill, { on: "Cloudflare", after: false });
  await run(h).catch(() => undefined);
  expect(h.kill.dead).toBe(true);
  Object.assign(h.kill, { on: undefined, dead: false });
  expect(running(h)).toEqual({ server: true, cloud: false });
  return h;
}

/** A move that ended its switch at the user's own DNS, with the domain there. */
async function switchedByHand(options: BackHarnessOptions = {}): Promise<BackHarness> {
  const h = await ready({ dns: "other", ...options });
  h.byHand.moved = false;
  expect(await run(h)).toMatchObject({ step: "switched", done: true });
  return h;
}

describe.skipIf(!findExecutable("git"))("which side runs on the way back from a cloud", () => {
  it("18: an undone way back starts the server's app on the data it had", async () => {
    const h = await switched();
    const data = h.host().db;
    h.fail.start = "never";
    await caught(abort(h));
    expect(running(h)).toEqual({ server: true, cloud: false });
    expect(h.host().db).toBe(data);
  });

  it("19: the cloud's start whose answer was lost never leaves both running", async () => {
    const h = await switched();
    h.fail.start = "lost";
    // It started, and nobody can stop it: the user sees it run there.
    h.fail.stop = true;
    const usual = refuse(h, OFF);
    const error = await caught(abort(h));
    expect(error.message).toContain("You didn't confirm that the app on AWS is off");
    expect(running(h)).toEqual({ server: false, cloud: true });
    usual();
    Object.assign(h.fail, { start: undefined, stop: undefined });
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(h.clashes).toEqual([]);
  });

  it("19: the server's app that can't be stopped keeps the cloud's from starting", async () => {
    const h = await switched();
    h.fail.server = "docker compose stop app";
    const { hint, message } = await caught(abort(h));
    expect(message).toContain("couldn't stop the app on ");
    // It answers, so nobody is asked to say that it is off: the hint says how to give it up.
    expect(hint).toContain("delete it or switch it off for good");
    expect(phrases(h).filter((phrase) => phrase.startsWith("shop is off on "))).toEqual([]);
    expect(h.clashes).toEqual([]);
  });

  /** The user's word that the app on the new server is off. */
  const GONE = /^shop is off on (?!AWS)/;

  it.each([
    ["", undefined],
    [" without a database", false],
  ] as const)(
    "12: a server that is gone for good gives way to the cloud%s",
    async (_, postgres) => {
      const h = await ready({ beside: true, ...(postgres === undefined ? {} : { postgres }) });
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      h.die();
      h.handler.requests.length = 0;
      const { answer } = h.handler;
      h.handler.answer = (request) => !GONE.test(request.confirmPhrase ?? "") && answer(request);
      const { hint, message } = await caught(abort(h));
      expect(message).toContain("You didn't confirm that the app on ");
      expect(hint).toContain("`opscrew retarget --abort`");
      expect(running(h).cloud).toBe(false);
      h.handler.answer = answer;
      h.handler.requests.length = 0;
      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      const off = h.handler.requests.find((one) => GONE.test(one.confirmPhrase ?? ""));
      expect(off?.details).toContain("SSH at your new server's address: no answer.");
      expect(off?.details).toContain("the app there may start by itself");
      expect(phrases(h).filter((phrase) => NEWER.test(phrase))).toHaveLength(
        postgres === false ? 0 : 1,
      );
      expect(running(h)).toEqual({ server: false, cloud: true });
      expect(h.clashes).toEqual([]);
    },
  );

  it("12: so does one that is gone in the window, with no newer data to lose", async () => {
    const h = await ready();
    const append = h.audit.append.bind(h.audit);
    let window = false;
    h.fail.job = (job, name) => {
      window ||= job === "dump" && name === "move-window";
      return undefined;
    };
    h.audit.append = async (entry) => {
      if (window && entry.action.startsWith("load ")) h.die();
      await append(entry);
    };
    const { message } = await caught(run(h));
    expect(message).toContain("The maintenance window failed");
    expect(running(h)).toEqual({ server: false, cloud: true });
    expect(phrases(h).filter((phrase) => GONE.test(phrase))).toHaveLength(1);
    expect(phrases(h).filter((phrase) => NEWER.test(phrase))).toEqual([]);
    expect(await givenUpServer(h.deps, await planOf(h))).toContain("If that server comes back");
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(running(h).cloud).toBe(true);
  });

  /** The user's own server as the new side: as far as the end of the move asks it. */
  async function onOwnServer(h: BackHarness): Promise<void> {
    const plan = await planOf(h);
    const own = { mode: "vps-compose", arch: "amd64", access: "public", edge: "caddy" } as const;
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      target: { provider: "own", ...own },
    });
    h.undo.script.resources = [];
    await recordOwnServer(movingDeps(h.deps).paths, {
      host: h.server.ipv4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      hostKey: ED25519_FINGERPRINT,
    });
  }

  it.each([
    ["before the first window", false],
    ["after the switch of an app that shares nothing", true],
  ] as const)("16: a server that is gone %s doesn't keep the move from ending", async (_, sent) => {
    const h = await ready(sent ? { postgres: false } : {});
    if (sent) expect(await run(h)).toMatchObject({ step: "switched", done: true });
    h.die();
    h.handler.requests.length = 0;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(phrases(h).filter((phrase) => GONE.test(phrase))).toHaveLength(1);
    expect(running(h)).toEqual({ server: false, cloud: true });
    // Nobody could look for another app there: the approval says so, and the question before it.
    const unseen = "OpsCrew couldn't look at this server. Everything on it is deleted";
    const removals = h.handler.requests.filter(({ kind }) => kind === "iac-apply");
    expect(removals.at(-1)?.details).toContain(unseen);
    expect(h.reporter.text()).toContain(unseen);
    expect(h.reporter.text()).not.toContain("--skip-other-apps-check");
  });

  it.each([
    ["before the first window", false],
    ["after the switch of an app that shares nothing", true],
  ] as const)("16: nor does the user's own server that is gone %s", async (_, sent) => {
    const h = await ready(sent ? { postgres: false } : {});
    if (sent) expect(await run(h)).toMatchObject({ step: "switched", done: true });
    await onOwnServer(h);
    h.die();
    h.handler.requests.length = 0;
    const { next } = await abort(h);
    expect(phrases(h).filter((phrase) => GONE.test(phrase))).toHaveLength(1);
    expect(next.join("\n")).toContain(
      "the server gave no answer, so OpsCrew removed nothing there",
    );
    expect(running(h).cloud).toBe(true);
    expect((await planOf(h)).retarget).toBeUndefined();
  });

  it("16: a no to that question removes nothing, and says that the app runs at the cloud", async () => {
    const h = await ready();
    h.die();
    const { answer } = h.handler;
    h.handler.answer = (request) => !GONE.test(request.confirmPhrase ?? "") && answer(request);
    const { message } = await caught(abort(h));
    expect(message).toContain("so OpsCrew removed nothing there; the app runs on AWS");
    expect(h.undo.applied).toEqual([]);
  });

  it("17: a server that was given up and is back is asked again", async () => {
    const h = await ready();
    h.die();
    const { answer } = h.handler;
    h.handler.answer = (request) => request.kind !== "iac-apply" && answer(request);
    await caught(abort(h));
    expect(await recordOf(h)).toMatchObject({ serverOff: true });
    h.revive();
    await caught(abort(h));
    expect(await recordOf(h)).toMatchObject({ serverOff: false });
    expect(await givenUpServer(h.deps, await planOf(h))).toBeUndefined();
  });

  it("18: another app found on a server that is back is never deleted with it", async () => {
    const h = await ready();
    h.others.facts = createdServerFacts([secondAppRecord()]);
    const { message, hint } = await caught(abort(h));
    expect(message).toContain("destroying the server would break it");
    expect(hint).toContain("then run `opscrew retarget --abort` again");
    expect(h.undo.applied).toEqual([]);
  });

  it("19: a server that its provider deleted is gone, whoever has its address now", async () => {
    const h = await switched();
    h.die();
    h.ports.ssh = "refused";
    h.engine.gone.add(h.server.id);
    h.handler.requests.length = 0;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    const off = h.handler.requests.find(({ confirmPhrase }) => GONE.test(confirmPhrase ?? ""));
    expect(off?.details).toContain("so it is deleted");
    expect(running(h).cloud).toBe(true);
    // There is nothing left to look at.
    expect(h.reporter.text()).not.toContain("OpsCrew couldn't look at this server");
  });

  it("21: one that the destroy plan finds after all goes only after a look for other apps", async () => {
    const h = await switched();
    h.die();
    h.engine.gone.add(h.server.id);
    h.rereads.finds = true;
    h.others.facts = createdServerFacts([secondAppRecord()]);
    const { message } = await caught(abort(h));
    expect(message).toContain("destroying the server would break it");
    expect(h.undo.applied).toEqual([]);
    // Nobody can look: the approval says so.
    h.others.facts = undefined;
    h.handler.requests.length = 0;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    const unseen = "OpsCrew couldn't look at this server. Everything on it is deleted";
    const removals = h.handler.requests.filter(({ kind }) => kind === "iac-apply");
    expect(removals.at(-1)?.details).toContain(unseen);
    expect(h.reporter.text()).toContain(unseen);
  });

  it("20: a silent server that still serves behind an edge isn't given up", async () => {
    const h = await switched();
    const plan = await planOf(h);
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      security: { ...plan.security, httpAllowedFrom: "edge" },
    });
    h.die();
    Object.assign(h.host(), { app: true, caddy: true });
    h.handler.requests.length = 0;
    const { hint } = await caught(abort(h));
    expect(hint).toContain("delete it or switch it off for good");
    expect(phrases(h).filter((phrase) => GONE.test(phrase))).toEqual([]);
    expect(h.clashes).toEqual([]);
  });

  it("12: stops a script with that question", async () => {
    const h = await switchedByHand({ interactive: true });
    h.die();
    h.byHand.moved = true;
    h.deps.interactive = false;
    const usual = h.handler.answer;
    h.undoing.on = true;
    const shown = await abortRetarget(h.deps, { services: h.services, confirm: h.confirm });
    const hash = shown.pendingPlanHash ?? "";
    const { hint } = await caught(
      abortRetarget(h.deps, { services: h.services, confirm: h.confirm, approvePlanHash: hash }),
    );
    expect(hint).toMatch(
      /run that in a terminal: .*typing "shop is off on .*lose the newer data on /,
    );
    h.deps.interactive = true;
    h.handler.answer = usual;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(running(h)).toEqual({ server: false, cloud: true });
  });

  it("20: a whole copy on the server goes on when the cloud's app can't start again", async () => {
    const h = await ready();
    Object.assign(h.fail, { dns: true, start: "never" });
    const { message } = await caught(run(h));
    expect(message).toContain("could not start the app on AWS again");
    expect(message).not.toContain("offline");
    expect(running(h)).toEqual({ server: true, cloud: false });
    h.fail.dns = false;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it("21: the server's app starts again when the cloud dies after its app was started", async () => {
    const h = await switched();
    h.app.deployed = false;
    h.fail.stop = true;
    // The user confirms by typing that the app there is off.
    const { message } = await caught(abort(h));
    expect(message).toContain("The app runs on ");
    const asked = h.handler.requests.find(({ title }) => title.includes(OFF));
    expect(asked).toMatchObject({ confirmPhrase: "shop is off on AWS" });
    expect(asked?.details).toContain("in AWS's console");
    expect(h.host().app).toBe(true);
  });

  it("changes nothing where the cloud doesn't answer", async () => {
    const h = await switched();
    h.fail.status = true;
    const seen = h.kill.seen.length;
    const { hint, message } = await caught(abort(h));
    expect(message).toContain("AWS doesn't answer (the sign-in ended)");
    expect(message).toContain("Nothing was changed");
    expect(hint).toContain("Check your sign-in to AWS");
    // It is asked to stop, as it is, and the server's app to run, as it does.
    expect(h.kill.seen.slice(seen)).toEqual(["stopApp", "docker compose up -d app"]);
    expect(running(h)).toEqual({ server: true, cloud: false });
    expect(h.handler.requests.some(({ title }) => title.startsWith("Go back to"))).toBe(false);
    h.fail.status = undefined;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
  });

  it.each(["goes on", "is aborted"])(
    "20: a window that was cut with its copy whole goes on where the cloud's app can't start: it %s",
    async (then) => {
      const h = await ready();
      // The deploy that starts the app on the server is the first thing after the copy.
      const { dispatchWorkflow } = h.github;
      h.github.dispatchWorkflow = async (...input) => {
        if ((await recordOf(h)).turn?.copy !== "whole")
          return dispatchWorkflow.apply(h.github, input);
        h.kill.dead = true;
        throw new Error("killed");
      };
      await run(h).catch(() => undefined);
      h.github.dispatchWorkflow = dispatchWorkflow;
      h.kill.dead = false;
      expect((await recordOf(h)).turn).toMatchObject({ copy: "whole", from: "stopped" });
      h.fail.start = "never";
      if (then === "is aborted") {
        const { hint, message } = await caught(abort(h));
        expect(message).toContain("has a whole copy of its data");
        expect(hint).toContain("`opscrew retarget` goes on to ");
      }
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(running(h)).toEqual({ server: true, cloud: false });
      expect(h.clashes).toEqual([]);
    },
  );

  it("A: a no after the user's own record was changed stops nothing", async () => {
    const h = await ready({ dns: "other" });
    await declined(h, () => {
      h.byHand.moved = false;
    });
    expect(running(h)).toEqual({ server: true, cloud: false });
  });

  it("A: --abort after it deletes no server that the domain leads to", async () => {
    const h = await ready({ dns: "other" });
    await declined(h, () => {
      h.byHand.moved = false;
    });
    await abort(h).catch(() => undefined);
    expect(h.undo.applied).toEqual([]);
  });

  it("A: no new window replaces what visitors wrote on the server", async () => {
    const h = await ready({ dns: "other" });
    await declined(h);
    // OpsCrew stopped the app there, and a deploy started it again.
    startServer(h);
    h.byHand.moved = false;
    expect((await caught(run(h))).message).toContain("would replace what visitors wrote there");
    expect(h.handler.requests.map(({ title }) => title).join()).not.toContain("Maintenance");
  });

  it("B: the window's failure starts nothing beside an app that can't be stopped", async () => {
    const h = await ready();
    h.fail.job = (job, name) => {
      if (job === "dump" && name === "move-window") h.fail.server = "docker compose stop app";
      return undefined;
    };
    crashOn(h, "retarget migrated");
    await caught(run(h));
    expect(h.host().app).toBe(true);
    expect(h.clashes).toEqual([]);
  });

  it("B: nor does a switch that was declined", async () => {
    const h = await ready({ dns: "other" });
    await declined(h, () => {
      h.fail.server = "docker compose stop app";
    });
    expect(h.host().app).toBe(true);
    expect(h.clashes).toEqual([]);
  });

  it("22: no text says that an app serves which a cut way back stopped", async () => {
    const h = await switched();
    Object.assign(h.kill, { on: "docker compose stop app", after: true });
    const { message } = await caught(abort(h));
    expect(message).toContain("Your app is offline");
    expect(message).not.toMatch(/ runs on | still serves/);
    Object.assign(h.kill, {
      at: Number.POSITIVE_INFINITY,
      on: undefined,
      after: false,
      dead: false,
    });
    expect(running(h)).toEqual({ server: false, cloud: false });
    // The cut run had begun to start it again: the next one does.
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(running(h)).toEqual({ server: true, cloud: false });
  });

  it("24: leads nobody back to a cloud that doesn't answer, without a database too", async () => {
    const h = await ready({ postgres: false });
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(running(h)).toEqual({ server: true, cloud: false });
    h.app.deployed = false;
    expect((await caught(abort(h))).message).toContain("didn't answer its health check");
    expect(h.host().app).toBe(true);
    expect(h.atCloud()).toBe(false);
    expect(h.undo.applied).toEqual([]);
    h.app.deployed = true;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(h.runs.web).toBe(1);
  });

  it("25: stops the server's app again at each repeat, when a deploy started it", async () => {
    const h = await switchedByHand();
    expect((await abort(h)).done).toBe(false);
    expect(running(h)).toEqual({ server: false, cloud: true });
    startServer(h);
    expect((await abort(h)).done).toBe(false);
    expect(running(h)).toEqual({ server: false, cloud: true });
    // Also while it waits for the record.
    const { sleep } = h.services;
    let started = false;
    h.services.sleep = async (ms) => {
      if (!started) startServer(h);
      started = true;
      return sleep?.(ms);
    };
    expect((await abort(h)).done).toBe(false);
    expect(started).toBe(true);
    expect(running(h)).toEqual({ server: false, cloud: true });
    expect(everythingPrinted(h)).toContain("was started again since OpsCrew stopped it");
  });

  it("25: stops it again in the next window that fails", async () => {
    const h = await ready();
    h.fail.job = (job, name) => (job === "dump" && name === "move-window" ? "server" : undefined);
    await caught(run(h));
    expect(running(h)).toEqual({ server: false, cloud: true });
    startServer(h);
    await caught(run(h));
    expect(running(h)).toEqual({ server: false, cloud: true });
  });

  it("25: asks before it switches over what the cloud's app wrote when it ran again", async () => {
    const h = await cutSwitch();
    h.runs.web = 1;
    const usual = refuse(h, LOSS);
    const { message } = await caught(run(h));
    expect(message).toContain("what only AWS has may be lost");
    // The cloud has all of it, so it serves on.
    expect(running(h)).toEqual({ server: false, cloud: true });
    expect(h.atCloud()).toBe(true);
    usual();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(running(h)).toEqual({ server: true, cloud: false });
  });

  it("25: asks nothing more when it goes on after a cut and nothing ran there", async () => {
    const h = await cutSwitch();
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(phrases(h).join("\n")).not.toMatch(NEWER);
    expect(h.clashes).toEqual([]);
  });

  it("25: copies again when the cloud's app was started during the copy", async () => {
    const h = await ready();
    h.fail.job = (job, name) => {
      if (job === "dump" && name === "move-window") h.runs.web = 1;
      return undefined;
    };
    const { message } = await caught(run(h));
    expect(message).toContain("was started again while its data was copied");
    expect(running(h)).toEqual({ server: false, cloud: true });
    h.fail.job = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it("25: an abort's approval doesn't cover what the server's app writes after it", async () => {
    const h = await switchedByHand();
    const data = h.host().db;
    expect((await abort(h)).done).toBe(false);
    startServer(h);
    const usual = refuse(h, LOSS);
    const { message } = await caught(abort(h));
    expect(message).toMatch(/You didn't confirm that what only .+ has may be lost/);
    expect(message).toContain("is stopped");
    // Neither side's data went, and the cloud's app serves on.
    expect(running(h)).toEqual({ server: false, cloud: true });
    expect(h.host().db).toBe(data);
    expect(h.undo.applied).toEqual([]);
    usual();
    h.byHand.moved = true;
    expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
    expect(h.clashes).toEqual([]);
  });

  it("26: asks for what the server has when a switch at the user's own DNS is declined", async () => {
    // From this computer the domain still leads to the cloud: that proves nothing.
    const h = await ready({ dns: "other" });
    const usualAnswer = refuse(h, "Switch shop");
    await caught(run(h));
    usualAnswer();
    expect(phrases(h).some((phrase) => NEWER.test(phrase))).toBe(true);
    const kept = await ready({ dns: "other" });
    refuse(kept, "Switch shop");
    const usual = refuse(kept, LOSS);
    const { message } = await caught(run(kept));
    expect(message).toMatch(/what only .+ has may be lost/);
    expect(running(kept)).toEqual({ server: true, cloud: false });
    usual();
    // The record was shown: the way back asks for its approval.
    refuse(kept, "Go back to");
    expect((await caught(abort(kept))).message).toContain("was not approved");
    expect(running(kept)).toEqual({ server: true, cloud: false });
    expect(kept.undo.applied).toEqual([]);
  });

  it("28: stops on a computer without the move's record of what runs", async () => {
    const h = await cutSwitch();
    const { turn: _turn, ...record } = await recordOf(h);
    await writeFile(file(h), JSON.stringify(record));
    expect((await caught(abort(h))).message).toContain(
      "This computer doesn't have the move's own files",
    );
    expect(running(h)).toEqual({ server: true, cloud: false });
  });

  it("30: says that the server's app may still run where it couldn't be stopped", async () => {
    const h = await switchedByHand({ postgres: false });
    h.fail.server = "docker compose stop app";
    const { done, next } = await abort(h);
    expect(done).toBe(false);
    expect(next[0]).toContain("OpsCrew couldn't stop the one on ");
    expect(everythingPrinted(h)).toContain("OpsCrew couldn't stop the app on ");
    expect(running(h)).toEqual({ server: true, cloud: true });
    h.fail.server = undefined;
    expect((await abort(h)).next[0]).toContain("is stopped on ");
    expect(running(h)).toEqual({ server: false, cloud: true });
  });

  it("23: takes and deletes no snapshot while the app moves", async () => {
    const h = await ready();
    const { services } = h;
    expect((await caught(takeSnapshot(h.deps, { services }))).message).toContain(
      "while the app moves",
    );
    expect(
      (await caught(deleteSnapshot(h.deps, "20261225T100000Z", { services }))).message,
    ).toContain("while the app moves");
  });
});
