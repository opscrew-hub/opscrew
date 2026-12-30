/** The hold's shell, run for real beside stand-ins for Docker: who gives way to whom, and when. */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { heldSwarmRemote, SWARM_HOLD_STALE_SECONDS, SwarmHoldLostError } from "./swarm-hold";
import {
  acquireSwarmSnapshotHold,
  discardOwnSwarmSnapshot,
  leaveSwarmSnapshotHold,
  readSwarmSnapshotRoom,
  releaseSwarmSnapshotHold,
  SwarmVolumePartialRestoreError,
  swarmOnlineRestore,
  swarmVolumeArchive,
} from "./swarm-snapshots";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";
const WINDOWS = process.platform === "win32";
const SH = WINDOWS ? "C:\\Program Files\\Git\\usr\\bin\\sh.exe" : "sh";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A manager whose `/srv/apps` is a temporary folder, and whose `docker` runs `cases`. */
function manager(cases: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "opscrew-swarm-hold-"));
  roots.push(root);
  const posix = WINDOWS
    ? root.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/")
    : root;
  const snapshots = join(root, "apps", "shop", ".snapshots");
  mkdirSync(snapshots, { recursive: true });
  mkdirSync(join(root, "bin"));
  const docker = [
    "#!/bin/sh",
    `echo "$1 $2" >> "${posix}/log"`,
    'case "$1 $2" in',
    `  "info "*) echo "active true ${CLUSTER} ${NODE}" ;;`,
    ...Object.entries(cases).map(([call, does]) => `  "${call}"*) ${does} ;;`),
    "esac",
    "",
  ].join("\n");
  const tools: Record<string, string> = {
    docker,
    df: '#!/bin/sh\necho head\necho "disk 1000 1 400 1% /"\n',
    ...(WINDOWS ? { flock: "#!/bin/sh\nexit 0\n" } : {}),
  };
  for (const [name, text] of Object.entries(tools)) {
    writeFileSync(join(root, "bin", name), text);
    chmodSync(join(root, "bin", name), 0o755);
  }
  const path = [
    join(root, "bin"),
    ...(WINDOWS ? ["C:\\Program Files\\Git\\usr\\bin"] : []),
    process.env.PATH ?? "",
  ].join(WINDOWS ? ";" : ":");
  const remote: RemoteExec = {
    host: "swarm-manager.test",
    run: async (command, options) => {
      const { status, stdout, stderr } = spawnSync(
        SH,
        ["-c", command.replaceAll("/srv/apps", `${posix}/apps`)],
        {
          env: { ...process.env, PATH: path },
          encoding: "utf8",
          input: options?.input ?? "",
          timeout: 60_000,
        },
      );
      return { exitCode: status ?? 1, stdout, stderr };
    },
  };
  return {
    remote,
    at: (name: string) => join(snapshots, name),
    held: () => readFileSync(join(snapshots, ".held"), "utf8").trim(),
    log: () => (existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8") : ""),
    /** The run was last heard of `seconds` ago. */
    silent: (seconds: number) => {
      const then = new Date(Date.now() - seconds * 1000);
      utimesSync(join(snapshots, ".held-alive"), then, then);
    },
  };
}

const run = (id: string) => ({
  app: "shop",
  clusterId: CLUSTER,
  dataNodeId: NODE,
  holder: `opscrew-swarm-scale-shop-${id}`,
});
const FIRST = run("aaaaaaaaaaaa");
const SECOND = run("bbbbbbbbbbbb");

