import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { CommandResult, RemoteRunOptions } from "@opscrew/contracts";
import { generateAgeIdentity, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { inEnvironment } from "../promote/__fixtures__/world";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { SERVER_IPV4 } from "../testing";
import { FakeBucket, OFFSITE_ENV, OFFSITE_KEY, snapshotsDocker } from "./__fixtures__/bucket";
import { SH_AVAILABLE } from "./__fixtures__/server";
import {
  DATA_IPV4,
  everythingShown,
  type SnapshotWorld,
  snapshotWorld,
} from "./__fixtures__/world";
import { drillSnapshot } from "./drill";
import { listSnapshots } from "./list";
import { restoreSnapshot } from "./restore";
import { takeSnapshot } from "./take";

const ID = "20261106T190000Z";
const HELD = ".snapshots/.held";
/** The copy the fake `snapshot.sh` takes just before a restore. */
const SAVED = "20261107T120000Z";
const DUMP_PARTS = [
  { name: "db", kind: "postgres", file: "db.dump", size: 100, image: IMAGES.postgres.ref },
];
const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/** The error `promise` rejects with. */
async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}

/**
 * The game's systemd unit on the game host, reached as `privilege` says: OpsCrew's host scripts are
 * answered here, everything else by the world's fake server. `log` has the stops and starts beside
 * each restore on any server.
 */
class FakeGame {
  unit = "active";
  tasks = "24";
  update = "inactive";
  privilege = "docker";
  readonly log: string[] = [];
  /** The restore's drop-in is beside the unit; and whether it was there at each restore. */
  guarded = false;
  readonly guardedDuring: boolean[] = [];
  /** The next stop or start fails this way. */
  readonly fail = new Map<string, CommandResult>();
  /** Runs right before each read of the unit. */
  onRead: (() => void) | undefined;

  constructor(readonly world: SnapshotWorld) {
    const connect = world.services.remote;
    world.services.remote = (host) => {
      const shell = connect?.(host);
      if (shell === undefined) throw new Error(`no fake server at ${host}`);
      return {
        host,
        run: async (command, options) => {
          const answer = host === SERVER_IPV4 ? this.answer(command, options) : undefined;
          if (answer !== undefined) return answer;
          if (/snapshot\.sh .*restore/.test(command)) {
            this.guardedDuring.push(this.guarded);
            this.log.push(
              `restore on ${host === SERVER_IPV4 ? "app" : "data"} (game ${this.unit})`,
            );
          }
          return shell.run(command, options);
        },
      };
    };
  }

  private answer(command: string, options?: RemoteRunOptions): CommandResult | undefined {
    const script = `${command}\n${options?.input ?? ""}`;
    const name = /# opscrew-host: (\S+)/.exec(script)?.[1];
    if (name === "privilege") return ok(`${this.privilege}\n`);
    if (name === "native-game-state") {
      this.onRead?.();
      return ok(`update ${this.update}\nunit ${this.unit}\ntasks ${this.tasks}\n`);
    }
    if (!/^native-game-(guard|stop|start|release)$/.test(name ?? "")) return undefined;
    // On a server OpsCrew created, deploy becomes root through Docker only: never through sudo.
    expect(command.startsWith("docker run --rm -i --privileged")).toBe(this.privilege === "docker");
    expect(command.startsWith("sudo -n ")).toBe(this.privilege === "sudo");
    expect(script).toContain(`opscrew-gamesrv-${this.world.plan.app.name}.service`);
    const action = (name ?? "").slice("native-game-".length);
    if (action === "stop" || action === "start") this.log.push(action);
    const failed = this.fail.get(action);
    this.fail.delete(action);
    if (failed !== undefined) return failed;
    if (action !== "stop") this.guarded = action === "guard";
    if (action === "guard" || action === "release") return ok();
    this.unit = action === "stop" ? "inactive" : "active";
    this.tasks = action === "stop" ? "[not set]" : "24";
    return ok();
  }
}

function withNativeProvisioned(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deployment: {
      ...plan.deployment,
      provisionedPlanSha256: provisionedPlanSha256(plan, "0.2.0"),
      provisionedBy: "0.2.0",
    },
  });
}

/**
 * Arma Reforger in staging with PostgreSQL `db` on `data` (feature 093): the game host has only the
 * game's login in the app's folder, so neither `snapshot.sh` nor the image's `.env`.
 */
