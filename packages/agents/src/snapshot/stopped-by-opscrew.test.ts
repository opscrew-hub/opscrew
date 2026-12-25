/**
 * What a restore in the user's Portainer that failed twice leaves for the commands after it (#571).
 * The rule every row holds to: the good copy stays named until the data is whole again, and no
 * command starts, or recommends starting, the app on partly changed data, unless somebody already
 * ran the app on it.
 */
import type { FakeContainer } from "@opscrew/connector-docker/testing";
import type { PortainerClient } from "@opscrew/connector-portainer";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES, NO_VERSION_MARK } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { controlApp } from "../app-control/run";
import { portainerPlan } from "../testing";
import { type PortainerWorld, portainerWorld, RESTORED, STOPPED } from "./__fixtures__/portainer";
import { SH_AVAILABLE } from "./__fixtures__/server";
import { RUNNING, type ServiceEntry, stagingPlan } from "./__fixtures__/world";
import { deleteSnapshot } from "./delete";
import { stackGuarded } from "./portainer";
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
  /** The stack's file, and what Portainer's start does ({@link guarded}). */
  const play: { file: string; start?: () => void; stop?: () => void } = { file: "services: {}" };
  const change = (what: string, status: number) => async () => {
    calls.push(what);
    if (what === "stop") play.stop?.();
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
      getStackFile: async () => play.file,
      startStack: async () => {
        if (play.start === undefined) return change("start", 1)();
        calls.push("start");
        play.start();
        return { ...stack };
      },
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
  return { stack, calls, control, play };
}

type Setup = Awaited<ReturnType<typeof stored>>;

/** The parts the note lists, each with its good copy. */
function noted(world: PortainerWorld): Record<string, string> {
  const text = world.volume().get(STOPPED)?.data?.toString() ?? "";
  return Object.fromEntries(
    [...text.matchAll(/^part (\S+) (\S+)$/gm)].map(([, name = "", copy = ""]) => [name, copy]),
  );
}

/** The mark that keeps versions off the data, as the stack's guard reads it. */
const marked = (world: PortainerWorld) => world.volume().get(RESTORED)?.data?.toString();

/** Writes `text` as the file `name` of the snapshots volume. */
function write(world: PortainerWorld, name: string, text: string): void {
  const data = Buffer.from(text);
  world.volume().set(name, { type: "file", mode: 0o600, uid: 0, gid: 0, data });
}

/** The mark while data is partly changed: `opscrew status` says of what, and the way back. */
const HELD = `${NO_VERSION_MARK}\nopscrew status\npartly\n`;

/** The version the stack ran last, and names. */
const IMAGE = `ghcr.io/acme/shop@sha256:${RUNNING}`;

/**
 * The stack stopped in Portainer, which removed its containers, with the check of the snapshot before
 * a release in its file. Its start makes them all again and ends as Portainer's does when that check
 * refuses: the services up, everything after the check never started, and an error.
 */
