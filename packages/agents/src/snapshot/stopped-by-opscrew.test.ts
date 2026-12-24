/**
 * What a restore in the user's Portainer that failed twice leaves for the commands after it (#571).
 * The rule every row holds to: the good copy stays named until the data is whole again, and no
 * command starts, or recommends starting, the app on partly changed data, unless somebody already
 * ran the app on it.
 */
import type { FakeContainer } from "@opscrew/connector-docker/testing";
import type { PortainerClient } from "@opscrew/connector-portainer";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { controlApp } from "../app-control/run";
import { portainerPlan } from "../testing";
import { type PortainerWorld, portainerWorld, STOPPED } from "./__fixtures__/portainer";
import { SH_AVAILABLE } from "./__fixtures__/server";
import { RUNNING, type ServiceEntry, stagingPlan } from "./__fixtures__/world";
import { deleteSnapshot } from "./delete";
import { restoreSnapshot } from "./restore";
import { takeSnapshot } from "./take";

/** From before every restore here. */
const OLD = "20261006T190000Z";
/** The first restore's copy from just before: the test clock's time. */
const FIRST = "20261011T120000Z";
const STACK = "opscrew-shop-staging";
const PARTS = ["db", "kafka", "sqlite"];
const FILES: Record<string, string> = {
  db: "db.dump",
  kafka: "kafka.tar",
  sqlite: "sqlite.tar",
  cache: "cache.rdb",
};
/** The advice to start the app, which only whole data gets. */
const START = "starts everything in the app's stack again";

function plan(services?: ServiceEntry[]): DeployPlan {
  return stagingPlan(
    services ?? [
      { kind: "postgres", name: "db" },
      { kind: "kafka", name: "kafka" },
    ],
    { sqlite: true, base: portainerPlan({ deployed: true }) },
  );
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}

/**
 * The world with {@link OLD} in it, which follows what each service's data is: `now`, a snapshot's
 * (`<id>`), or `partly` once a put-back of it failed. A copy holds what the data was then.
 */
async function stored(services?: ServiceEntry[]) {
  const world = await portainerWorld(plan(services));
  world.probe.version = RUNNING;
  const { docker } = world;
  const of = (service: string): FakeContainer => {
    const found = [...docker.containers.values()].find(
      (each) => each.labels["com.docker.compose.service"] === service,
    );
    if (found === undefined) throw new Error(`no ${service}`);
    return found;
  };
  of("kafka").image = IMAGES.kafka.ref;
  const names = services === undefined ? PARTS : [...services.map((each) => each.name), "sqlite"];
  const kinds: Record<string, object> = {
    db: { kind: "postgres" },
    kafka: { kind: "kafka", image: IMAGES.kafka.ref },
    sqlite: { kind: "sqlite" },
    cache: { kind: "valkey" },
  };
  world.store(OLD, {
    id: OLD,
    kind: "manual",
    taken: "2026-10-06T19:00:00Z",
    version: `sha256:${RUNNING}`,
    services: names.map((name) => ({ name, file: FILES[name], size: 4, ...kinds[name] })),
  });
  const data = new Map(names.map((name) => [name, "now"]));
  const copies = new Map([[OLD, new Map(names.map((name) => [name, OLD]))]]);
  /** The texts that make a one-off fail. */
  const broken = new Set<string>();
  const play = docker.onStart;
  docker.onStart = (each) => {
    const script = each.cmd[2] ?? "";
    const fails = [...broken].some((text) => script.includes(text));
    const run = fails ? { exitCode: 1 } : play?.(each);
    const copy = /\/snapshots\/(\w+)\.taking\/([a-z.]+?)(?:\.tmp)?(?: |\n)/.exec(script);
    const from = /\/snapshots\/(\w+)\/([a-z]+\.(?:dump|tar|rdb))/.exec(script);
    const name = names.find((part) => FILES[part] === (copy ?? from)?.[2]);
    if (name === undefined || script.startsWith("set -e")) return run;
    if (copy === null && copies.get(from?.[1] ?? "")?.has(name) !== true) {
      data.set(name, "partly");
      return { exitCode: 1 };
    }
    if (copy !== null) {
      const id = copy[1] ?? "";
      if (!copies.has(id)) copies.set(id, new Map());
      if (run?.exitCode === 0) copies.get(id)?.set(name, data.get(name) ?? "");
    } else {
      const holds = copies.get(from?.[1] ?? "")?.get(name) ?? "partly";
      data.set(name, run?.exitCode === 0 || run === undefined ? holds : "partly");
    }
    return run;
  };
  let clock = 0;
  world.services.portainer = {
    ...world.services.portainer,
    wait: {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    },
  };
  const restore = (id: string, only?: string) =>
    restoreSnapshot(world.deps, id, {
      services: world.services,
      ...(only === undefined ? {} : { only }),
    });
  const take = () => takeSnapshot(world.deps, { services: world.services });
  return { world, of, data, copies, broken, restore, take, ...stackOf(world) };
}

