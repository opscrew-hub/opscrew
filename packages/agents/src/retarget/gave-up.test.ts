/**
 * An ordinary move whose old side dies on the way (feature 105, US6 and decision 12): `--finish`
 * after the switch, `--abort` before the data's copy, and the switch itself once the new side has
 * the data. Each move really runs up to the point where its old side dies. From then on everything
 * that reaches for it throws and is listed in `touched`; only the look for it may ask, and finds
 * silence.
 */
import { findExecutable } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readServerAddresses, updateServerAddresses } from "../shared";
import {
  DOMAIN,
  type MoveHarness,
  moveHarness,
  NEW_SERVERS,
  OLD_IDS,
  OLD_IPV4,
  ScriptedRunner,
} from "../testing";
import { caught, crashAfter, crashOn, expectGated, moveOnDisk, run } from "./__fixtures__/assert";
import { NEW_IPV4, pairHarness } from "./__fixtures__/pairs";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";
import { isServerLostRequest } from "./lost";
import { runRetarget } from "./run";
import type { GiveUpOptions, RetargetServices } from "./types";

const LOST: GiveUpOptions = { serverLost: "app" };

/** The old side of `h`'s move is gone from now on; at its provider too, unless `listed`. */
function dies(h: MoveHarness, own: RetargetServices = h.services, listed = false) {
  const touched: string[] = [];
  const reach = (what: string): never => {
    touched.push(what);
    throw new Error(`${what}: the old side was asked`);
  };
  const names = (args: readonly string[]) => args.some((arg) => arg.includes(OLD_IPV4));
  const { streams, runner, fetch } = h.deps;
  h.deps.streams = {
    open: (command, args, options) => {
      if (names(args)) reach("its Docker");
      return (streams ?? h.hosts.streams).open(command, args, options);
    },
  };
  h.deps.runner = new ScriptedRunner(async (command, args, options) => {
    if (["ssh", "scp", "ssh-keyscan"].includes(command) && names(args)) reach(command);
    return runner.run(command, args, options);
  });
  h.deps.fetch = async (input, init) => {
    const { hostname } = new URL(String(input));
    if (hostname === OLD_IPV4) reach("its HTTP");
    if (hostname === DOMAIN && h.engine.dnsServer()?.ipv4 === OLD_IPV4) {
      throw new TypeError("fetch failed");
    }
    return fetch(input, init);
  };
  const id = OLD_IDS.hetzner;
  if (!listed) h.engine.gone.add(id);
  Object.assign(h.engine, { stateResources: async () => h.engine.serverResources() });
  const hetzner = own.servers?.hetzner;
  const services: RetargetServices = {
    ...own,
    remote: (ip) =>
      ip === OLD_IPV4
        ? { host: ip, run: async () => reach("ssh as deploy") }
        : (own.remote ?? h.hosts.remote)(ip),
    ...(hetzner === undefined
      ? {}
      : {
          servers: {
            ...own.servers,
            hetzner: {
              ...hetzner,
              findAppServers: async () => (listed ? [{ id, name: "shop", status: "off" }] : []),
            },
          },
        }),
    lostProbe: {
      port: async (host) => (host === "github.com" ? "open" : "silent"),
      web: async () => ({ kind: "silent" }),
    },
  };
  return {
    touched,
    finish: (more: GiveUpOptions = LOST) =>
      finishRetarget(h.deps, { services, confirm: h.confirm, ...more }),
    abort: (more: GiveUpOptions = LOST) =>
      abortRetarget(h.deps, { services, confirm: h.confirm, ...more }),
    move: (more: GiveUpOptions = LOST) => runRetarget(h.deps, { services, ...more }),
  };
}

const planOf = (h: MoveHarness) => readArtifact("plan", h.paths.files.plan);
const words = (h: MoveHarness) => h.handler.requests.filter(isServerLostRequest);