function guarded(s: Setup, image = IMAGE): void {
  const { world, stack, play } = s;
  const old = [...world.docker.containers.values()];
  const app = s.of("app");
  world.docker.containers.clear();
  stack.status = 2;
  write(world, ".running", `${IMAGE}\n`);
  play.file = [
    "services:",
    "  snapshot: { restart: 'no', command: 'if [ -f /snapshots/.restored ]' }",
    "  stamp: { restart: 'no' }",
    ...["db", "kafka", "app", "caddy"].map((name) => `  ${name}: { restart: unless-stopped }`),
  ].join("\n");
  play.start = () => {
    const make = (
      from: FakeContainer,
      service: string,
      state: FakeContainer["state"],
      startedAt?: string,
    ) => {
      const id = `${service}-again`.padEnd(64, "0");
      const { startedAt: _, ...rest } = from;
      const labels = { ...from.labels, "com.docker.compose.service": service };
      world.docker.containers.set(id, {
        ...rest,
        id,
        labels,
        state,
        ...(startedAt === undefined ? {} : { startedAt }),
      });
    };
    for (const each of old) {
      const service = each.labels["com.docker.compose.service"] ?? "";
      if (service !== "app") make(each, service, "running", "2026-10-12T00:00:00Z");
    }
    for (const service of ["app", "caddy", "stamp"]) {
      make({ ...app, image }, service, "created");
    }
    make({ ...app, image: IMAGES.busybox.ref }, "snapshot", "exited", "2026-10-12T00:00:00Z");
    stack.status = 4;
    throw new OpsCrewError("PROVIDER_ERROR", 'service "snapshot" didn\'t complete successfully');
  };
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

describe.skipIf(!SH_AVAILABLE)("the mark that keeps every version off partly changed data", () => {
  it("is there before any data changes, for as long as a part is listed, and names the command that says what is left", async () => {
    const s = await stored();
    const seen: (string | undefined)[] = [];
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) => {
      if (/pg_restore|-xpf/.test(each.cmd[2] ?? "")) seen.push(marked(s.world));
      if (each.id === s.of("app").id) seen.push(marked(s.world));
      return play?.(each);
    };
    await s.restore(OLD);
    expect(seen).toEqual([HELD, HELD, HELD, undefined]);
    expect(marked(s.world)).toBeUndefined();

    const failed = await stuck("OpsCrew");
    expect(marked(failed.world)).toBe(HELD);
    await failed.restore(FIRST, "sqlite");
    expect(marked(failed.world)).toBe(HELD);
    await failed.restore(FIRST);
    expect(marked(failed.world)).toBeUndefined();
  });

  it("leaves a rollback's own mark beneath it, which is back once the data is whole", async () => {
    const s = await stored();
    const own = `${IMAGE}\nopscrew restore 20261010T000000Z\nrestored\n`;
    write(s.world, RESTORED, own);
    s.of("app").state = "exited";
    s.broken.add("pg_restore");
    await failure(s.restore(OLD));
    expect(marked(s.world)).toBe(HELD + own);
    s.broken.clear();
    await s.restore(FIRST);
    expect(marked(s.world)).toBe(own);
    expect(s.of("app").state).toBe("exited");
    expect(s.world.deps.reporter.text()).toContain("Run `opscrew restore 20261010T000000Z`.");
  });

  it("changes nothing when it can't be written: no part is listed, and the app runs again", async () => {
    const s = await stored();
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) =>
      (each.cmd[2] ?? "").includes("partly") ? { exitCode: 1 } : play?.(each);
    const error = await failure(s.restore(OLD));
    expect(error.message).toContain("and changed nothing; the app runs again.");
    expect(noted(s.world)).toEqual({});
    expect(marked(s.world)).toBeUndefined();
  });

  it.each(["restart", "restore", "snapshot"] as const)(
    "is taken back by %s when a cut left it on whole data",
    async (how) => {
      const s = await stored();
      write(s.world, RESTORED, HELD);
      if (how === "restart") {
        let atStart: string | undefined = "none";
        s.play.start = () => {
          atStart = marked(s.world);
          s.stack.status = 1;
        };
        await s.control("restart");
        expect(atStart).toBeUndefined();
      } else if (how === "restore") await s.restore(OLD);
      else await s.take();
      expect(marked(s.world)).toBeUndefined();
    },
  );

  it("is written by the next command for a list from before OpsCrew had it", async () => {
    const s = await stuck("OpsCrew");
    s.world.volume().delete(RESTORED);
    s.world.deps.clock.now = () => new Date("2026-10-13T00:00:00Z");
    await s.take();
    expect(marked(s.world)).toBe(HELD);
    expect(noted(s.world)).toEqual(ALL);
  });
});

describe("the stack's own check, which reads the mark", () => {
  const file = "command: if [ -f /snapshots/.restored ]; then exit 1; fi";
  const client = (name: string, text: string | Error) =>
    ({
      listStacks: async () => [{ id: 7, name }],
      getStackFile: async () => {
        if (text instanceof Error) throw text;
        return text;
      },
    }) as unknown as PortainerClient;

  it("counts only when the app's own stack, as deployed, has it", async () => {
    expect(await stackGuarded(client(STACK, file), plan(), STACK)).toBe(true);
    expect(await stackGuarded(client(STACK, "services: {}"), plan(), STACK)).toBe(false);
    expect(await stackGuarded(client("other", file), plan(), STACK)).toBe(false);
    expect(await stackGuarded(client(STACK, new Error("down")), plan(), STACK)).toBe(false);
  });

  it("never counts on a Swarm, whose services don't wait for each other", async () => {
    const { target, ...rest } = plan();
    const swarm = { ...rest, target: { ...target, swarm: true } } as DeployPlan;
    expect(await stackGuarded(client(STACK, file), swarm, STACK)).toBe(false);
  });
});

