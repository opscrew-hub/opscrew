import { rm } from "node:fs/promises";
import { join } from "node:path";
import { IMAGES } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { inEnvironment } from "../promote/__fixtures__/world";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { SH_AVAILABLE } from "./__fixtures__/server";
import {
  DATA_IPV4,
  everythingShown,
  type SnapshotWorld,
  snapshotWorld,
} from "./__fixtures__/world";
import { listSnapshots } from "./list";
import { restoreSnapshot } from "./restore";
import { takeSnapshot } from "./take";

const ID = "20261106T190000Z";
const HELD = ".snapshots/.held";

/**
 * Arma Reforger in staging with PostgreSQL `db` on `data` (feature 093): the game host has only the
 * game's login in the app's folder, so neither `snapshot.sh` nor the image's `.env`.
 */
async function nativeSnapshots(): Promise<SnapshotWorld> {
  const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
  const world = await snapshotWorld(inEnvironment(plan, "staging"));
  const app = world.servers.app;
  if (app === undefined) throw new Error("no game host");
  await rm(join(app.dir, "snapshot.sh"));
  await rm(join(app.dir, ".env"));
  await app.write("app.env", "# the game's login\n");
  return world;
}

/** Stores a snapshot of `db` on server data, which records no version: a game has none. */
async function storeDb(world: SnapshotWorld): Promise<void> {
  const about = {
    id: ID,
    kind: "manual",
    taken: "2026-11-06T19:00:00Z",
    version: "",
    services: [
      { name: "db", kind: "postgres", file: "db.dump", size: 100, image: IMAGES.postgres.ref },
    ],
  };
  await world.servers.data?.write(`.snapshots/${ID}/about.json`, `${JSON.stringify(about)}\n`);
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
      // The empty hold a restore leaves, which the deploy workflow stops on, gone afterwards.
      expect(heldDuring).toEqual([""]);
      expect(await world.servers.app?.read(HELD)).toBeUndefined();
      expect(await world.servers.app?.read("app.env")).toBe("# the game's login\n");
    });

    it("says before the approval that the game isn't stopped, and how to stop it", async () => {
      const world = await nativeSnapshots();
      await storeDb(world);
      await restoreSnapshot(world.deps, ID, {
        services: world.services,
        allowOtherVersion: true,
      });
      const details = world.handler.requests.at(-1)?.details ?? "";
      expect(details).toContain("OpsCrew doesn't stop the game");
      expect(details).toContain(
        `sudo systemctl stop opscrew-gamesrv-${world.plan.app.name}.service`,
      );
      expect(details).not.toContain("the app stops until its data is back");
      expect(everythingShown(world)).not.toContain("stopping it");
    });

    it("keeps the hold when the data may be partly changed", async () => {
      const world = await nativeSnapshots();
      await storeDb(world);
      await world.servers.data?.write("restore.exit", "5");
      await world.servers.data?.write("restore.stderr", "the put-back failed\n");
      await expect(
        restoreSnapshot(world.deps, ID, { services: world.services, allowOtherVersion: true }),
      ).rejects.toThrow("may be partly changed, and deploys stay held");
      expect(await world.servers.app?.read(HELD)).toBe("");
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