async function nativeSnapshots(
  change: (plan: DeployPlan) => DeployPlan = (plan) => plan,
): Promise<SnapshotWorld> {
  const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
  const world = await snapshotWorld(withNativeProvisioned(inEnvironment(change(plan), "staging")));
  const app = world.servers.app;
  if (app === undefined) throw new Error("no game host");
  await rm(join(app.dir, "snapshot.sh"));
  await rm(join(app.dir, ".env"));
  await app.write("app.env", "# the game's login\n");
  return world;
}

/** The same game with `db` beside it on the game host, which then has `snapshot.sh`. */
async function oneHost(
  change: (plan: DeployPlan) => DeployPlan = (plan) => plan,
): Promise<SnapshotWorld> {
  const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
  const { servers: _servers, network: _network, ...rest } = plan;
  const world = await snapshotWorld(
    withNativeProvisioned(
      inEnvironment(
        DeployPlanSchema.parse(
          change({
            ...rest,
            services: plan.services.map(({ server: _server, ...service }) => service),
          }),
        ),
        "staging",
      ),
    ),
  );
  await rm(join(world.servers.app?.dir ?? "", ".env"));
  return world;
}

/** Stores a snapshot of `db` on server data, which records no version: a game has none. */
async function storeDb(
  world: SnapshotWorld,
  server = "data",
  id = ID,
  image: string = IMAGES.postgres.ref,
): Promise<void> {
  const about = {
    id,
    kind: "manual",
    taken: "2026-11-06T19:00:00Z",
    version: "",
    services: DUMP_PARTS.map((part) => ({ ...part, image })),
  };
  await world.servers[server]?.write(`.snapshots/${id}/about.json`, `${JSON.stringify(about)}\n`);
}