const NEW_AT = NEW_SERVERS.digitalocean.ipv4;
/** The app runs on the new side alone, on the data the window copied. */
const servesOnCopy = (h: MoveHarness, db = "orders before the move") => {
  expect(h.hosts.host(NEW_AT)).toMatchObject({ app: true, db });
  expect(h.hosts.host(NEW_AT).marker).toBeUndefined();
  expect(h.hosts.host(OLD_IPV4).app).toBe(false);
};

/** A move that broke off right after `step`. */
async function stoppedAfter(step: string): Promise<MoveHarness> {
  const h = await moveHarness();
  crashAfter(h, step);
  await expect(run(h)).rejects.toThrow("interrupted");
  return h;
}

describe.skipIf(!findExecutable("git"))("an ordinary move whose created server dies", () => {
  it("is finished after the switch, and what the server left goes by the typed name", async () => {
    const h = await moveHarness();
    expect(await run(h)).toMatchObject({ step: "switched" });
    const old = dies(h);
    const done = await old.finish();
    expect(done).toMatchObject({ step: "finished", done: true });
    expect(words(h)).toHaveLength(1);
    expect(words(h)[0]).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    expect(words(h)[0]?.title).toBe("The app's server is lost: finish the move of shop without it");
    expect(Object.keys(h.engine.state.servers)).toEqual(["server"]);
    expect((await planOf(h)).retarget).toBeUndefined();
    expect((await readServerAddresses(h.paths)).retarget).toBeUndefined();
    expectGated(h.events, true);
    expect(old.touched).toEqual([]);
  });

  it("is undone before the copy: the new server goes, and the state is as before the move", async () => {
    const h = await stoppedAfter("created");
    const old = dies(h);
    const undone = await old.abort();
    expect(undone).toMatchObject({ step: "aborted", done: true });
    expect(undone.next.join("\n")).toContain("`opscrew retarget --to <target> --server-lost app`");
    expect(h.engine.state.servers).toMatchObject({ server: { id: OLD_IDS.hetzner } });
    expect(Object.keys(h.engine.state.servers)).toEqual(["server"]);
    // A push can't reach the new server any more.
    expect(h.github.secrets.get("OPSCREW_HOST")).toBe(OLD_IPV4);
    const plan = await planOf(h);
    expect(plan.retarget).toBeUndefined();
    expect(plan.target.provider).toBe("hetzner");
    const { deployment, retarget } = await readServerAddresses(h.paths);
    expect(deployment?.ipv4).toBe(OLD_IPV4);
    expect(retarget).toBeUndefined();
    expect(words(h)[0]?.details).toContain("goes with it. That was only a first copy.");
    expectGated(h.events, true);
    expect(old.touched).toEqual([]);
  });

  it("an abort that breaks off goes on without asking the user again", async () => {
    const h = await stoppedAfter("created");
    const old = dies(h);
    crashOn(h, "retarget abort new-removed");
    await expect(old.abort()).rejects.toThrow("interrupted");
    expect(await moveOnDisk(h)).toMatchObject({ abort: { step: "new-removed" } });
    expect(await old.abort()).toMatchObject({ step: "aborted", done: true });
    expect(words(h)).toHaveLength(1);
    expect(old.touched).toEqual([]);
  });

  it("goes on to the switch once the new side has the data, and never back", async () => {
    const h = await stoppedAfter("migrated");
    const old = dies(h);
    const refused = await caught(old.abort());
    expect(refused.message).toContain("The new side has all of the app's data already");
    expect(refused.hint).toContain("`opscrew retarget --server-lost app`");

    // A switch that isn't approved keeps the copy: the old app is not started again.
    const yes = h.handler.answer;
    h.handler.answer = (request) => (request.kind === "iac-apply" ? false : yes(request));
    const stopped = await caught(old.move());
    expect(stopped.message).toContain("Your app stays offline until it goes through.");
    expect(stopped.hint).toContain("`opscrew retarget --server-lost app`");
    expect(await moveOnDisk(h)).toMatchObject({ step: "migrated" });

    h.handler.answer = yes;
    const switched = await old.move();
    expect(switched).toMatchObject({ step: "switched", done: true });
    expect(switched.next.join("\n")).toContain("`opscrew retarget --finish --server-lost app`");
    expect(h.engine.dnsServer()?.ipv4).toBe(NEW_SERVERS[h.to].ipv4);
    expect(await old.finish()).toMatchObject({ step: "finished", done: true });
    expect(old.touched).toEqual([]);
  });

  it("is never given up while its provider lists it, and says what ends the move then", async () => {
    const h = await moveHarness();
    await run(h);
    const old = dies(h, h.services, true);
    const plan = await planOf(h);
    const error = await caught(old.finish());
    expect(error.message).toContain("is not lost.");
    expect(error.hint).toContain("Run `opscrew retarget --finish` without --server-lost");
    expect(await planOf(h)).toEqual(plan);
    expect(words(h)).toEqual([]);
    expect(old.touched).toEqual([]);
  });

  it("says which command it is where another one is meant", async () => {
    const h = await stoppedAfter("created");
    const old = dies(h);
    for (const wrong of [old.move, old.finish]) {
      const error = await caught(wrong());
      expect(error.hint).toContain("Run `opscrew retarget --abort --server-lost app`.");
    }
    expect((await caught(old.abort({ serverLost: "worker1" }))).message).toContain(
      "whose name is app",
    );
    expect((await caught(old.abort({ confirmOff: "app" }))).hint).toContain("--server-lost app");
    expect(old.touched).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("a complete copy whose old app never starts again", () => {
  /** Both ways in: each goes back towards the old app, which can't start any more. */
  const backWith = {
    "an abort": async (h: MoveHarness) => caught(dies(h).abort({})),
    "a switch that failed": async (h: MoveHarness) => {
      // Its provider still has the server, which only stopped answering.
      const old = dies(h, h.services, true);
      const yes = h.handler.answer;
      h.handler.answer = (request) => (request.kind === "iac-apply" ? false : yes(request));
      const error = await caught(old.move({}));
      h.handler.answer = yes;
      return error;
    },
  };

  it.each(Object.entries(backWith))(
    "keeps the copy after %s, and goes on from it",
    async (_what, back) => {
      const h = await stoppedAfter("migrated");
      const error = await back(h);
      expect(error.message).toContain("Your app is offline until it runs again.");
      expect(error.hint).toContain("`opscrew retarget --server-lost app`");
      expect(error.hint).not.toContain("--abort --server-lost app");
      const before = await planOf(h);

      const old = dies(h);
      const refused = await caught(old.abort());
      expect(refused.message).toContain("The new side has all of the app's data already");
      expect(refused.hint).toContain("`opscrew retarget --server-lost app`");
      expect(refused.hint).not.toContain("--abort");
      expect(await planOf(h)).toEqual(before);
      expect(h.engine.state.servers.server?.id).toBe(NEW_SERVERS.digitalocean.id);
      // Without the flag it says the same way on.
      expect((await caught(old.move({}))).hint).toContain("`opscrew retarget --server-lost app`");
      old.touched.length = 0;

      expect(await old.move()).toMatchObject({ step: "switched", done: true });
      expect(words(h)).toHaveLength(1);
      expect(words(h)[0]?.details).toContain("written there after that copy");
      servesOnCopy(h);
      expect(h.engine.dnsServer()?.ipv4).toBe(NEW_AT);
      expect(await old.finish()).toMatchObject({ step: "finished", done: true });
      expect((await readServerAddresses(h.paths)).retarget).toBeUndefined();
      expect(old.touched).toEqual([]);
    },
  );

  it("goes on after a run that broke off while it started the app on the copy", async () => {
    const h = await stoppedAfter("migrated");
    await caught(dies(h).abort({}));
    const old = dies(h);
    crashOn(h, "start the app on its copied data");
    await expect(old.move()).rejects.toThrow();
    expect(await old.move()).toMatchObject({ step: "switched", done: true });
    expect(words(h)).toHaveLength(1);
    servesOnCopy(h);
    expect(old.touched).toEqual([]);
  });

  it("is copied again when the old app did start, whatever broke off then", async () => {
    const h = await stoppedAfter("migrated");
    // The old app starts and takes an order, and the run ends before it can record that.
    h.hosts.fail = (ip, op) => {
      if (ip !== OLD_IPV4 || op !== "start app") return undefined;
      Object.assign(h.hosts.host(ip), { app: true, db: "orders after the copy" });
      return new Error("interrupted");
    };
    await caught(abortRetarget(h.deps, { services: h.services, confirm: h.confirm }));
    // The new app was stopped first: never both.
    expect(h.hosts.host(NEW_AT)).toMatchObject({ app: false, marker: "waiting" });
    h.hosts.fail = undefined;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    servesOnCopy(h, "orders after the copy");
  });

  it.each([false, true])(
    "is not trusted once the old app ran again and another window began (its record left: %s)",
    async (unrecorded) => {
      const h = await stoppedAfter("migrated");
      h.hosts.fail = (ip, op) =>
        ip === OLD_IPV4 && op === "start app"
          ? { exitCode: 1, stdout: "", stderr: "docker is not running" }
          : undefined;
      await caught(abortRetarget(h.deps, { services: h.services, confirm: h.confirm }));
      const copied = (await readServerAddresses(h.paths)).retarget?.copied;
      expect(copied).toBeDefined();
      h.hosts.fail = undefined;
      crashOn(h, "maintenance window");
      await expect(run(h)).rejects.toThrow("interrupted");
      expect(await moveOnDisk(h)).toMatchObject({ step: "deployed" });
      expect((await readServerAddresses(h.paths)).retarget?.copied).toBeUndefined();
      // Nor when that run ended before it could drop the record.
      if (unrecorded) {
        await updateServerAddresses(h.paths, (current) => ({
          ...current,
          retarget: { ...current.retarget, ...(copied === undefined ? {} : { copied }) },
        }));
      }
      const old = dies(h);
      const error = await caught(old.move());
      expect(error.message).toContain("was not copied in full yet");
      expect(error.hint).toContain("`opscrew retarget --abort --server-lost app`");
      expect(await old.abort()).toMatchObject({ step: "aborted", done: true });
      expect(old.touched).toEqual([]);
    },
  );
});

describe.skipIf(!findExecutable("git"))("an ordinary move whose server dies in the window", () => {
  it("names the way without it, and says that the new side may hold the last copy", async () => {
    const h = await moveHarness();
    crashOn(h, "maintenance window");
    await expect(run(h)).rejects.toThrow("interrupted");
    expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeDefined();
    const old = dies(h);
    const error = await caught(old.abort({}));
    expect(error.hint).toContain("`opscrew retarget --abort --server-lost app`");
    old.touched.length = 0;
    expect(await old.abort()).toMatchObject({ step: "aborted", done: true });
    expect(words(h)[0]?.details).toContain("may hold the last copy of the app's data");
    expect(old.touched).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("an ordinary move whose own server dies", () => {
  it("is finished: nothing is asked of it, and the user reads what to do if it comes back", async () => {
    const h = await pairHarness("own", "digitalocean", { step: "switched" });
    Object.assign(h.hosts.host(NEW_IPV4), { app: true, caddy: true, marker: undefined });
    if (h.engine.state.dns !== undefined) h.engine.state.dns = NEW_SERVERS.digitalocean.id;
    const old = dies(h, h.services);
    const done = await old.finish();
    expect(done).toMatchObject({ step: "finished", done: true });
    expect(done.next.join("\n")).toContain("If it is ever switched on again");
    expect(h.services.own.host.applies).toEqual([]);
    expect(h.handler.requests.map((each) => each.kind)).not.toContain("host-apply");
    expect((await readServerAddresses(h.paths)).retarget).toBeUndefined();
    expect(old.touched).toEqual([]);
  });
});