describe("the hold of a snapshot or restore by hand", () => {
  it("keeps a second run away while the first goes on, and lets go at its end", async () => {
    const { remote, at, held, silent } = manager();
    await acquireSwarmSnapshotHold(remote, FIRST);
    await expect(acquireSwarmSnapshotHold(remote, SECOND)).rejects.toMatchObject({
      message: expect.stringContaining('currently holding "shop"'),
      hint: expect.stringContaining("gives way 2 minutes after it stopped"),
    });
    // Any command of the first one shows that it goes on.
    silent(SWARM_HOLD_STALE_SECONDS + 60);
    const seen = await heldSwarmRemote(remote, FIRST).run("cat; exit 3", { input: "in" });
    expect(seen).toMatchObject({ exitCode: 3, stdout: "in" });
    await expect(acquireSwarmSnapshotHold(remote, SECOND)).rejects.toThrow(/currently holding/);
    expect(held()).toBe(FIRST.holder);

    // Only its own hold is let go.
    await releaseSwarmSnapshotHold(remote, SECOND);
    expect(held()).toBe(FIRST.holder);
    await releaseSwarmSnapshotHold(remote, FIRST);
    expect([existsSync(at(".held")), existsSync(at(".held-alive"))]).toEqual([false, false]);
  });

  it("gives way once its run was cut off, which then changes nothing more", async () => {
    const { remote, at, held, silent } = manager();
    await acquireSwarmSnapshotHold(remote, FIRST);
    mkdirSync(at("20261228T120000Z.partial"));
    mkdirSync(at("20261227T120000Z"));
    silent(SWARM_HOLD_STALE_SECONDS + 5);
    await acquireSwarmSnapshotHold(remote, SECOND);
    expect(held()).toBe(SECOND.holder);
    // Its unfinished copy goes, a finished snapshot stays.
    expect(existsSync(at("20261228T120000Z.partial"))).toBe(false);
    expect(existsSync(at("20261227T120000Z"))).toBe(true);

    const late = heldSwarmRemote(remote, FIRST).run("touch /srv/apps/shop/.snapshots/late");
    await expect(late).rejects.toBeInstanceOf(SwarmHoldLostError);
    expect(existsSync(at("late"))).toBe(false);
  });

  it("takes over at once from a scheduled snapshot without its lock, and from one that ended held", async () => {
    const { remote, at, held } = manager();
    writeFileSync(at(".held"), "scheduled-snapshot-1767052800-42\n");
    await acquireSwarmSnapshotHold(remote, FIRST);
    expect(held()).toBe(FIRST.holder);
    await leaveSwarmSnapshotHold(remote, FIRST);
    expect(held()).toBe(FIRST.holder);
    await acquireSwarmSnapshotHold(remote, SECOND);
    expect(held()).toBe(SECOND.holder);
  });

  it("never takes over from a rotation", async () => {
    const { remote, at, held } = manager();
    writeFileSync(at(".held"), "rotation-abc\n");
    await expect(acquireSwarmSnapshotHold(remote, FIRST)).rejects.toThrow(/currently holding/);
    expect(held()).toBe("rotation-abc");
  });

  it("isn't taken while a release command runs, and is once that has ended", async () => {
    const release = (task: string) => ({
      "service ls": "echo opscrew-shop_release",
      "service ps": `echo "${task}"`,
    });
    const running = manager(release("Running Preparing 2 seconds ago"));
    await expect(acquireSwarmSnapshotHold(running.remote, FIRST)).rejects.toThrow(
      /release command of a deploy of "shop" still runs/,
    );
    expect(existsSync(running.at(".held"))).toBe(false);
    const over = manager(release("Shutdown Failed 2 seconds ago"));
    await acquireSwarmSnapshotHold(over.remote, FIRST);
    expect(over.held()).toBe(FIRST.holder);
    // When Docker can't say, it isn't taken either.
    const unknown = manager({ "service ls": "exit 1" });
    await expect(acquireSwarmSnapshotHold(unknown.remote, FIRST)).rejects.toThrow(/Could not/);
    expect(existsSync(unknown.at(".held"))).toBe(false);
  });
});