describe.skipIf(!SH_AVAILABLE)("opscrew start of a stopped stack on partly changed data", () => {
  it("brings the databases up, not the app, and the restore it names then starts the app", async () => {
    const s = await stuck("OpsCrew");
    s.world.volume().delete(RESTORED);
    guarded(s);
    const asked = s.world.handler.requests.length;
    const from = s.world.deps.reporter.text().length;
    const result = await s.control("start");
    expect(s.calls).toEqual(["start"]);
    // Written before the start, also for a list from before OpsCrew had the mark.
    expect(marked(s.world)).toBe(HELD);
    expect(result.changed).toBe(true);
    expect(result.summary).toContain(
      `db and kafka run, and the app, its workers and cron stay down, as their data is still partly changed. Now run \`opscrew restore ${FIRST}\`: the app starts once all of it is back.`,
    );
    expect(s.world.handler.requests.at(asked)?.details).toContain(
      "the stack's own check keeps the app, its workers and cron from starting until that data is back",
    );
    expect(said(s, from)).toContain("partly changed in your Portainer, so only the stack's");
    expect(s.of("app").state).toBe("created");
    expect(noted(s.world)).toEqual(ALL);

    // The databases run now: there is nothing more to start before the restore.
    const again = await failure(s.control("start"));
    expect(again.hint).toContain(`Put the data from just before that restore back: run \`opscrew`);

    await s.restore(FIRST);
    expect([...s.data.values()]).toEqual(["now", "now", "now"]);
    expect(s.of("app").state).toBe("running");
    expect(s.of("caddy").state).toBe("running");
    expect(s.of("snapshot").state).toBe("exited");
    expect(s.of("stamp").state).toBe("created");
    expect(marked(s.world)).toBeUndefined();
  });

  it("leaves a version that never ran to the stack's own steps, after the restore", async () => {
    const s = await stuck("OpsCrew");
    guarded(s, `ghcr.io/acme/shop@sha256:${"9".repeat(64)}`);
    const { summary } = await s.control("start");
    expect(summary).toContain(
      `\`opscrew restore ${FIRST}\`, then \`opscrew restart\` to start the app.`,
    );
    await s.restore(FIRST);
    expect(s.of("app").state).toBe("created");
    expect(s.world.deps.reporter.text()).toContain(START);
    s.play.start = undefined;
    expect((await s.control("restart")).changed).toBe(true);
  });

  it("stops an app that started all the same, and says so", async () => {
    const s = await stuck("OpsCrew");
    guarded(s);
    const start = s.play.start;
    s.play.start = () => {
      try {
        start?.();
      } finally {
        Object.assign(s.of("app"), { state: "running", startedAt: "2026-10-12T00:00:00Z" });
      }
    };
    const error = await failure(s.control("start"));
    expect(error.message).toContain("so OpsCrew stopped the app again");
    expect(error.hint).toContain(`opscrew restore ${FIRST}`);
    expect(s.of("app").state).toBe("exited");

    // That start was OpsCrew's own: nobody took the data as it is.
    const refused = await failure(s.control("restart"));
    expect(refused.hint).toContain(`opscrew restore ${FIRST}`);
    expect(noted(s.world)).toEqual(ALL);
    expect(marked(s.world)).toBe(HELD);
    await s.restore(FIRST);
    expect(s.of("app").state).toBe("running");
  });

  it("gives Portainer's own error when it made no container of the app", async () => {
    const s = await stuck("OpsCrew");
    guarded(s);
    s.play.start = () => {
      throw new OpsCrewError("PROVIDER_ERROR", "no space left on device");
    };
    expect((await failure(s.control("start"))).message).toContain("no space left on device");
  });

  it("says which service did not start on its partly changed files", async () => {
    const s = await stuck("OpsCrew");
    guarded(s);
    const start = s.play.start;
    s.play.start = () => {
      try {
        start?.();
      } finally {
        s.of("kafka").state = "exited";
      }
    };
    const { summary } = await s.control("start");
    expect(summary).toContain("db runs, and the app");
    expect(s.world.deps.reporter.text()).toContain(
      "kafka did not start: partly changed files can be why.",
    );
  });

  it("refuses a restart, naming start; and stop says that start works", async () => {
    const s = await stuck("OpsCrew");
    guarded(s);
    const error = await failure(s.control("restart"));
    expect(error.hint).toContain("Run `opscrew start`, which starts the stack's databases without");
    s.stack.status = 1;
    const from = s.world.deps.reporter.text().length;
    await s.control("stop");
    expect(said(s, from)).toContain("`opscrew start` brings them up again without the app");
  });

  it("without the stack's check: refuses, and every text says what isn't protected", async () => {
    const s = await stuck("OpsCrew");
    s.broken.add("pg_restore");
    const again = await failure(s.restore(OLD));
    expect(again.hint).toContain("this stack has no check that keeps a deploy");
    s.stack.status = 2;
    const error = await failure(s.control("start"));
    expect(s.calls).toEqual([]);
    expect(error.hint).toContain(
      "this stack has no check that keeps the app from starting with them, so the app will run on that data until the restore stops it",
    );
    expect(error.hint).not.toContain("containers there");
    s.stack.status = 1;
    await s.control("stop");
    expect(s.world.deps.reporter.text()).toContain("so put that data back before you stop it");
  });
});