/** `opscrew start|stop|restart` on the world's stack, whose status is `stack.status`. */
function stackOf(world: PortainerWorld) {
  const stack = { id: 7, name: STACK, endpointId: 3, status: 1, deploymentStatus: [] };
  const calls: string[] = [];
  const change = (what: string, status: number) => async () => {
    calls.push(what);
    stack.status = status;
    return { ...stack };
  };
  const inner = world.services.portainer?.client;
  const client = (...args: Parameters<NonNullable<typeof inner>>) =>
    ({
      ...(inner as NonNullable<typeof inner>)(...args),
      listStacks: async () => [{ ...stack }],
      getStack: async () => ({ ...stack }),
      stopStack: change("stop", 2),
      startStack: change("start", 1),
    }) as unknown as PortainerClient;
  const control = (verb: "start" | "stop" | "restart") =>
    controlApp(world.deps, {
      verb,
      services: {
        portainer: { client },
        ...(world.services.github === undefined ? {} : { github: world.services.github }),
        sleep: async () => {},
      },
    });
  return { stack, calls, control };
}

type Setup = Awaited<ReturnType<typeof stored>>;

/** The parts the note lists, each with its good copy. */
function noted(world: PortainerWorld): Record<string, string> {
  const text = world.volume().get(STOPPED)?.data?.toString() ?? "";
  return Object.fromEntries(
    [...text.matchAll(/^part (\S+) (\S+)$/gm)].map(([, name = "", copy = ""]) => [name, copy]),
  );
}

const ALL = { db: FIRST, kafka: FIRST, sqlite: FIRST };

/** What the user reads: everything reported since `from`, and the error. */
const said = (s: Setup, from: number, error?: OpsCrewError) =>
  `${s.world.deps.reporter.text().slice(from)}\n${error?.message ?? ""}\n${error?.hint ?? ""}`;

const WHO = {
  OpsCrew: { before: () => {}, after: () => {} },
  "the user before the restore": {
    before: (s: Setup) => {
      s.of("app").state = "exited";
    },
    after: () => {},
  },
  "nobody: it never started": {
    before: (s: Setup) => {
      s.of("app").state = "created";
      delete s.of("app").startedAt;
    },
    after: () => {},
  },
  "the user after it, having started it": {
    before: () => {},
    after: (s: Setup) => void Object.assign(s.of("app"), { startedAt: "2026-10-12T00:00:00Z" }),
  },
} as const;
type Who = keyof typeof WHO;

/** A restore of {@link OLD} that failed twice at the database, with the app stopped by `who`. */
async function stuck(who: Who) {
  const s = await stored();
  WHO[who].before(s);
  s.broken.add("pg_restore");
  await failure(s.restore(OLD));
  expect(s.data.get("db")).toBe("partly");
  expect(noted(s.world)).toEqual(ALL);
  s.broken.clear();
  WHO[who].after(s);
  return s;
}

