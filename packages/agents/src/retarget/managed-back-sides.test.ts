/**
 * Findings 18 to 23 of the moves' third review, asked of the way back from a cloud, and the first two
 * of that way's own review (A and B).
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { deleteSnapshot } from "../snapshot/delete";
import { takeSnapshot } from "../snapshot/take";
import { caught, crashOn, run } from "./__fixtures__/assert";
import { type BackHarness, type BackHarnessOptions, backHarness } from "./__fixtures__/cloud-back";
import { abortRetarget } from "./index";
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

/** Says no whenever a title begins with `title`; the call it returns ends that. */
function refuse(h: BackHarness, title: string): () => void {
  const { answer } = h.handler;
  h.handler.answer = (request) => !request.title.startsWith(title) && answer(request);
  return () => {
    h.handler.answer = answer;
  };
}

/** How the question begins whether the app at the cloud is off, which only the user can know. */
const OFF = "Run shop on ";

const file = (h: BackHarness) => join(movingDeps(h.deps).paths.stateDir, "move.json");
const recordOf = async (h: BackHarness) => JSON.parse(await readFile(file(h), "utf8"));

const running = (h: BackHarness) => ({ server: h.host().app, cloud: h.runs.web > 0 });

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
    await abort(h).catch(() => undefined);
    expect(h.clashes).toEqual([]);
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
    const asked = h.handler.requests.find(({ title }) => title.startsWith(OFF));
    expect(asked).toMatchObject({ confirmPhrase: "shop is off" });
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
    // The server's app is only told to run, as it does.
    expect(h.kill.seen.slice(seen)).toEqual(["docker compose up -d app"]);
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
    // The app there runs, as after a window whose end was cut.
    h.host().app = true;
    const record = await recordOf(h);
    record.turn.to = "may-run";
    await writeFile(file(h), JSON.stringify(record));
    h.byHand.moved = false;
    expect((await caught(run(h))).message).toContain("would replace what visitors wrote there");
    expect(h.handler.requests.map(({ title }) => title).join()).not.toContain("Maintenance");
  });

  it("B: the window's failure starts nothing beside an app that can't be stopped", async () => {
    const h = await ready();
    h.fail.server = "docker compose stop app";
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