describe.skipIf(!SH_AVAILABLE)("a SQLite volume that was empty", () => {
  /** The next copy of SQLite's volume finds nothing in it, which its script says with exit 3. */
  const emptied = async () => {
    const s = await stored();
    s.world.copies.set("sqlite.tar", 3);
    return s;
  };
  const wiped = (s: Setup) =>
    s.world.ran.filter((each) => each.cmd[2] === "find /data -mindepth 1 -delete").length;

  it("is recorded as empty, and a put-back empties it", async () => {
    const s = await emptied();
    s.broken.add(`/snapshots/${OLD}/sqlite.tar`);
    const error = await failure(s.restore(OLD));
    expect(error.message).toContain("nothing changed");
    expect(wiped(s)).toBe(1);
    const about = JSON.parse(s.world.volume().get(`${FIRST}/about.json`)?.data?.toString() ?? "");
    expect(about.services).toContainEqual({
      name: "sqlite",
      kind: "sqlite",
      skipped: true,
      empty: true,
    });
    expect(s.of("app").state).toBe("running");
  });

  it("is emptied by a restore of that copy, whole or alone", async () => {
    for (const only of [undefined, "sqlite"]) {
      const s = await emptied();
      await s.restore(OLD);
      expect(wiped(s)).toBe(0);
      await s.restore(FIRST, only);
      expect(wiped(s)).toBe(1);
    }
  });
});

describe.skipIf(!SH_AVAILABLE)("a list that somebody ended by running the app", () => {
  /** The app started in Portainer after a restore that failed twice, on the data as it was left. */
  async function ran() {
    const s = await stuck("OpsCrew");
    Object.assign(s.of("app"), { state: "running", startedAt: "2026-10-13T00:00:00Z" });
    return s;
  }
  /** The app's container replaced, as a deploy or a start of the stopped stack does. */
  const replace = (s: Setup) => {
    const old = s.of("app");
    s.world.docker.containers.delete(old.id);
    const { startedAt: _, ...rest } = old;
    const id = "e".repeat(64);
    s.world.docker.containers.set(id, { ...rest, id, state: "created" });
  };
  const KEEP =
    "That replaces everything the app wrote since, if somebody ran it after that restore. To keep what it wrote instead, start the app's container in Portainer, then run `opscrew restart`.";

  it("stays ended after a stop and a start, which replace the app's container", async () => {
    const s = await ran();
    let atStop: Record<string, string> | undefined;
    s.play.stop = () => {
      atStop = noted(s.world);
    };
    await s.control("stop");
    expect(atStop).toEqual({});
    expect(marked(s.world)).toBeUndefined();
    replace(s);
    expect((await s.control("start")).changed).toBe(true);
    expect(s.calls).toEqual(["stop", "start"]);
  });

  it("stops nothing when it can't be noted", async () => {
    const s = await ran();
    s.broken.add("mktemp");
    await failure(s.control("stop"));
    expect(s.calls).toEqual([]);
  });

  it("after a push deploy replaced the container: every refusal says how to keep what the app wrote", async () => {
    const s = await ran();
    replace(s);
    for (const verb of ["restart", "start"] as const) {
      const error = await failure(s.control(verb));
      expect(error.hint).toContain(`opscrew restore ${FIRST}`);
      expect(error.hint).toContain(KEEP);
    }
    // That way works.
    Object.assign(s.of("app"), { state: "running", startedAt: "2026-10-14T00:00:00Z" });
    expect((await s.control("restart")).changed).toBe(true);
    expect(noted(s.world)).toEqual({});
    expect(marked(s.world)).toBeUndefined();
  });

  it("is in the approval of the restore that would replace what the app wrote since", async () => {
    const details = (s: Setup) => s.world.handler.requests.at(-1)?.details ?? "";
    const plain = await stored();
    await plain.restore(OLD);
    expect(details(plain)).not.toContain("earlier restore");

    const known = await ran();
    await known.restore(FIRST);
    expect(details(known)).toContain(
      "The app ran since an earlier restore left db, kafka and sqlite partly changed, so this also replaces everything it wrote there since. To keep that instead, refuse this and run `opscrew restart`.",
    );

    const unsure = await ran();
    replace(unsure);
    await unsure.restore(FIRST, "db");
    expect(details(unsure)).toContain(
      "An earlier restore left db partly changed. If somebody ran the app after that restore, this also replaces everything it wrote there since. To keep that instead, refuse this, start the app's container in Portainer, then run `opscrew restart`.",
    );
  });

  it("is bound into that approval's hash, so one given before the app ran does not count", async () => {
    const hash = async (change: (s: Setup) => void) => {
      const s = await ran();
      // The copy's script notes the real time, which can be another second in the next run.
      const about = s.world.volume().get(`${FIRST}/about.json`)?.data?.toString() ?? "";
      const fixed = about.replace(/"taken":"[^"]+"/, '"taken":"2026-10-11T12:00:00Z"');
      expect(fixed).toContain('"taken":"2026-10-11T12:00:00Z"');
      write(s.world, `${FIRST}/about.json`, fixed);
      change(s);
      await s.restore(FIRST);
      return s.world.handler.requests.at(-1)?.planHash;
    };
    const known = await hash(() => {});
    expect(known).toMatch(/^[0-9a-f]{64}$/);
    expect(await hash(() => {})).toBe(known);
    expect(await hash(replace)).not.toBe(known);
  });
});