describe.skipIf(!SH_AVAILABLE).each(Object.keys(WHO) as Who[])(
  "after a restore in Portainer that failed twice, the app stopped by %s",
  (who) => {
    /** Somebody ran the app on that data since, which ends the note. */
    const ended = who === "the user after it, having started it";
    const ours = who === "OpsCrew";

    it("restore: the data is whole, the note is gone, and the app starts only if OpsCrew stopped it", async () => {
      const s = await stuck(who);
      const from = s.world.deps.reporter.text().length;
      await s.restore(FIRST);
      expect([...s.data.values()]).toEqual(["now", "now", "now"]);
      expect(noted(s.world)).toEqual({});
      expect(s.of("app").state === "running").toBe(ours);
      expect(said(s, from).includes(START)).toBe(!ours);
    });

    it("restore --only: names what is left and gives no advice to start, until all of it is back", async () => {
      const s = await stuck(who);
      let from = s.world.deps.reporter.text().length;
      await s.restore(FIRST, "sqlite");
      expect(s.data.get("db")).toBe("partly");
      expect(noted(s.world)).toEqual(ended ? {} : { db: FIRST, kafka: FIRST });
      expect(s.of("app").state).not.toBe("running");
      expect(said(s, from).includes(START)).toBe(ended);
      if (ended) return;
      expect(said(s, from)).toContain(`opscrew restore ${FIRST} --only db`);
      expect(said(s, from)).toContain("a snapshot of the same service from before that one");
      expect(said(s, from).includes("the app starts once all of it is back")).toBe(ours);

      await s.restore(FIRST, "db");
      from = s.world.deps.reporter.text().length;
      await s.restore(FIRST, "kafka");
      expect(noted(s.world)).toEqual({});
      expect(s.of("app").state === "running").toBe(ours);
      expect(said(s, from).includes(START)).toBe(!ours);
    });

    it("a second restore that fails twice: the first one's copy stays named", async () => {
      const s = await stuck(who);
      s.broken.add("pg_restore");
      const from = s.world.deps.reporter.text().length;
      const error = await failure(s.restore(OLD));
      expect(s.of("app").state).not.toBe("running");
      expect(said(s, from, error)).not.toContain(START);
      if (ended) return;
      expect(noted(s.world)).toEqual(ALL);
      expect(error.hint).toContain(`opscrew restore ${FIRST}`);
      s.broken.clear();
      await s.restore(FIRST);
      expect([...s.data.values()]).toEqual(["now", "now", "now"]);
    });

    it("snapshot: changes nothing in the note, and says what it holds", async () => {
      const s = await stuck(who);
      s.world.deps.clock.now = () => new Date("2026-10-13T00:00:00Z");
      const from = s.world.deps.reporter.text().length;
      const taken = await s.take();
      expect(s.copies.get(taken.id)?.get("db")).toBe("partly");
      expect(s.of("app").state).not.toBe("running");
      expect(noted(s.world)).toEqual(ended ? {} : ALL);
      expect(said(s, from).includes("so this snapshot holds partly changed data")).toBe(!ended);
      if (!ended) expect(said(s, from)).toContain(`opscrew restore ${FIRST}`);
    });

    it("restart and start: refused, with the way out, while stop is not", async () => {
      const s = await stuck(who);
      if (ended) {
        expect((await s.control("restart")).changed).toBe(true);
        return;
      }
      const asked = s.world.handler.requests.length;
      for (const verb of ["restart", "start"] as const) {
        const error = await failure(s.control(verb));
        expect(error.code).toBe("PHASE_PRECONDITION");
        expect(error.message).toContain("Nothing was changed.");
        expect(error.hint).toContain(`opscrew restore ${FIRST}`);
      }
      expect(s.calls).toEqual([]);
      expect(s.world.handler.requests).toHaveLength(asked);
      expect(noted(s.world)).toEqual(ALL);
      const from = s.world.deps.reporter.text().length;
      expect((await s.control("stop")).changed).toBe(true);
      expect(said(s, from)).toContain("partly changed");
    });

    it("the app started in Portainer: it is the user's again, and runs again after a restore", async () => {
      const s = await stuck(who);
      Object.assign(s.of("app"), { state: "running", startedAt: "2026-10-13T00:00:00Z" });
      await s.restore(FIRST);
      expect(noted(s.world)).toEqual({});
      expect(s.of("app").state).toBe("running");
      expect([...s.data.values()]).toEqual(["now", "now", "now"]);
      expect((await s.control("restart")).changed).toBe(true);
    });

    it("the app's container replaced in Portainer: ends the note only once the new one started", async () => {
      const s = await stuck(who);
      const old = s.of("app");
      const id = "f".repeat(64);
      s.world.docker.containers.delete(old.id);
      const { startedAt: _, ...rest } = old;
      s.world.docker.containers.set(id, { ...rest, id, state: "created" });
      const error = await failure(s.control("restart"));
      expect(error.hint).toContain(`opscrew restore ${FIRST}`);
      Object.assign(s.of("app"), { state: "exited", startedAt: "2026-10-13T00:00:00Z" });
      expect((await s.control("restart")).changed).toBe(true);
    });

    it("all containers gone: the note stays, and a start is refused", async () => {
      const s = await stuck(who);
      s.world.docker.containers.clear();
      s.stack.status = 2;
      const error = await failure(s.control("start"));
      expect(error.hint).toContain(`opscrew restore ${FIRST}`);
      expect(s.calls).toEqual([]);
      expect(noted(s.world)).toEqual(ALL);
    });
  },
);

