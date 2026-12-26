/**
 * Findings 18 to 23 of the moves' third review, asked of the way back from a cloud, and the first two
 * of that way's own review (A and B): `it.fails` marks each that this direction has until the module that chooses which side may run is here.
 */
import { findExecutable } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { deleteSnapshot } from "../snapshot/delete";
import { takeSnapshot } from "../snapshot/take";
import { caught, crashOn, run } from "./__fixtures__/assert";
import { type BackHarness, type BackHarnessOptions, backHarness } from "./__fixtures__/cloud-back";
import { abortRetarget } from "./index";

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

  it.fails("19: the cloud's start whose answer was lost never leaves both running", async () => {
    const h = await switched();
    Object.assign(h.fail, { start: "lost", stop: true });
    await caught(abort(h));
    expect(running(h)).not.toEqual({ server: true, cloud: true });
  });

  it.fails("19: the server's app that can't be stopped keeps the cloud's from starting", async () => {
    const h = await switched();
    h.fail.server = "docker compose stop app";
    await abort(h).catch(() => undefined);
    expect(h.clashes).toEqual([]);
  });

  it.fails("20: a whole copy on the server goes on when the cloud's app can't start again", async () => {
    const h = await ready();
    Object.assign(h.fail, { dns: true, start: "never" });
    await caught(run(h));
    expect(running(h)).toEqual({ server: false, cloud: false });
    h.fail.dns = false;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it.fails("21: the server's app starts again when the cloud dies after its app was started", async () => {
    const h = await switched();
    h.app.deployed = false;
    h.fail.stop = true;
    // The user confirms by typing that the app there is off.
    await caught(abort(h));
    expect(h.host().app).toBe(true);
  });

  it.fails("A: a no after the user's own record was changed stops nothing", async () => {
    const h = await ready({ dns: "other" });
    await declined(h, () => {
      h.byHand.moved = false;
    });
    expect(running(h)).toEqual({ server: true, cloud: false });
  });

  it.fails("A: --abort after it deletes no server that the domain leads to", async () => {
    const h = await ready({ dns: "other" });
    await declined(h, () => {
      h.byHand.moved = false;
    });
    await abort(h).catch(() => undefined);
    expect(h.undo.applied).toEqual([]);
  });

  it.fails("A: no new window replaces what visitors wrote on the server", async () => {
    const h = await ready({ dns: "other" });
    await declined(h);
    h.byHand.moved = false;
    await run(h).catch(() => undefined);
    expect(h.handler.requests.map(({ title }) => title).join()).not.toContain("Maintenance");
  });

  it.fails("B: the window's failure starts nothing beside an app that can't be stopped", async () => {
    const h = await ready();
    h.fail.server = "docker compose stop app";
    crashOn(h, "retarget migrated");
    await caught(run(h));
    expect(h.host().app).toBe(true);
    expect(h.clashes).toEqual([]);
  });

  it.fails("B: nor does a switch that was declined", async () => {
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
    await abort(h).catch(() => undefined);
    Object.assign(h.kill, {
      at: Number.POSITIVE_INFINITY,
      on: undefined,
      after: false,
      dead: false,
    });
    expect(running(h)).toEqual({ server: false, cloud: false });
    const { message } = await caught(run(h));
    expect(message).toContain("is being aborted");
    expect(message).not.toMatch(/ runs on | still serves/);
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
