/**
 * An ordinary move whose old side dies on the way (feature 105, US6 and decision 12): `--finish`
 * after the switch, `--abort` before the data's copy, and the switch itself once the new side has
 * the data. Each move really runs up to the point where its old side dies. From then on everything
 * that reaches for it throws and is listed in `touched`; only the look for it may ask, and finds
 * silence.
 */
import type { AppServer } from "@opscrew/contracts";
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
    services,
    /** The old side runs again, and answers everything as before. */
    back() {
      Object.assign(h.deps, { streams, runner, fetch });
      h.engine.gone.delete(id);
    },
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

/**
 * Both sides of `h`'s move are gone: the old one first (`dies`), then the new one, a server at
 * DigitalOcean unless `created` is false. Nothing may reach for the new one either.
 */
function bothDie(h: MoveHarness, own: RetargetServices = h.services, created = true) {
  const old = dies(h, own);
  const { streams, runner, fetch } = h.deps;
  const reach = (what: string): never => {
    old.touched.push(`new: ${what}`);
    throw new Error(`${what}: the new side was asked`);
  };
  const names = (args: readonly string[]) => args.some((arg) => arg.includes(NEW_AT));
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
    if (new URL(String(input)).hostname === NEW_AT) reach("its HTTP");
    return fetch(input, init);
  };
  if (created) h.engine.gone.add(NEW_SERVERS.digitalocean.id);
  /** What DigitalOcean lists. */
  const listed: AppServer[] = [];
  const droplets = old.services.servers?.digitalocean;
  const host = old.services.own?.host;
  const services: RetargetServices = {
    ...old.services,
    remote: (ip) =>
      ip === NEW_AT
        ? { host: ip, run: async () => reach("ssh as deploy") }
        : (old.services.remote ?? h.hosts.remote)(ip),
    ...(droplets === undefined
      ? {}
      : {
          servers: {
            ...old.services.servers,
            digitalocean: { ...droplets, findAppServers: async () => listed },
          },
        }),
    ...(host === undefined || created
      ? {}
      : {
          own: {
            ...old.services.own,
            host: {
              inspect: async () => reach("its host adapter"),
              apply: async () => reach("its host adapter"),
            } as unknown as typeof host,
          },
        }),
  };
  return {
    touched: old.touched,
    listed,
    services,
    abort: (more: GiveUpOptions = LOST) =>
      abortRetarget(h.deps, { services, confirm: h.confirm, ...more }),
    move: (more: GiveUpOptions = LOST) => runRetarget(h.deps, { services, ...more }),
  };
}