describe.skipIf(!SH_AVAILABLE)("a service whose partly changed files it can't read", () => {
  /** A queue's Valkey that crashes on partly changed files, left like that by a restore. */
  async function crashing() {
    const s = await stored([{ kind: "valkey", name: "cache", options: { mode: "queue" } }]);
    const kafka = s.of("kafka");
    const cache: FakeContainer = {
      ...kafka,
      id: `${STACK}-cache`.padEnd(64, "0"),
      labels: { ...kafka.labels, "com.docker.compose.service": "cache" },
      binds: [`${STACK}_cache_data:/data`],
    };
    s.world.docker.containers.set(cache.id, cache);
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) => {
      if (each.id === cache.id && s.data.get("cache") === "partly") return { exitCode: 1 };
      if ((each.cmd[2] ?? "").includes("--rdb") && cache.state !== "running")
        return { exitCode: 1 };
      return play?.(each);
    };
    s.broken.add("appendonlydir");
    await failure(s.restore(OLD));
    s.broken.clear();
    expect(cache.state).toBe("exited");
    expect(noted(s.world)).toEqual({ cache: FIRST, sqlite: FIRST });
    return { ...s, cache };
  }

  it("goes on without its copy, so the command OpsCrew named works", async () => {
    const s = await crashing();
    await s.restore(FIRST);
    expect([...s.data.values()]).toEqual(["now", "now"]);
    expect(s.cache.state).toBe("running");
    expect(s.of("app").state).toBe("running");
    expect(noted(s.world)).toEqual({});
    expect(s.world.deps.reporter.text()).toContain(
      `Its good copy is the snapshot ${FIRST}, so OpsCrew goes on without this one.`,
    );
  });

  it("leaves it stopped and listed when that restore fails at another service", async () => {
    const s = await crashing();
    s.broken.add(`/snapshots/${OLD}/sqlite.tar`);
    const error = await failure(s.restore(OLD));
    expect(error.message).not.toContain("nothing changed");
    expect(error.message).toContain(`opscrew restore ${FIRST}`);
    expect(noted(s.world)).toEqual({ cache: FIRST, sqlite: FIRST });
    expect(s.cache.state).toBe("exited");
    expect(s.of("app").state).toBe("exited");
    s.broken.clear();

    await s.restore(FIRST);
    expect([...s.data.values()]).toEqual(["now", "now"]);
    expect(s.cache.state).toBe("running");
    expect(s.of("app").state).toBe("running");
  });

  it("a snapshot by hand leaves it out, and it stays stopped and listed", async () => {
    const s = await crashing();
    s.world.deps.clock.now = () => new Date("2026-10-13T00:00:00Z");
    const taken = await s.take();
    expect(taken.services.find((each) => each.name === "cache")?.state).toBe("skipped");
    expect(noted(s.world)).toEqual({ cache: FIRST, sqlite: FIRST });
    expect(s.cache.state).toBe("exited");
    await s.restore(FIRST);
    expect(s.cache.state).toBe("running");
  });
});