describe("a volume's copy and restore", () => {
  const archive = (mode: "backup" | "restore", live?: boolean) => ({
    clusterId: CLUSTER,
    dataNodeId: NODE,
    stackName: "opscrew-shop",
    volumeKey: "files",
    mode,
    archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar",
    busyboxImage: "busybox:1.36",
    ...(live === undefined ? {} : { live }),
  });

  it("touches nothing while a container still mounts the volume, but for a copy made live", async () => {
    const { remote, log } = manager({ "ps --filter": "echo opscrew-shop_old.1.abc123" });
    for (const mode of ["backup", "restore"] as const) {
      const refused = swarmVolumeArchive(remote, archive(mode));
      await expect(refused).rejects.toThrow(
        /^opscrew-shop_old still uses the volume opscrew-shop_files/,
      );
      await expect(refused).rejects.not.toBeInstanceOf(SwarmVolumePartialRestoreError);
    }
    expect(log()).not.toContain("run --rm");
    await swarmVolumeArchive(remote, archive("backup", true)).catch(() => undefined);
    expect(log()).toContain("run --rm");
  }, 60_000);

  it("copies nothing when Docker can't say who mounts it", async () => {
    const { remote, log } = manager({ "ps --filter": "exit 1" });
    await expect(swarmVolumeArchive(remote, archive("backup"))).rejects.toThrow(/failed/);
    expect(log()).not.toContain("run --rm");
  });

  it("calls the data half restored after a lost connection or a time-out, and only then", async () => {
    const answers = (run: RemoteExec["run"]): RemoteExec => ({ host: "swarm-manager.test", run });
    const lost = answers(() => Promise.reject(new Error("read ECONNRESET")));
    const slow = answers(async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: true }));
    const online = {
      ...archive("restore"),
      serviceName: "db",
      restoreCommand: "pg_restore",
    };
    for (const remote of [lost, slow]) {
      for (const restore of [
        swarmVolumeArchive(remote, archive("restore")),
        swarmOnlineRestore(remote, online),
      ]) {
        await expect(restore).rejects.toBeInstanceOf(SwarmVolumePartialRestoreError);
      }
    }
    for (const exitCode of [3, 10]) {
      const untouched = answers(async () => ({ exitCode, stdout: "", stderr: "" }));
      const failed = swarmVolumeArchive(untouched, archive("restore"));
      await expect(failed).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
      await expect(failed).rejects.not.toBeInstanceOf(SwarmVolumePartialRestoreError);
    }
    const taken = answers(() => Promise.reject(new SwarmHoldLostError("shop")));
    await expect(swarmVolumeArchive(taken, archive("restore"))).rejects.toBeInstanceOf(
      SwarmHoldLostError,
    );
  });
});

describe("the room for a snapshot", () => {
  const input = { app: "shop", stackName: "opscrew-shop", busyboxImage: "busybox:1.36" };

  it("reads the disk and what the folders hold, and fails when it can't", async () => {
    const { remote } = manager({ "run --rm": "echo '321 /size'" });
    expect(await readSwarmSnapshotRoom(remote, { ...input, volumeKeys: ["files"] })).toEqual({
      totalKb: 1000,
      freeKb: 400,
      dataKb: 321,
    });
    expect(await readSwarmSnapshotRoom(remote, { ...input, volumeKeys: [] })).toMatchObject({
      dataKb: 0,
    });
    const broken = manager({ "run --rm": "exit 1" });
    await expect(
      readSwarmSnapshotRoom(broken.remote, { ...input, volumeKeys: ["files"] }),
    ).rejects.toThrow(/Could not read the free disk/);
  });

  it("removes only the unfinished snapshot", async () => {
    const { remote, at } = manager();
    mkdirSync(at("20261228T120000Z.partial"));
    mkdirSync(at("20261228T120000Z"));
    await discardOwnSwarmSnapshot(remote, { app: "shop", id: "20261228T120000Z" });
    expect(existsSync(at("20261228T120000Z.partial"))).toBe(false);
    expect(existsSync(at("20261228T120000Z"))).toBe(true);
  });
});