describe.skipIf(!SH_AVAILABLE)("a copy that ends with exit 3", () => {
  it.each([
    ["db", "db.dump"],
    ["cache", "cache.rdb"],
  ])("of %s is a failed one, never an empty service", async (_name, name) => {
    const s = await stored(
      name === "db.dump"
        ? undefined
        : [{ kind: "valkey", name: "cache", options: { mode: "cache" } }],
    );
    s.world.copies.set(name, 3);
    const error = await failure(s.restore(OLD));
    expect(error.message).toContain("changed nothing");
    expect(s.world.volume().has(FIRST)).toBe(false);
    expect([...s.data.values()].every((each) => each === "now")).toBe(true);
  });

  it("recorded as empty for a database, by an earlier OpsCrew: nothing is restored from it", async () => {
    const s = await stored();
    const id = "20261007T190000Z";
    s.world.store(id, {
      id,
      kind: "manual",
      taken: "2026-10-07T19:00:00Z",
      version: `sha256:${RUNNING}`,
      services: [
        { name: "db", kind: "postgres", skipped: true, empty: true },
        { name: "sqlite", kind: "sqlite", skipped: true, empty: true },
      ],
    });
    const error = await failure(s.restore(id, "db"));
    expect(error.message).toContain(`The snapshot ${id} holds no copy of db`);
    await s.restore(id);
    expect(s.world.ran.some((each) => (each.cmd[2] ?? "").includes("pg_restore"))).toBe(false);
  });

  it("checks that a copy's file is there, and holds something, before anything is emptied or dropped", async () => {
    const s = await stored();
    await s.restore(OLD);
    const scripts = s.world.ran
      .map((each) => each.cmd[2] ?? "")
      .filter((script) => script.includes(`/snapshots/${OLD}/`) && /-xpf|pg_restore/.test(script));
    expect(scripts).toHaveLength(3);
    for (const script of scripts) {
      const guard = /\[ -s (\/snapshots\/\w+\/[a-z.]+) \] \|\| exit \d+/.exec(script);
      expect(script.split(guard?.[1] ?? "none").length).toBeGreaterThan(2);
      expect(guard?.index).toBeLessThan(script.search(/-delete|DROP|pg_restore/));
    }
  });
});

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

  it("names its container too in how to keep what the app wrote, which then works", async () => {
    const s = await crashing();
    const both =
      "start the containers of the app and cache in Portainer, then run `opscrew restart`";
    expect((await failure(s.control("restart"))).hint).toContain(both);
    // The app alone is not enough: the service stays listed, and the refusal says what is missing.
    Object.assign(s.of("app"), { state: "running", startedAt: "2026-10-13T00:00:00Z" });
    expect((await failure(s.control("restart"))).hint).toContain(both);
    await s.restore(FIRST, "cache");
    expect(s.world.handler.requests.at(-1)?.details).toContain(`refuse this, ${both}`);
  });

  it("no longer holds the list once its container and the app's were started", async () => {
    const s = await crashing();
    for (const each of [s.of("app"), s.cache]) {
      Object.assign(each, { state: "running", startedAt: "2026-10-13T00:00:00Z" });
    }
    expect((await s.control("restart")).changed).toBe(true);
    expect(noted(s.world)).toEqual({});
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

describe.skipIf(!SH_AVAILABLE)("a snapshot by hand of a SQLite volume that a restore wiped", () => {
  it("leaves it out with a warning, and never records it as empty", async () => {
    const s = await stuck("OpsCrew");
    s.world.copies.set("sqlite.tar", 3);
    s.world.deps.clock.now = () => new Date("2026-10-13T00:00:00Z");
    const from = s.world.deps.reporter.text().length;
    const { id } = await s.take();
    const about = JSON.parse(s.world.volume().get(`${id}/about.json`)?.data?.toString() ?? "");
    expect(about.services).toContainEqual({ name: "sqlite", kind: "sqlite", skipped: true });
    expect(said(s, from)).toContain(
      `OpsCrew left sqlite out of this copy: its volume is empty now, but an earlier restore left it partly changed, so that may be why. Its good copy is the snapshot ${FIRST}.`,
    );
    expect(noted(s.world)).toEqual(ALL);
  });
});

describe.skipIf(!SH_AVAILABLE)("the mark of a rollback that did not end", () => {
  const other = `sha256:${"9".repeat(64)}`;
  const OTHER = "20261001T000000Z";

  it("stays while a service holds another version's data, until its own copy is back", async () => {
    const s = await stuck("OpsCrew");
    const own = `ghcr.io/acme/shop@${other}\nopscrew restore ${FIRST}\n`;
    write(s.world, RESTORED, HELD + own);
    s.world.store(OTHER, {
      id: OTHER,
      kind: "manual",
      taken: "2026-10-01T00:00:00Z",
      version: other,
      services: [{ name: "db", kind: "postgres", file: "db.dump", size: 4 }],
    });
    s.copies.set(OTHER, new Map([["db", OTHER]]));
    await restoreSnapshot(s.world.deps, OTHER, {
      services: s.world.services,
      only: "db",
      allowOtherVersion: true,
    });
    expect(s.data.get("db")).toBe(OTHER);
    expect(noted(s.world)).toEqual(ALL);
    expect(s.world.deps.reporter.text()).toContain(
      `The snapshot ${OTHER} is of another version, and a rollback of this app did not end, so db stays on the list until a snapshot of the version that ran puts it back.`,
    );

    await s.restore(FIRST, "sqlite");
    await s.restore(FIRST, "kafka");
    expect(marked(s.world)).toBe(HELD + own);
    expect(s.of("app").state).not.toBe("running");

    await s.restore(FIRST, "db");
    expect(s.data.get("db")).toBe("now");
    expect(marked(s.world) ?? "").not.toContain(NO_VERSION_MARK);
    expect(marked(s.world) ?? "").not.toContain(own);
  });

  it("isn't ended part by part once its data was whole", async () => {
    const s = await stored();
    const own = `ghcr.io/acme/shop@${other}\nopscrew restore ${OLD}\nrestored\n`;
    write(s.world, RESTORED, own);
    s.of("app").state = "exited";
    s.broken.add("pg_restore");
    await failure(s.restore(OLD, "db"));
    s.broken.clear();
    await s.restore(OLD, "db");
    expect(noted(s.world)).toEqual({});
    expect(marked(s.world)).toBe(own);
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

  it("keeps the mark for a service that another command listed meanwhile", async () => {
    const s = await stored();
    const play = s.world.docker.onStart;
    s.world.docker.onStart = (each) => {
      const run = play?.(each);
      if ((each.cmd[2] ?? "").includes(`-xpf /snapshots/${OLD}/sqlite.tar`)) {
        const text = s.world.volume().get(STOPPED)?.data?.toString() ?? "";
        write(s.world, STOPPED, `${text}part db ${FIRST}\n`);
      }
      return run;
    };
    await s.restore(OLD, "sqlite");
    expect(noted(s.world)).toEqual({ db: FIRST });
    expect(marked(s.world)).toBe(HELD);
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