describe.skipIf(!SH_AVAILABLE)("the note of what OpsCrew stopped and left", () => {
  it("says the data is whole before the app starts, after a restore and after a put-back", async () => {
    for (const fails of [false, true]) {
      const s = await stored();
      if (fails) s.broken.add(`/snapshots/${OLD}/db.dump`);
      let atStart: Record<string, string> | undefined;
      const play = s.world.docker.onStart;
      s.world.docker.onStart = (each) => {
        if (each.id === s.of("app").id) atStart = noted(s.world);
        return play?.(each);
      };
      await s.restore(OLD).catch(() => undefined);
      expect(s.of("app").state).toBe("running");
      expect(atStart).toEqual({});
    }
  });

  it.each([
    ["running", "the app runs again"],
    ["exited", "the app stays stopped, as it was"],
  ] as const)("changes nothing when it can't be written, the app %s", async (state, how) => {
    const s = await stored();
    s.of("app").state = state;
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) =>
      (each.cmd[2] ?? "").includes("part db") ? { exitCode: 1 } : play?.(each);
    const error = await failure(s.restore(OLD));
    expect(error.message).toContain(`and changed nothing; ${how}.`);
    expect(error.message).not.toContain("An earlier restore");
    expect([...s.data.values()]).toEqual(["now", "now", "now"]);
    expect(s.world.ran.some((each) => (each.cmd[2] ?? "").includes("pg_restore"))).toBe(false);
    expect(s.of("app").state).toBe(state);
    expect(noted(s.world)).toEqual({});
  });

  it("lists no part before all of them are copied, so a copy that fails changes nothing", async () => {
    const s = await stored();
    s.world.copies.set("sqlite.tar", 1);
    const listed: Record<string, string>[] = [];
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) => {
      if ((each.cmd[2] ?? "").includes(".taking/")) listed.push(noted(s.world));
      return play?.(each);
    };
    const error = await failure(s.restore(OLD));
    expect(error.message).toContain("and changed nothing; the app runs again.");
    expect([...s.data.values()]).toEqual(["now", "now", "now"]);
    expect(listed.length).toBeGreaterThan(0);
    for (const parts of listed) expect(parts).toEqual({});
    expect(noted(s.world)).toEqual({});
  });

  it("keeps what another command wrote while a snapshot ran", async () => {
    const s = await stored();
    const line = `part db ${FIRST}\n`;
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) => {
      const run = play?.(each);
      if ((each.cmd[2] ?? "").includes("-cf /snapshots/")) {
        const file = s.world.volume().get(STOPPED);
        s.world.volume().set(STOPPED, {
          type: "file",
          mode: 0o600,
          uid: 0,
          gid: 0,
          data: Buffer.from(`${file?.data?.toString() ?? ""}${line}`),
        });
      }
      return run;
    };
    await s.take();
    expect(s.world.volume().get(STOPPED)?.data?.toString()).toBe(line);
    expect(s.of("kafka").state).toBe("running");
  });

  it("keeps a snapshot it names from being deleted, until the data is back", async () => {
    const s = await stuck("OpsCrew");
    const asked = s.world.handler.requests.length;
    const remove = () => deleteSnapshot(s.world.deps, FIRST, { services: s.world.services });
    const error = await failure(remove());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain(`opscrew restore ${FIRST}`);
    expect(error.hint).toContain("a snapshot of the same service from before that one");
    expect(s.world.volume().has(FIRST)).toBe(true);
    expect(s.world.handler.requests).toHaveLength(asked);
    await s.restore(FIRST);
    expect((await remove()).outcome).toBe("deleted");
  });

  it("takes from the file only the plan's parts and snapshot ids", async () => {
    const s = await stuck("OpsCrew");
    const file = s.world.volume().get(STOPPED);
    const text = `part ghost ${FIRST}\npart db;id ${FIRST}\npart sqlite a.b\n${file?.data?.toString()}`;
    if (file !== undefined) s.world.volume().set(STOPPED, { ...file, data: Buffer.from(text) });
    const { message, hint } = await failure(s.control("restart"));
    expect(hint).toContain(`opscrew restore ${FIRST}`);
    expect(`${message} ${hint}`).not.toMatch(/ghost|;id|a\.b/);
  });

  it("says a copy holds partly changed data only when it holds that part", async () => {
    const s = await stored();
    s.broken.add("pg_restore");
    await failure(s.restore(OLD, "db"));
    s.broken.clear();
    s.broken.add("-xpf");
    const error = await failure(s.restore(OLD, "sqlite"));
    expect(error.message).toContain("in your Portainer.");
    expect(error.message).not.toContain("holds what an earlier restore left");
    expect(noted(s.world)).toEqual({ db: FIRST, sqlite: "20261011T120001Z" });
  });

  it("stops an app that keeps restarting, and starts it again", async () => {
    const s = await stored();
    s.of("app").state = "restarting";
    const calls = s.world.docker.calls;
    await s.restore(OLD);
    expect(calls).toContain(`POST /containers/${s.of("app").id}/stop`);
    expect(s.of("app").state).toBe("running");
  });

  it("reads a rollback's mark whenever no app container runs", async () => {
    const s = await stored();
    s.of("app").state = "exited";
    const wayOut = `opscrew restore ${FIRST} --env staging`;
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) =>
      (each.cmd[2] ?? "").startsWith("if [ -f /snapshots/.restored ]")
        ? { exitCode: 0, stdout: `mark\nghcr.io/acme/shop@sha256:${"b".repeat(64)}\n${wayOut}\n` }
        : play?.(each);
    await s.restore(OLD);
    const text = s.world.deps.reporter.text();
    expect(text).toContain(`Run \`${wayOut}\`.`);
    expect(text).not.toContain(START);
  });
});
