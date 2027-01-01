/**
 * {@link lostWorld} of an app with copies off its lost server (`snapshots.offsite`): a bucket
 * played by a fake rclone, encrypted to a new age key, and the new server's app folder as a real
 * folder, where each command of the restore runs under `sh` with a stand-in for `snapshot.sh`
 * (`FakeSnapshotServer`). A restore there writes the copy's file into the server's database, so a
 * test sees what the app's first start found (`starts`).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CommandResult } from "@opscrew/contracts";
import { generateAgeIdentity } from "@opscrew/core";
import { shellQuote, snapshotParts } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { sopsConfigFile, writeRecord } from "../../secrets/store";
import { FakeBucket, OFFSITE_ENV, placeCopy } from "../../snapshot/__fixtures__/bucket";
import { FakeSnapshotServer } from "../../snapshot/__fixtures__/server";
import { APP, BUILT_IMAGE } from "../../testing/move";
import type { RetargetOptions, RetargetResult } from "../types";
import { crashAfter } from "./assert";
import { broken, type LostWorldOptions, lostWorld } from "./lost";

const APP_FOLDER = `/srv/apps/${APP}`;
const SNAPSHOTS = `${APP_FOLDER}/.snapshots`;
/** What the restore's commands begin with ({@link deployHost}). */
const IN_FOLDER = `cd ${shellQuote(APP_FOLDER)} || exit 3; `;
const RESTORE = /snapshot\.sh 'restore' '([^']+)' '--only' '([^']+)'/;

/** The copies of a test, the newest first: the clock says 2026-10-13T12:00:00Z. */
export const NEWEST = "20261013T030000Z";
export const OLDER = "20261012T030000Z";

export interface CopyOptions {
  /** What the copy holds, by part (default: every part of the plan's data on the app's server). */
  data?: Record<string, string>;
  /** The version that ran then (default: the one the fakes' deploy workflow builds). */
  version?: string;
  /** Another key than the user's. */
  recipient?: string;
}

export interface CopiesWorldOptions extends LostWorldOptions {
  /** More of `snapshots.offsite` than its bucket at Hetzner. */
  offsite?: Record<string, unknown>;
}

export async function copiesWorld(options: CopiesWorldOptions = {}) {
  const key = generateAgeIdentity();
  const bucket = new FakeBucket("shop-backups");
  const { change, offsite, ...rest } = options;
  const w = await lostWorld({
    ...rest,
    change: (plan) => ({
      ...(change?.(plan) ?? plan),
      snapshots: {
        offsite: {
          provider: "hetzner",
          bucket: "shop-backups",
          region: "fsn1",
          ...offsite,
        },
      } as DeployPlan["snapshots"],
    }),
  });
  Object.assign(w.deps.env, OFFSITE_ENV);
  // The recovery copy's public key, which the repository and this computer have of every app with
  // such copies.
  const sops = sopsConfigFile([key.recipient]);
  mkdirSync(dirname(join(w.paths.root, sops.path)), { recursive: true });
  writeFileSync(join(w.paths.root, sops.path), sops.content);
  await writeRecord(w.paths, { recipients: [key.recipient] });
  w.deps.runner = bucket.runner(w.deps.runner);
  const servers = w.deps.streams;
  const rclone = bucket.streams();
  w.deps.streams = {
    open: (command, args, runOptions) =>
      command === "docker" || servers === undefined
        ? rclone.open(command, args, runOptions)
        : servers.open(command, args, runOptions),
  };

  const parts = snapshotParts(w.plan);
  /** Puts the copy `id` into the bucket, as a scheduled snapshot's upload leaves it. */
  const put = (id: string, copy: CopyOptions = {}): void => {
    const { recipient = key.recipient, version = BUILT_IMAGE.slice(BUILT_IMAGE.indexOf("@") + 1) } =
      copy;
    const services = parts.map((part) => {
      const data = copy.data === undefined ? `${part.name} of ${id}` : copy.data[part.name];
      if (data === undefined) return { name: part.name, kind: part.kind, skipped: true };
      bucket.put(`${id}/${part.file}.age`, data, recipient);
      return {
        name: part.name,
        kind: part.kind,
        file: part.file,
        size: Buffer.byteLength(data),
        ...(part.image === undefined ? {} : { image: part.image }),
      };
    });
    const taken = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:00:00Z`;
    const about = { id, kind: "scheduled", taken, version, services };
    bucket.put(`${id}/about.json.age`, JSON.stringify(about), recipient);
  };

  const ip = w.newServer.ipv4;
  const host = w.hosts.host(ip);
  const machine = await FakeSnapshotServer.create(APP_FOLDER, { parts });
  const file = (...path: string[]) => join(machine.dir, ...path);
  const docker = w.hosts.docker(ip);
  const base = docker.onStart;
  docker.onStart = (container) => {
    const placed = placeCopy(docker, SNAPSHOTS, container);
    if (placed === undefined) return base?.(container);
    // What Docker received is on the server's disk.
    for (const [path, each] of docker.folders.get(SNAPSHOTS)?.files ?? []) {
      if (each.data === undefined) continue;
      mkdirSync(dirname(file(".snapshots", path)), { recursive: true });
      writeFileSync(file(".snapshots", path), each.data);
    }
    return placed;
  };

  /** What the app's own files hold on the new server, by part. */
  const files = new Map<string, string>();
  /** The database the app found at each start there. */
  const starts: string[] = [];
  /** Each part that was restored, with what it holds now. */
  const restored: string[] = [];
  const world = {
    ...w,
    key,
    bucket,
    put,
    machine,
    files,
    starts,
    restored,
    /** The options that start this world's move: the data comes back from the newest copy. */
    lose: { to: "digitalocean", serverLost: "app", identity: key.identity } as RetargetOptions,
    /** Answers a command in the app's folder first: an unreachable server, a crash. */
    breaks: undefined as ((command: string) => CommandResult | Error | undefined) | undefined,
    /** True while a restore holds the app on the new server. */
    held: () => existsSync(file(".snapshots", ".held")),
    /** The ids of the snapshots that are complete on the new server. */
    there: () =>
      existsSync(file(".snapshots"))
        ? readdirSync(file(".snapshots")).filter((id) => existsSync(file(".snapshots", id, "about.json")))
        : [],
    /** Runs the move with the key. */
    go: (more: RetargetOptions = {}): Promise<RetargetResult> =>
      w.move({ identity: key.identity, ...more }),
    /** Starts the move, and breaks it off with the new server there and nothing deployed. */
    async begin(more: RetargetOptions = {}): Promise<void> {
      crashAfter(w, "created");
      const said = await broken(w, { ...world.lose, ...more });
      if (!said.includes("interrupted")) throw new Error(said);
    },
  };

  const { remote } = w.services;
  w.services.remote = (address) => {
    const shell = remote?.(address);
    if (shell === undefined) throw new Error("the world has no shells");
    if (address !== ip) return shell;
    return {
      ...shell,
      run: async (command, runOptions) => {
        if (!command.startsWith(IN_FOLDER)) return shell.run(command, runOptions);
        const inner = command.slice(IN_FOLDER.length);
        w.events.push({ type: "remote", host: address, op: `in folder: ${inner}` });
        const failure = world.breaks?.(inner);
        if (failure instanceof Error) throw failure;
        if (failure !== undefined) return failure;
        // The move's marker is a file in that folder, which FakeHosts keeps.
        rmSync(file(".move.waiting"), { force: true });
        if (host.marker !== undefined) {
          writeFileSync(file(".move.waiting"), host.marker === "copied" ? "copied\n" : "");
        }
        const result = machine.sh(inner, runOptions?.input);
        const snapshots = docker.folders.get(SNAPSHOTS);
        if (snapshots === undefined && existsSync(file(".snapshots"))) docker.addFolder(SNAPSHOTS);
        for (const path of [...(snapshots?.files.keys() ?? [])]) {
          if (path !== "" && !existsSync(file(".snapshots", path))) snapshots?.files.delete(path);
        }
        const [, id = "", name] = RESTORE.exec(inner) ?? [];
        const part = parts.find((each) => each.name === name);
        if (part === undefined) return result;
        if (host.app) throw new Error(`the app runs while ${name} is restored`);
        const data = readFileSync(file(".snapshots", id, part.file), "utf8");
        // 5: neither the copy nor what was there before could be put back.
        const now =
          result.exitCode === 0 ? data : result.exitCode === 5 ? `part of ${data}` : undefined;
        if (now === undefined) return result;
        if (part.kind === "postgres") host.db = now;
        else files.set(part.name, now);
        restored.push(`${part.name}: ${now}`);
        return result;
      },
    };
  };

  const deploy = w.hosts.deploy.bind(w.hosts);
  w.hosts.deploy = (address, image) => {
    // The deploy script stops at a restore's hold before it changes anything.
    if (address === ip && world.held()) return "failed";
    const outcome = deploy(address, image);
    if (address === ip && (outcome === "moved" || outcome === "deployed")) starts.push(host.db);
    return outcome;
  };
  return world;
}

export type CopiesWorld = Awaited<ReturnType<typeof copiesWorld>>;