/** Notes whether the new side's app still ran whenever the old one was started. */
function watchBoth(h: MoveHarness): boolean[] {
  const beside: boolean[] = [];
  const before = h.hosts.fail;
  h.hosts.fail = (ip, op) => {
    if (ip === OLD_IPV4 && op === "start app") beside.push(h.hosts.host(NEW_AT).app);
    return before?.(ip, op);
  };
  return beside;
}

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

  /** The old side dies, and the start on the whole copy stops half way. */
  const halfStarted = {
    "its health check failed": async (h: MoveHarness) => {
      h.hosts.fail = (ip, op) =>
        ip === NEW_AT && op === "health"
          ? { exitCode: 1, stdout: "", stderr: "connection refused" }
          : undefined;
    },
    "the run ended right after the app started": async (h: MoveHarness) => {
      let started = false;
      h.hosts.fail = (ip, op) => {
        if (ip !== NEW_AT) return undefined;
        if (started) return new Error("interrupted");
        started = op === "start app";
        return undefined;
      };
    },
  };

  it.each(
    Object.entries(halfStarted).flatMap(([what, half]) =>
      (["run", "abort"] as const).map((how) => [what, how, half] as const),
    ),
  )(
    "never runs both apps when the old server comes back: %s, then a plain %s",
    async (what, how, half) => {
      const h = await stoppedAfter("migrated");
      const old = dies(h);
      await caught(old.abort({}));
      await half(h);
      const error = await old.move().then(
        () => undefined,
        (e: unknown) => e as Error & { hint?: string },
      );
      expect(error).toBeDefined();
      expect(await moveOnDisk(h)).toMatchObject({ step: "deployed" });
      if (what === "its health check failed") {
        // It doesn't serve half checked: it waits for the next run.
        expect(h.hosts.host(NEW_AT)).toMatchObject({ app: false, marker: "waiting" });
        // And the way on when that server is gone too.
        expect(error?.hint).toContain("`opscrew retarget --abort --server-lost app`");
      }
      old.back();
      h.hosts.fail = undefined;
      const beside = watchBoth(h);
      if (how === "abort") {
        const done = await abortRetarget(h.deps, { services: h.services, confirm: h.confirm });
        expect(done).toMatchObject({ step: "aborted", done: true });
        expect(h.hosts.host(OLD_IPV4).app).toBe(true);
      } else {
        expect(await run(h)).toMatchObject({ step: "switched", done: true });
        servesOnCopy(h);
        // The old side was not given up after all: another loss asks the user again.
        expect((await readServerAddresses(h.paths)).retarget?.gaveUp).toBeUndefined();
      }
      expect(beside).toEqual([false]);
    },
  );

  it("holds the new app also when a run ended right after the move went back a step", async () => {
    const h = await stoppedAfter("migrated");
    expect(h.hosts.host(NEW_AT).app).toBe(true);
    crashOn(h, "retarget deployed");
    await expect(
      abortRetarget(h.deps, { services: h.services, confirm: h.confirm }),
    ).rejects.toThrow("interrupted");
    expect(await moveOnDisk(h)).toMatchObject({ step: "deployed" });
    const beside = watchBoth(h);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(beside).toEqual([false]);
    servesOnCopy(h);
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

describe.skipIf(!findExecutable("git"))("a move whose servers both die after the copy", () => {
  it("is undone once the user knows that the copy is lost, and deletes only what was left", async () => {
    const h = await stoppedAfter("migrated");
    const both = bothDie(h);
    const undone = await both.abort();
    expect(undone).toMatchObject({ step: "aborted", done: true });
    expect(undone.next.join("\n")).toContain("`opscrew retarget --to <target> --server-lost app`");
    expect(words(h)).toHaveLength(1);
    expect(words(h)[0]).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    expect(words(h)[0]?.details).toContain(
      "The copy of shop's data on the new Droplet on DigitalOcean is lost",
    );
    expect(words(h)[0]?.details).toContain("lists no Droplet shop");
    expect(h.engine.state.servers).toMatchObject({ server: { id: OLD_IDS.hetzner } });
    expect(Object.keys(h.engine.state.servers)).toEqual(["server"]);
    const deleted = h.events.flatMap((e) => (e.type === "apply" ? e.deletes : []));
    expect(deleted).toContain("module.server.digitalocean_firewall.this");
    expect(deleted.filter((each) => each.includes("_droplet."))).toEqual([]);
    expect((await planOf(h)).retarget).toBeUndefined();
    expect((await planOf(h)).target.provider).toBe("hetzner");
    expect((await readServerAddresses(h.paths)).retarget).toBeUndefined();
    expectGated(h.events, true);
    expect(both.touched).toEqual([]);
  });

  it("is undone too after a start on the whole copy that found no server", async () => {
    const h = await stoppedAfter("migrated");
    await caught(dies(h).abort({}));
    const both = bothDie(h);
    const error = await caught(both.move());
    expect(error.hint).toContain("`opscrew retarget --abort --server-lost app`");
    both.touched.length = 0;
    expect(await both.abort()).toMatchObject({ step: "aborted", done: true });
    expect(both.touched).toEqual([]);
  });

  it.each(["started", "new-removed", "secrets-restored"])(
    "goes on after it broke off (%s), without asking the user again",
    async (step) => {
      const h = await stoppedAfter("migrated");
      const both = bothDie(h);
      crashOn(h, `retarget abort ${step}`);
      await expect(both.abort()).rejects.toThrow("interrupted");
      expect(await both.abort()).toMatchObject({ step: "aborted", done: true });
      expect(words(h)).toHaveLength(1);
      expect(Object.keys(h.engine.state.servers)).toEqual(["server"]);
      expect(both.touched).toEqual([]);
    },
  );

  it("is not undone while the new server is still listed: it has the last copy", async () => {
    const h = await stoppedAfter("migrated");
    const both = bothDie(h);
    both.listed.push({ id: NEW_SERVERS.digitalocean.id, name: "shop", status: "off" });
    const before = await planOf(h);
    const error = await caught(both.abort());
    expect(error.message).toContain("The new side has all of the app's data already");
    expect(error.message).toContain("still lists your Droplet shop");
    expect(error.hint).toContain("`opscrew retarget --server-lost app`");
    expect(error.hint).toContain("run the same command again");
    expect(`${error.message} ${error.hint}`).not.toContain("old Droplet");
    // `--confirm-off app` is no word against what the provider says.
    await caught(both.abort({ ...LOST, confirmOff: "app" }));
    expect(await planOf(h)).toEqual(before);
    expect(words(h)).toEqual([]);
    expect(both.touched).toEqual([]);
  });

  it("is not undone while the old server runs: it still has the data", async () => {
    const h = await stoppedAfter("migrated");
    const both = bothDie(h);
    const hetzner = both.services.servers?.hetzner;
    if (hetzner === undefined) throw new Error("no hetzner");
    hetzner.findAppServers = async () => [{ id: OLD_IDS.hetzner, name: "shop", status: "off" }];
    const error = await caught(both.abort());
    expect(error.message).toContain("The old server on Hetzner Cloud is not lost.");
    expect(error.hint).toContain("Run `opscrew retarget --abort` without --server-lost");
    expect(words(h)).toEqual([]);
  });

  it("only forgets a new side that was the user's own server, and says how to clear it", async () => {
    const h = await pairHarness("hetzner", "own", { step: "migrated" });
    const both = bothDie(h, h.services, false);
    const undone = await both.abort();
    expect(undone).toMatchObject({ step: "aborted", done: true });
    expect(words(h)[0]?.details).toContain("The copy of shop's data on your new server is lost");
    expect(words(h)[0]?.details).toContain("docker ps -aq");
    expect((await planOf(h)).target.provider).toBe("hetzner");
    expect((await readServerAddresses(h.paths)).own).toBeUndefined();
    expect(h.handler.requests.map((each) => each.kind)).not.toContain("host-apply");
    expect(both.touched).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("a whole copy, seen from another computer", () => {
  /** What only the computer that ran the window has on record. */
  const elsewhere = (h: MoveHarness) =>
    updateServerAddresses(h.paths, ({ retarget, ...current }) => {
      const { copied: _copied, window: _window, ...move } = retarget ?? {};
      return { ...current, retarget: move };
    });

  it("isn't called incomplete: OpsCrew can't tell, and names the computer that ran the move", async () => {
    const h = await stoppedAfter("migrated");
    await caught(dies(h).abort({}));
    await elsewhere(h);
    const old = dies(h);
    const error = await caught(old.move());
    expect(error.message).toContain("OpsCrew can't tell from this computer");
    expect(error.message).not.toContain("not copied in full");
    expect(error.hint).toMatch(
      /^Run `opscrew retarget --server-lost app` on the computer that ran the move/,
    );
    expect(error.hint).toContain("deletes that copy");
    // The hint after a step that needed the old side says the same.
    const plain = await caught(old.move({}));
    expect(plain.hint).toContain("on the computer that ran the move");
    old.touched.length = 0;
    // The abort goes, and its approval doesn't call the copy a first one.
    expect(await old.abort()).toMatchObject({ step: "aborted", done: true });
    expect(words(h)[0]?.details).toContain("OpsCrew can't tell from this computer");
    expect(old.touched).toEqual([]);
  });

  it("is called what it is on the computer that ran the window", async () => {
    const h = await moveHarness();
    crashOn(h, "maintenance window");
    await expect(run(h)).rejects.toThrow("interrupted");
    const error = await caught(dies(h).move());
    expect(error.message).toContain("was not copied in full yet");
    await elsewhere(h);
    expect((await caught(dies(h).move())).message).toContain("OpsCrew can't tell");
  });

  it("is on record as soon as the window ends, also when another computer went back a step", async () => {
    const h = await stoppedAfter("migrated");
    const { retarget } = await readServerAddresses(h.paths);
    expect(retarget?.copied).toBe((await moveOnDisk(h))?.oldAppStoppedAt);
    expect(retarget?.window).toBe(retarget?.copied);
  });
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
