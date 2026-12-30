/** The hold's shell, run for real beside stand-ins for Docker: who gives way to whom, and when. */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { SWARM_HOLD_STALE_SECONDS } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { holdSwarmApp } from "./swarm";
import { planSwarmAutoscaleInstall } from "./swarm-autoscale";
import { heldSwarmRemote, SwarmHoldLostError } from "./swarm-hold";
import {
  acquireSwarmSnapshotHold,
  discardOwnSwarmSnapshot,
  forgetSwarmSnapshotRun,
  inspectSwarmServiceImages,
  inspectSwarmServiceReplicas,
  leaveSwarmSnapshotHold,
  readSwarmSnapshotRoom,
  releaseSwarmSnapshotHold,
  runningSwarmServices,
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
    // A deploy asks for the Swarm alone, a snapshot for its node too.
    `case "$*" in info*NodeID*) echo "active true ${CLUSTER} ${NODE}"; exit 0 ;; info*) echo "active true ${CLUSTER}"; exit 0 ;; esac`,
    'case "$1 $2" in',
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
        [
          "-c",
          command
            .replaceAll("/srv/apps", `${posix}/apps`)
            // A deploy's script sets its own PATH, without the test's `docker`.
            .replace("PATH=/usr/local/sbin:", `PATH=${posix}/bin:/usr/local/sbin:`),
        ],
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

describe("a hold whose run was cut off, to a deploy and to the autoscaler", () => {
  const deploy = ({ remote }: ReturnType<typeof manager>) =>
    holdSwarmApp(
      remote,
      { clusterId: CLUSTER, stackName: "opscrew-shop", holder: "rotation abc" },
      { run: 7, again: "opscrew provision" },
      new Map(),
    );
  /** The helper the timer runs, from its lock on: true when it goes on to scale. */
  const scales = async ({ remote, log }: ReturnType<typeof manager>) => {
    const { files } = planSwarmAutoscaleInstall(
      {
        ...{ active: true, controlAvailable: true, clusterId: CLUSTER, nodeId: NODE },
        ...{ hasDropIn: false, hasTimer: false, hasHelper: false },
      },
      { app: "shop", environment: "prod", recipeJson: "{}", allowScaleInRemoval: true },
    );
    const helper = files.helperScript;
    const before = "set -eu\nAPP=shop RECIPE=r GATE=g EXPECTED=e NODE_IMAGE=i\n";
    const { exitCode, stderr } = await remote.run(before + helper.slice(helper.indexOf("LOCK=")));
    expect(exitCode, stderr).toBe(0);
    return log().includes("run --rm");
  };

  it("stops neither once it is silent and nothing was stopped, and its run changes nothing more", async () => {
    const dead = manager();
    await acquireSwarmSnapshotHold(dead.remote, FIRST);
    await expect(deploy(dead)).rejects.toThrow(/snapshot or restore is currently holding/);
    expect(await scales(dead)).toBe(false);
    dead.silent(SWARM_HOLD_STALE_SECONDS + 5);
    await deploy(dead);
    expect(dead.held()).toBe("rotation abc");

    const other = manager();
    await acquireSwarmSnapshotHold(other.remote, FIRST);
    other.silent(SWARM_HOLD_STALE_SECONDS + 5);
    expect(await scales(other)).toBe(true);
    await expect(heldSwarmRemote(other.remote, FIRST).run("true")).rejects.toBeInstanceOf(
      SwarmHoldLostError,
    );
    // A scheduled one keeps the lock while it runs, and the lock is free.
    const scheduled = manager();
    writeFileSync(scheduled.at(".held"), "scheduled-snapshot-1767052800-42\n");
    await deploy(scheduled);
  });

  it("stops both while its services are at 0, however long ago, and so does a rotation's", async () => {
    const stopped = manager();
    await acquireSwarmSnapshotHold(stopped.remote, FIRST);
    writeFileSync(stopped.at(".swarm-scale"), "# version=1\napp=2\n");
    stopped.silent(SWARM_HOLD_STALE_SECONDS + 3600);
    await expect(deploy(stopped)).rejects.toThrow(/snapshot or restore is currently holding/);
    expect(await scales(stopped)).toBe(false);
    expect(stopped.held()).toBe(FIRST.holder);

    const rotation = manager();
    writeFileSync(rotation.at(".held"), "rotation def\n");
    await expect(deploy(rotation)).rejects.toThrow(/credential rotation/);
    expect(await scales(rotation)).toBe(false);
  });

  it("is forgotten with the record once the app's stack is gone, but for a rotation's", async () => {
    const gone = manager();
    await acquireSwarmSnapshotHold(gone.remote, FIRST);
    writeFileSync(gone.at(".swarm-scale"), "# version=1\napp=2\n");
    mkdirSync(gone.at("20261227T120000Z"));
    await forgetSwarmSnapshotRun(gone.remote, "shop");
    expect(readdirSync(gone.at("."))).toEqual(["20261227T120000Z"]);
    writeFileSync(gone.at(".held"), "rotation def\n");
    await forgetSwarmSnapshotRun(gone.remote, "shop");
    expect(gone.held()).toBe("rotation def");
  });
});

describe("what the stack runs", () => {
  it("reads the images and the running services, and says to provision one that isn't there", async () => {
    const { remote } = manager({
      "service inspect":
        'case "$*" in *opscrew-shop_app) echo "image app ghcr.io/acme/shop@sha256:ab" ;; *) echo "Error: no such service: x" >&2; exit 1 ;; esac',
      "service ls":
        'printf "%s\\n" "opscrew-shop_app 2/2" "opscrew-shop_release 0/0" "opscrew-shop_old 0/1"',
    });
    expect(await inspectSwarmServiceImages(remote, "opscrew-shop", ["app", "db"])).toEqual(
      new Map([["app", "ghcr.io/acme/shop@sha256:ab"]]),
    );
    expect(await runningSwarmServices(remote, "opscrew-shop")).toEqual(["app", "old"]);
    await expect(inspectSwarmServiceReplicas(remote, "opscrew-shop", "pg")).rejects.toMatchObject({
      message: expect.stringContaining("opscrew-shop_pg isn't on your Docker Swarm"),
      hint: expect.stringContaining("opscrew provision"),
    });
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

  it("makes no volume that isn't there, to copy it or to put it back", async () => {
    const { remote, log } = manager({ "volume inspect": "exit 1" });
    const refused = {
      message: expect.stringContaining("The volume opscrew-shop_files isn't on"),
      hint: expect.stringContaining("opscrew provision"),
    };
    await expect(swarmVolumeArchive(remote, archive("backup", true))).rejects.toMatchObject(
      refused,
    );
    await expect(swarmVolumeArchive(remote, archive("backup"))).rejects.toMatchObject(refused);
    const restore = swarmVolumeArchive(remote, archive("restore"));
    await expect(restore).rejects.toMatchObject(refused);
    await expect(restore).rejects.not.toBeInstanceOf(SwarmVolumePartialRestoreError);
    await expect(
      readSwarmSnapshotRoom(remote, {
        ...{ app: "shop", stackName: "opscrew-shop", volumeKeys: ["files"] },
        busyboxImage: "busybox:1.36",
      }),
    ).rejects.toMatchObject(refused);
    expect(log()).not.toContain("run --rm");
  });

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