describe.skipIf(!SH_AVAILABLE)(
  "snapshots of a native game's database on another server (093)",
  () => {
    it("takes the snapshot of db on server data, and nothing on the game host", async () => {
      const world = await nativeSnapshots();
      const taken = await takeSnapshot(world.deps, { services: world.services });
      expect(taken.where).toBe("on server data");
      const calls = (await world.servers.data?.calls()) ?? [];
      expect(calls[0]).toMatch(/^take manual/);
      expect(await world.servers.app?.calls()).toEqual([]);
      expect(everythingShown(world)).toContain("db (PostgreSQL) on server data");
      expect(everythingShown(world)).not.toContain(DATA_IPV4);
    });

    it("lists the snapshot of db on server data", async () => {
      const world = await nativeSnapshots();
      await storeDb(world);
      const listed = await listSnapshots(world.deps, { services: world.services });
      expect(JSON.stringify(listed)).toContain(ID);
      expect(JSON.stringify(listed)).toContain('"db"');
      expect(await world.servers.app?.calls()).toEqual([]);
    });

    it("restores db on server data, holding the deploys of a game host without snapshot.sh", async () => {
      const world = await nativeSnapshots();
      await storeDb(world);
      const data = world.servers.data;
      const heldDuring: (string | undefined)[] = [];
      new FakeGame(world);
      const connect = world.services.remote;
      world.services.remote = (host) => {
        const shell = connect?.(host);
        if (shell === undefined) throw new Error(`no fake server at ${host}`);
        if (host !== DATA_IPV4) return shell;
        return {
          host,
          run: async (command, options) => {
            const before = (await data?.calls())?.length ?? 0;
            const result = await shell.run(command, options);
            const calls = ((await data?.calls()) ?? []).slice(before);
            if (calls.some((call) => call.startsWith("restore "))) {
              heldDuring.push(await world.servers.app?.read(HELD));
            }
            return result;
          },
        };
      };
      const restored = await restoreSnapshot(world.deps, ID, {
        services: world.services,
        allowOtherVersion: true,
      });
      expect(restored.services).toEqual([{ name: "db", server: "data" }]);
      expect(await data?.calls()).toContain(`restore ${ID}`);
      // A restore's hold, which the deploy workflow stops on, gone afterwards.
      expect(heldDuring).toEqual([
        expect.stringMatching(/^restore\ngame\ndata:db@\d{8}T\d{6}Z\n$/),
      ]);
      expect(await world.servers.app?.read(HELD)).toBeUndefined();
      expect(await world.servers.app?.read("app.env")).toBe("# the game's login\n");
    });

    const restore = (world: SnapshotWorld, id = ID) =>
      restoreSnapshot(world.deps, id, { services: world.services, allowOtherVersion: true });
    const layouts = [
      ["on another server", () => nativeSnapshots(), "data"],
      ["on the game host", () => oneHost(), "app"],
    ] as const;

    it.each(layouts)(
      "stops the running game for the restore of db %s, then starts it",
      async (_where, make, server) => {
        const world = await make();
        const game = new FakeGame(world);
        await storeDb(world, server);
        await restore(world);
        expect(game.log).toEqual(["stop", `restore on ${server} (game inactive)`, "start"]);
        expect(game.guardedDuring).toEqual([true]);
        expect(game.guarded).toBe(false);
        expect(await world.servers.app?.read(HELD)).toBeUndefined();
        const details = world.handler.requests.at(-1)?.details ?? "";
        const unit = `opscrew-gamesrv-${world.plan.app.name}.service`;
        expect(details).toContain(`The game stops: OpsCrew stops ${unit} before the restore`);
        expect(details).toContain("starts it again once the data is back");
        expect(details).toContain("usually a few minutes, longer for a large database");
        expect(details).toContain("a deploy that starts stops with an error and changes nothing");
        expect(details).not.toContain("deploys wait");
        expect(world.deps.reporter.text()).toContain("The game runs again.");
        const audited = world.deps.audit.entries.map((entry) => entry.action);
        expect(audited).toContain("stop the game for a restore");
        expect(audited).toContain("start the game for a restore");
      },
    );

    it("leaves a stopped game stopped, and says how to start it", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      game.unit = "inactive";
      await storeDb(world);
      await restore(world);
      expect(game.log).toEqual(["restore on data (game inactive)"]);
      expect(world.handler.requests.at(-1)?.details).toContain("OpsCrew leaves it stopped");
      // Its unit is still enabled: a reboot meanwhile doesn't start it either.
      expect(world.handler.requests.at(-1)?.details).toContain(
        "also when that server reboots before the data is back",
      );
      expect(game.guardedDuring).toEqual([true]);
      expect(game.guarded).toBe(false);
      const said = world.deps.reporter.text();
      expect(said).toContain("The game is still stopped: start it on its server with `docker run");
      expect(said).toContain(`systemctl restart opscrew-gamesrv-${world.plan.app.name}.service`);
    });

    it("keeps a stopped game from starting until the data that may be partly changed is back, then leaves it stopped", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      game.unit = "inactive";
      await storeDb(world);
      await world.servers.data?.write("restore.exit", "5");
      await world.servers.data?.write("restore.stderr", "the put-back failed\n");
      await failure(restore(world));
      expect(await world.servers.app?.read(HELD)).toBe(`restore\ndata:db=${SAVED}\n`);
      expect(game.guarded).toBe(true);
      await storeDb(world, "data", SAVED);
      await rm(join(world.servers.data?.dir ?? "", "restore.exit"));
      await restore(world, SAVED);
      expect(game.guarded).toBe(false);
      expect(game.log).not.toContain("start");
      expect(game.unit).toBe("inactive");
    });

    it("restores nothing when it can't keep a stopped game from starting", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      game.unit = "inactive";
      await storeDb(world);
      game.fail.set("guard", { exitCode: 3, stdout: "", stderr: "opscrew: the disk is full\n" });
      // The file was written, and only the reload after it failed.
      game.guarded = true;
      const error = await failure(restore(world));
      expect(error.message).toContain("the disk is full");
      expect(game.guarded).toBe(false);
      expect(error.message).toContain("nothing was restored and no data was changed");
      expect(game.log).toEqual([]);
      expect(await world.servers.app?.read(HELD)).toBeUndefined();
    });

    it("says so when the drop-in stays after a restore, which still succeeds", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      game.unit = "inactive";
      await storeDb(world);
      game.fail.set("release", { exitCode: 3, stdout: "", stderr: "" });
      await restore(world);
      expect(await world.servers.app?.read(HELD)).toBeUndefined();
      expect(world.deps.reporter.text()).toContain(
        "It does nothing while no restore holds the app",
      );
    });

    it("starts the game again when the restore failed and the data was put back", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      await storeDb(world);
      await world.servers.data?.write("restore.exit", "1");
      await world.servers.data?.write("restore.stderr", "nothing changed\n");
      await failure(restore(world));
      expect(game.log.at(-1)).toBe("start");
      expect(await world.servers.app?.read(HELD)).toBeUndefined();
    });

    it.each(layouts)(
      "keeps the game stopped and the hold when the data %s may be partly changed, until its copy is back",
      async (_where, make, server) => {
        const world = await make();
        const game = new FakeGame(world);
        await storeDb(world, server);
        await world.servers[server]?.write("restore.exit", "5");
        await world.servers[server]?.write("restore.stderr", "the put-back failed\n");
        const error = await failure(restore(world));
        expect(error.message).toContain(
          "may be partly changed, and deploys stay held and the game stays stopped until that data is back",
        );
        expect(error.hint).toContain(`opscrew restore ${SAVED} --allow-other-version`);
        expect(error.hint).toContain("starts the game");
        expect(game.log).toEqual(["stop", `restore on ${server} (game inactive)`]);
        const held = `restore\ngame\n${server}:db=${SAVED}\n`;
        expect(await world.servers.app?.read(HELD)).toBe(held);

        // A restore that fails before it changes anything, and one that puts its own copy back.
        await world.servers[server]?.write("saved.id", "20261108T120000Z");
        await world.servers[server]?.write("restore.exit", "1");
        const second = await failure(restore(world));
        expect(second.hint).toContain("An earlier restore didn't finish: db");
        expect(second.hint).toContain(`opscrew restore ${SAVED} --allow-other-version`);
        expect(second.hint).toContain("the game stays stopped and deploys stay held");
        expect(game.log).not.toContain("start");
        expect(await world.servers.app?.read(HELD)).toBe(held);
        game.log.splice(2);

        // The command it names puts the data back and starts the game that ran.
        await storeDb(world, server, SAVED);
        await rm(join(world.servers[server]?.dir ?? "", "restore.exit"));
        await restore(world, SAVED);
        expect(world.handler.requests.at(-1)?.details).toContain(
          "is stopped since an earlier restore that didn't finish",
        );
        expect(game.log.slice(2)).toEqual([`restore on ${server} (game inactive)`, "start"]);
        expect(await world.servers.app?.read(HELD)).toBeUndefined();
      },
    );

    it("keeps the game stopped after a restore of another service", async () => {
      const world = await nativeSnapshots((plan) =>
        DeployPlanSchema.parse({
          ...plan,
          services: plan.services.flatMap((service) => [service, { ...service, name: "stats" }]),
        }),
      );
      const game = new FakeGame(world);
      game.unit = "inactive";
      const about = {
        id: ID,
        kind: "manual",
        taken: "2026-11-06T19:00:00Z",
        version: "",
        services: ["db", "stats"].map((name) => ({
          ...DUMP_PARTS[0],
          name,
          file: `${name}.dump`,
        })),
      };
      await world.servers.data?.write(`.snapshots/${ID}/about.json`, `${JSON.stringify(about)}\n`);
      const held = `restore\ngame\ndata:db=${SAVED}\n`;
      await world.servers.app?.write(HELD, held);
      const only = (name: string) =>
        restoreSnapshot(world.deps, ID, {
          services: world.services,
          allowOtherVersion: true,
          only: name,
        });
      await only("stats");
      expect(world.handler.requests.at(-1)?.details).toContain("and stays stopped");
      expect(world.deps.reporter.text()).toContain("the game stays stopped and deploys stay held");
      expect(world.deps.reporter.text()).not.toContain("start it on its server");
      expect(game.log).toEqual(["restore on data (game inactive)"]);
      expect(await world.servers.app?.read(HELD)).toBe(held);
      await only("db");
      expect(game.log.at(-1)).toBe("start");
      expect(await world.servers.app?.read(HELD)).toBeUndefined();
    });

    it("refuses a restore onto a replacement server while the game runs there", async () => {
      const world = await oneHost((plan) =>
        DeployPlanSchema.parse({
          ...plan,
          services: plan.services.map((service) => ({
            ...service,
            version: "17",
            options: { ...service.options, logins: "separate", extensions: ["vector"] },
          })),
          deployment: {
            ...plan.deployment,
            placement: { db: "app" },
            postgresDataGenerations: { db: "a".repeat(64) },
          },
        }),
      );
      const game = new FakeGame(world);
      await storeDb(world, "app", ID, IMAGES.pgvector.ref);
      const app = world.servers.app;
      if (app === undefined) throw new Error("no game host");
      app.answer = (command) =>
        command.includes("machine-id") && command.includes("echo present")
          ? ok(`absent ${"d".repeat(64)} ${"e".repeat(64)} ${"c".repeat(64)}`)
          : undefined;
      const error = await failure(
        restoreSnapshot(world.deps, ID, {
          services: world.services,
          allowOtherVersion: true,
          only: "db",
        }),
      );
      expect(error.message).toContain("The game runs on the replacement server");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("systemctl stop opscrew-gamesrv-");
      expect(world.handler.requests).toEqual([]);
      expect(game.log).toEqual([]);
    });

    it.each([
      ["none", "root"],
      ["sudo-password", "sudo"],
    ])("refuses while the game runs and the login has no way to root (%s)", async (privilege) => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      game.privilege = privilege;
      await storeDb(world);
      const error = await failure(restore(world));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain(
        `sudo systemctl stop opscrew-gamesrv-${world.plan.app.name}.service`,
      );
      expect(world.handler.requests).toEqual([]);
      // Stopped by the user, it is restored and stays stopped.
      game.unit = "inactive";
      await restore(world);
      expect(game.log).toEqual(["restore on data (game inactive)"]);
      expect(game.guardedDuring).toEqual([false]);
      expect(world.handler.requests.at(-1)?.details).toContain(
        "Don't reboot that server before the restore ends: the game would start",
      );
    });

    it("refuses while the game starts, stops or updates", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      await storeDb(world);
      game.unit = "activating";
      expect((await failure(restore(world))).message).toContain("is starting or stopping");
      game.unit = "active";
      game.update = "active";
      expect((await failure(restore(world))).message).toContain("The game's update runs");
      expect(world.handler.requests).toEqual([]);
      expect(game.log).toEqual([]);
    });

    it("changes nothing when the game doesn't stop, or started after the approval", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      await storeDb(world);
      game.fail.set("stop", {
        exitCode: 3,
        stdout: "",
        stderr: "opscrew: systemd could not stop it.\n",
      });
      const error = await failure(restore(world));
      expect(error.message).toContain("systemd could not stop it.");
      expect(error.message).toContain("no data was changed. The game runs.");
      expect(game.log).toEqual(["stop", "start"]);
      expect(await world.servers.app?.read(HELD)).toBeUndefined();

      // With an earlier restore's data still to go back, it doesn't start the game again.
      const held = `restore\ngame\ndata:db=${SAVED}\n`;
      await world.servers.app?.write(HELD, held);
      game.log.length = 0;
      game.fail.set("stop", { exitCode: 3, stdout: "", stderr: "opscrew: no.\n" });
      const earlier = await failure(restore(world));
      expect(earlier.message).toContain("OpsCrew did not start the game again: an earlier restore");
      expect(earlier.hint).toContain(`opscrew restore ${SAVED} --allow-other-version`);
      expect(earlier.hint).toContain("systemctl restart opscrew-gamesrv-");
      expect(game.log).toEqual(["stop"]);
      expect(await world.servers.app?.read(HELD)).toBe(held);

      const late = await nativeSnapshots();
      const started = new FakeGame(late);
      await storeDb(late);
      started.unit = "inactive";
      let reads = 0;
      started.onRead = () => {
        reads += 1;
        if (reads === 2) started.unit = "active";
      };
      expect((await failure(restore(late))).message).toContain(
        "started after the restore was planned",
      );
      expect(started.log).toEqual([]);
      expect(await late.servers.app?.read(HELD)).toBeUndefined();
    });

    it("names the start command when the game doesn't start again, with the deploys let through", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      await storeDb(world);
      game.fail.set("start", { exitCode: 3, stdout: "", stderr: "opscrew: no tmux.\n" });
      const error = await failure(restore(world));
      expect(error.message).toContain(`OpsCrew restored the snapshot ${ID}`);
      expect(error.message).toContain("The game did not start again");
      expect(error.hint).toContain("systemctl restart opscrew-gamesrv-");
      expect(await world.servers.app?.read(HELD)).toBeUndefined();
    });

    it("takes the hold only under the app's start lock, and keeps an unfinished restore's", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      game.unit = "inactive";
      await storeDb(world);
      const held = `restore\ngame\ndata:db=${SAVED}\n`;
      await world.servers.app?.write(HELD, held);
      await world.servers.app?.write("lock.held", "");
      const error = await failure(restore(world));
      expect(error.message).toContain("A deploy or another change of the app is running there.");
      expect(game.log).toEqual([]);
      expect(await world.servers.app?.read(HELD)).toBe(held);
    });

    it("never removes a hold that another change took meanwhile", async () => {
      const world = await nativeSnapshots();
      const game = new FakeGame(world);
      await storeDb(world);
      const rotation = `rotation ${"a".repeat(64)}\n`;
      let taken = false;
      const connect = world.services.remote;
      world.services.remote = (host) => {
        const shell = connect?.(host);
        if (shell === undefined) throw new Error("no shell");
        return {
          host,
          run: async (command, options) => {
            const result = await shell.run(command, options);
            // Once, right before the restore ends its own hold.
            if (game.log.at(-1) === "start" && !taken) {
              taken = true;
              await world.servers.app?.write(HELD, rotation);
            }
            return result;
          },
        };
      };
      await restore(world);
      expect(taken).toBe(true);
      expect(await world.servers.app?.read(HELD)).toBe(rotation);
    });

    it("restores the copy from the bucket with --from offsite", async () => {
      const world = await nativeSnapshots((plan) =>
        DeployPlanSchema.parse({
          ...plan,
          snapshots: {
            offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1" },
          },
        }),
      );
      const game = new FakeGame(world);
      const key = generateAgeIdentity();
      const bucket = new FakeBucket("shop-backups");
      const about = {
        id: ID,
        kind: "manual",
        taken: "2026-11-06T19:00:00Z",
        version: "",
        services: DUMP_PARTS.map((part) => ({ ...part, size: 4 })),
      };
      bucket.put(`${ID}/data/db.dump.age`, "dump", key.recipient);
      bucket.put(`${ID}/data/about.json.age`, JSON.stringify(about), key.recipient);
      world.deps.env = { ...world.deps.env, ...OFFSITE_ENV };
      world.deps.runner = bucket.runner(world.deps.runner);
      world.deps.streams = bucket.streams();
      const folder = `/srv/apps/${world.plan.app.name}/.snapshots`;
      const docker = snapshotsDocker(folder);
      const reached: string[] = [];
      await restoreSnapshot(world.deps, ID, {
        services: {
          ...world.services,
          docker: (server: string) => {
            reached.push(server);
            return docker;
          },
        },
        from: "offsite",
        identity: key.identity,
        allowOtherVersion: true,
      });
      expect(reached).toEqual(["data"]);
      expect(docker.folders.get(folder)?.files.get(`${ID}/db.dump`)?.data?.toString()).toBe("dump");
      expect(game.log).toEqual(["stop", "restore on data (game inactive)", "start"]);
      const shown = everythingShown(world);
      for (const secret of [OFFSITE_KEY.secretAccessKey, OFFSITE_KEY.accessKeyId, key.identity]) {
        expect(shown).not.toContain(secret);
      }
    });

    it("refuses a restore drill, as the game host keeps no data", async () => {
      const world = await nativeSnapshots();
      await storeDb(world);
      const error = await failure(
        drillSnapshot(world.deps, undefined, { services: world.services }),
      );
      expect(error.message).toContain("keeps no data on the app's server");
      expect(error.message).toContain("Nothing was changed.");
      expect(world.handler.requests).toEqual([]);
    });

    it("shows no secret or address in a snapshot, a list or a restore", async () => {
      const world = await nativeSnapshots();
      new FakeGame(world);
      await storeDb(world);
      const secret = fakeSecret("stripe-live-key", "native-restore");
      await world.servers.app?.write("app.env", `DB_SECRET=${secret}\n`);
      await world.servers.data?.write("db.env", `POSTGRES_PASSWORD=${secret}\n`);
      const taken = await takeSnapshot(world.deps, { services: world.services });
      const listed = await listSnapshots(world.deps, { services: world.services });
      await restore(world);
      const shown = `${everythingShown(world)}${JSON.stringify([taken, listed])}`;
      for (const hidden of [secret, DATA_IPV4, SERVER_IPV4]) expect(shown).not.toContain(hidden);
    });

    it("never takes over another's hold", async () => {
      const world = await nativeSnapshots();
      await storeDb(world);
      await world.servers.app?.write(HELD, `rotation ${"a".repeat(64)}\n`);
      await expect(
        restoreSnapshot(world.deps, ID, { services: world.services, allowOtherVersion: true }),
      ).rejects.toThrow("holds the app");
      expect(await world.servers.app?.read(HELD)).toBe(`rotation ${"a".repeat(64)}\n`);
      expect(await world.servers.data?.calls()).not.toContain(`restore ${ID}`);
    });
  },
);
