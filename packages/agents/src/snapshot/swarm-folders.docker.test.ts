/**
 * A companion's database in the app's snapshots on a real, throwaway Swarm of two nodes
 * (`swarmNodes`): nothing that mounts its folder runs while the files are copied or put back, by
 * `opscrew snapshot`, by the scheduled snapshot and by `opscrew restore`; the copy is of a database
 * that had stopped cleanly; and the restored one opens with the rows of the snapshot. A run that was
 * cut off gives way to the next one, one that goes on doesn't, and half-restored files stay stopped.
 * The database that OpsCrew runs goes back with every companion stopped, also one without a folder that
 * writes to it all the time.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { inspectSwarmHost } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { renderOwnSwarmSnapshotUnits } from "@opscrew/iac-templates";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINUTES, type SwarmNodes, swarmNodes, until } from "../provision/__fixtures__/swarm-nodes";
import { provisionOwnSwarm } from "../provision/own-swarm";
import { recordOwnServer } from "../shared";
import {
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownSwarmPlan,
  projectRunner,
  type TestPhaseDeps,
} from "../testing";
import { restoreSnapshot } from "./restore";
import { takeSnapshot } from "./take";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping a Swarm's folder snapshots: ${SKIP}.`);

const STACK = "opscrew-shop";
const VOLUME = `${STACK}_vol_pgdata`;
/** The Debian image, whose `postgres` user is 999:999. */
const POSTGRES = {
  repository: "postgres",
  tag: "17-bookworm",
  digest: "sha256:b05ed042e6779f57c6a9b67eb475035c254a7ac8b6dfb1280491aa5bd83da3b8",
};
const POSTGRES_REF = `${POSTGRES.repository}:${POSTGRES.tag}@${POSTGRES.digest}`;
/** The services with a container that mounts the database's folder, one on each line. */
const MOUNTING = [
  ...["ps", "--filter", `volume=${VOLUME}`],
  ...["--format", '{{.Label "com.docker.swarm.service.name"}}'],
];

/** What `writer` runs, over and over. */
const BEAT = "create table if not exists beats(at timestamptz); insert into beats values (now())";
/** Them while the app runs; `companion_folders` gives a companion's new folder its owner. */
const RUNNING = [`${STACK}_app`, `${STACK}_companion_folders`, `${STACK}_pg`];

describe.skipIf(SKIP !== undefined)("a companion's database in a Swarm's snapshots", () => {
  let nodes: SwarmNodes;
  let deps: TestPhaseDeps;
  let taken = "";
  const base = ownSwarmPlan();
  const plan = DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      // The image's own folder, which the volumes are mounted in.
      build: {
        builder: "own-dockerfile",
        chosen: "auto",
        reason: "test",
        runtime: { language: "node", version: "24" },
        // The test's image is PostgreSQL's on Alpine.
        probe: "wget",
        workdir: "/app",
      },
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    storage: {
      volumes: [
        { name: "pgdata", dir: "pgdata", snapshot: "stopped" },
        { name: "uploads", dir: "uploads" },
      ],
    },
    companions: [
      {
        name: "pg",
        image: POSTGRES,
        memoryMb: 256,
        user: "999:999",
        env: { PGDATA: "/data/pg", POSTGRES_HOST_AUTH_METHOD: "trust" },
        volumes: [{ volume: "pgdata", target: "/data" }],
        healthCheck: { command: ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"] },
      },
      // It has no folder, and writes to the database that OpsCrew runs.
      {
        name: "writer",
        image: POSTGRES,
        memoryMb: 64,
        user: "999:999",
        envFrom: ["DATABASE_URL"],
        command: ["sh", "-c", `while :; do psql "$DATABASE_URL" -qc "${BEAT}"; sleep 0.2; done`],
      },
    ],
  });
  /** What mounted the database's folder each time a command read or wrote a volume, by the volume. */
  const seen: { volume: string; mounting: string[] }[] = [];
  const mounting = () =>
    nodes
      .onManager(...MOUNTING)
      .split("\n")
      .filter(Boolean)
      .sort();
  /** The stack's services with a copy wanted, each time a command puts the database `db` back. */
  const atRestore: string[][] = [];
  const wanted = () =>
    nodes
      .onManager(
        ...["service", "ls", "--format", "{{.Name}} {{.Replicas}}"],
        ...["--filter", `label=com.docker.stack.namespace=${STACK}`],
      )
      .split("\n")
      .filter((line) => line !== "" && !line.endsWith("0/0"))
      .map((line) => line.split(" ")[0] ?? "");
  const watching: RemoteExec = {
    host: OWN_IPV4,
    run: (command, options) => {
      if (command.includes(`${STACK}_db`) && command.includes("docker exec -i")) {
        atRestore.push(wanted());
      }
      const volume = /opscrew-shop_vol_(\w+):\/data/.exec(command)?.[1];
      if (volume !== undefined) seen.push({ volume, mounting: mounting() });
      return nodes.manager.run(command, options);
    },
  };
  const services = { remote: () => watching, github: null };
  const sql = (query: string) => {
    const filter = `label=com.docker.swarm.service.name=${STACK}_pg`;
    const id = nodes.onManager("ps", "--quiet", "--filter", filter).split("\n")[0] ?? "";
    return nodes.onManager(
      ...["exec", id, "psql", "-h", "127.0.0.1", "-U", "postgres"],
      ...["-v", "ON_ERROR_STOP=1", "-Atc", query],
    );
  };
  const rows = () => sql("select string_agg(name, ',' order by name) from kept");
  const replicas = (service: string) =>
    nodes.onManager(
      ...["service", "inspect", "--format", "{{.Spec.Mode.Replicated.Replicas}}"],
      `${STACK}_${service}`,
    );
  /** Waits until the app and the database run again, each with its one copy. */
  const back = async () => {
    expect([replicas("app"), replicas("pg"), replicas("writer")]).toEqual(["1", "1", "1"]);
    await until("the database", () => sql("select 1"));
    await until("the site", () => (nodes.site() === "v1" ? true : undefined));
  };
  /** The state the copied files of snapshot `id` say the database was in. */
  const copiedState = (id: string) =>
    nodes.onManager(
      ...["run", "--rm", "--network", "none", "--entrypoint", "sh"],
      ...["--volume", `/srv/apps/shop/.snapshots/${id}/volumes:/in:ro`, POSTGRES_REF, "-c"],
      "mkdir /tmp/copy && tar -xzf /in/pgdata.tar.gz -C /tmp/copy && LC_ALL=C /usr/lib/postgresql/17/bin/pg_controldata /tmp/copy/pg | grep 'cluster state'",
    );

  beforeAll(async () => {
    nodes = await swarmNodes();
    nodes.login();
    // A server has util-linux's `flock`; BusyBox's, in this node, knows no time limit.
    const added = await nodes.manager.run("apk add --no-cache flock");
    expect(added.exitCode, added.stderr).toBe(0);
    deps = await createTestPhaseDeps({ runner: projectRunner(`ssh-ed25519 ${ED25519}`) });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await recordOwnServer(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      hostKey: ED25519_FINGERPRINT,
      swarm: true,
    });
    const image = nodes.build("v1");
    await provisionOwnSwarm(
      deps,
      plan,
      { services: { own: { remote: () => nodes.manager } } },
      {
        image,
        build: undefined,
        private: true,
        write: async () => undefined,
        publish: async () => ({
          branch: "main",
          base: "main",
          published: false,
          pushed: false,
          storedNow: false,
        }),
      },
    );
    await back();
    sql("create table kept(name text); insert into kept values ('first')");
  }, 30 * MINUTES);
  afterAll(async () => nodes?.remove(), 5 * MINUTES);

  it("copies the database stopped, and the live folder while everything runs", {
    timeout: 15 * MINUTES,
  }, async () => {
    expect(mounting()).toEqual(RUNNING);
    taken = (await takeSnapshot(deps, { services })).id;
    expect(seen).toEqual(
      expect.arrayContaining([
        { volume: "pgdata", mounting: [] },
        { volume: "uploads", mounting: RUNNING },
      ]),
    );
    expect(seen).toHaveLength(2);
    expect(copiedState(taken)).toMatch(/: +shut down$/);
    await back();
    expect(rows()).toBe("first");
  });

  it("puts it back stopped, and the restored database opens with the snapshot's rows", {
    timeout: 15 * MINUTES,
  }, async () => {
    sql("insert into kept values ('later')");
    expect(rows()).toBe("first,later");
    seen.length = 0;
    const { saved } = await restoreSnapshot(deps, taken, { services });
    // The copy of the data as it was, then the restore.
    expect(seen.filter(({ volume }) => volume === "pgdata")).toEqual([
      { volume: "pgdata", mounting: [] },
      { volume: "pgdata", mounting: [] },
    ]);
    expect(copiedState(saved.app ?? "")).toMatch(/: +shut down$/);
    await back();
    expect(rows()).toBe("first");
    sql("insert into kept values ('after')");
    expect(rows()).toBe("after,first");
    // It never had to recover from files that were copied or replaced while it wrote.
    expect(nodes.onManager("service", "logs", "--raw", `${STACK}_pg`)).not.toMatch(
      /not properly shut down|was interrupted/,
    );
  });

  it("puts back the database that OpsCrew runs with every companion stopped", {
    timeout: 15 * MINUTES,
  }, async () => {
    const beats = () => Number(nodes.query(STACK, "select count(*) from beats"));
    await until("the companion's rows", () => (beats() > 0 ? true : undefined));
    nodes.query(STACK, "create table note(name text); insert into note values ('first')");
    const { id } = await takeSnapshot(deps, { services });
    await back();
    nodes.query(STACK, "insert into note values ('later')");
    atRestore.length = 0;
    await restoreSnapshot(deps, id, { services, only: "db" });
    expect(atRestore).toHaveLength(1);
    expect(atRestore[0]).toContain(`${STACK}_db`);
    for (const service of ["app", "pg", "writer"]) {
      expect(atRestore[0]).not.toContain(`${STACK}_${service}`);
    }
    await back();
    expect(nodes.query(STACK, "select string_agg(name, ',') from note")).toBe("first");
    // It writes again.
    const then = beats();
    await until("the companion's next rows", () => (beats() > then ? true : undefined));
  });

  it("restores nothing while the stack runs a service the plan no longer has", {
    timeout: 5 * MINUTES,
  }, async () => {
    nodes.onManager(
      ...["service", "create", "--detach", "--name", `${STACK}_old`, "--entrypoint", "sleep"],
      ...["--label", `com.docker.stack.namespace=${STACK}`, POSTGRES_REF, "3600"],
    );
    try {
      await expect(restoreSnapshot(deps, taken, { services })).rejects.toThrow(
        /^old still runs in the app's stack/,
      );
      expect([replicas("app"), replicas("pg")]).toEqual(["1", "1"]);
    } finally {
      nodes.onManager("service", "rm", `${STACK}_old`);
    }
    expect(await left()).toEqual([]);
  });

  /** The timer's script on the manager, with `docker` before the real one: a shell script's lines. */
  const installSchedule = async (docker: readonly string[]) => {
    const facts = await inspectSwarmHost(nodes.manager);
    const units = renderOwnSwarmSnapshotUnits(
      DeployPlanSchema.parse({ ...plan, snapshots: { schedule: { every: "daily", keep: 4 } } }),
      { clusterId: facts.clusterId ?? "", dataNodeId: facts.nodeId ?? "" },
    );
    const wrapper = ["#!/bin/sh", ...docker, 'exec /usr/local/bin/docker "$@"', ""].join("\n");
    const files = { "/tmp/watch/docker": wrapper, "/tmp/watch/snapshot.sh": units.script };
    for (const [path, input] of Object.entries(files)) {
      const put = `mkdir -p /tmp/watch && cat > ${path} && chmod 755 ${path}`;
      expect((await nodes.manager.run(put, { input })).exitCode).toBe(0);
    }
  };
  const scheduled = () =>
    nodes.manager.run("PATH=/tmp/watch:$PATH sh /tmp/watch/snapshot.sh", {
      timeoutMs: 10 * MINUTES,
    });
  /** The snapshots of `kind`, the oldest first. */
  const snapshots = async (kind: "manual" | "scheduled") =>
    (
      await nodes.manager.run(
        `cd /srv/apps/shop/.snapshots && grep -l '"kind":"${kind}"' [0-9]*/about.json | cut -d/ -f1 | sort`,
      )
    ).stdout
      .split("\n")
      .filter(Boolean);
  /** What still says that a run holds the app or left something, by its file. */
  const left = async () =>
    (
      await nodes.manager.run(
        "cd /srv/apps/shop/.snapshots && ls -d .held .held-alive .swarm-scale *.partial 2>/dev/null",
      )
    ).stdout
      .split("\n")
      .filter(Boolean);
  /** As if the run by hand that holds the app had not been heard of for hours. */
  const longAgo = async () => {
    const touched = await nodes.manager.run(
      "touch -t 202601010000 /srv/apps/shop/.snapshots/.held-alive",
    );
    expect(touched.exitCode, touched.stderr).toBe(0);
  };
  /** The manager as a command sees it whose connection is lost at the first one `at` matches. */
  const cutAt = (at: RegExp, first?: () => Promise<unknown>) => {
    let lost = false;
    const remote: RemoteExec = {
      host: OWN_IPV4,
      run: async (command, options) => {
        if (!lost && at.test(command)) {
          lost = true;
          await first?.();
        }
        if (lost) throw new Error("read ECONNRESET");
        return nodes.manager.run(command, options);
      },
    };
    return { remote: () => remote, github: null };
  };
  const copying = new RegExp(`${VOLUME}:/data:ro`);
  const restoring = new RegExp(`${VOLUME}:/data(?!:ro)`);

  it("stops it for the scheduled snapshot too", { timeout: 15 * MINUTES }, async () => {
    // It notes what mounts the folder at its copy.
    await installSchedule([
      `case "$*" in "run "*${VOLUME}:/data*)`,
      `  { echo copy; /usr/local/bin/docker ps --filter volume=${VOLUME} --format '{{.Label "com.docker.swarm.service.name"}}'; } >> /tmp/watch/seen ;;`,
      "esac",
    ]);
    const byHand = await snapshots("manual");
    const run = await scheduled();
    expect(run.exitCode, run.stderr).toBe(0);
    expect((await nodes.manager.run("cat /tmp/watch/seen")).stdout).toBe("copy\n");
    const made = await snapshots("scheduled");
    expect(made).toHaveLength(1);
    expect(copiedState(made[0] ?? "")).toMatch(/: +shut down$/);
    expect(await snapshots("manual")).toEqual(byHand);
    await back();
    expect(rows()).toBe("after,first");
  });

  it("lets only one of two snapshots by hand run at a time", {
    timeout: 15 * MINUTES,
  }, async () => {
    let refused: unknown;
    const first: RemoteExec = {
      host: OWN_IPV4,
      run: async (command, options) => {
        // While the first one has everything stopped, a second one starts.
        if (copying.test(command)) {
          refused = await takeSnapshot(deps, { services }).then(
            () => "taken",
            (error: unknown) => error,
          );
          expect([replicas("app"), replicas("pg")]).toEqual(["0", "0"]);
        }
        return nodes.manager.run(command, options);
      },
    };
    const { id } = await takeSnapshot(deps, { services: { remote: () => first, github: null } });
    expect(String(refused)).toMatch(/currently holding "shop"/);
    expect(copiedState(id)).toMatch(/: +shut down$/);
    expect(await left()).toEqual([]);
    await back();
  });

  it("starts them again after a snapshot by hand whose connection was lost, once the schedule runs", {
    timeout: 15 * MINUTES,
  }, async () => {
    await installSchedule([]);
    await expect(takeSnapshot(deps, { services: cutAt(copying) })).rejects.toThrow(/ECONNRESET/);
    expect([replicas("app"), replicas("pg")]).toEqual(["0", "0"]);
    // It may still go on, so the schedule leaves it alone, then takes over.
    expect((await scheduled()).exitCode).toBe(7);
    expect([replicas("app"), replicas("pg")]).toEqual(["0", "0"]);
    await longAgo();
    const run = await scheduled();
    expect(run.exitCode, run.stderr).toBe(0);
    expect(await left()).toEqual([]);
    await back();
    expect(rows()).toBe("after,first");
  });

  it("starts them again after a scheduled snapshot that was killed, with the next one by hand", {
    timeout: 15 * MINUTES,
  }, async () => {
    await installSchedule([
      `case "$*" in "run "*${VOLUME}:/data*) kill -9 "$PPID"; exit 1 ;; esac`,
    ]);
    expect((await scheduled()).exitCode).not.toBe(0);
    expect([replicas("app"), replicas("pg")]).toEqual(["0", "0"]);
    expect(await left()).toEqual(expect.arrayContaining([".held", ".swarm-scale"]));
    const { id } = await takeSnapshot(deps, { services });
    expect(copiedState(id)).toMatch(/: +shut down$/);
    expect(await left()).toEqual([]);
    await back();
    expect(rows()).toBe("after,first");
  });

  it("starts nothing on files a restore that was cut off left behind, until one has finished", {
    timeout: 20 * MINUTES,
  }, async () => {
    const { id } = await takeSnapshot(deps, { services });
    await back();
    await installSchedule([]);
    // The connection goes once the folder is empty and nothing is back yet.
    const emptied = () =>
      nodes.manager.run(
        `docker run --rm --network none --entrypoint sh -v ${VOLUME}:/data ${POSTGRES_REF} -c 'rm -rf /data/pg'`,
      );
    const cut = restoreSnapshot(deps, id, { services: cutAt(restoring, emptied) });
    await expect(cut).rejects.toThrow(/connection to the server was lost/);
    await longAgo();
    expect((await scheduled()).exitCode).toBe(12);
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/half-restored data/);
    expect([replicas("app"), replicas("pg")]).toEqual(["0", "0"]);
    expect(mounting()).toEqual([]);

    await restoreSnapshot(deps, id, { services });
    expect(await left()).toEqual([]);
    await back();
    expect(rows()).toBe("after,first");
  });

  /**
   * The manager with the installed `docker`, as a run sees it whose connection is lost at its first
   * load, once that is noted in `file`: the load goes on there, and every later command arrives.
   */
  const outlived = (file: string) => {
    let lost = false;
    const remote: RemoteExec = {
      host: OWN_IPV4,
      run: async (command, options) => {
        const watched = `export PATH=/tmp/watch:$PATH\n${command}`;
        if (lost || !command.includes("docker exec -i")) return nodes.manager.run(watched, options);
        lost = true;
        const started = await nodes.manager.run(
          `cat > /tmp/watch/load.sh && { nohup sh /tmp/watch/load.sh </dev/null >/dev/null 2>&1 & } && until [ -s /tmp/watch/${file} ]; do sleep 1; done`,
          { input: watched },
        );
        expect(started.exitCode, started.stderr).toBe(0);
        throw new Error("read ECONNRESET");
      },
    };
    return { remote: () => remote, github: null };
  };

  it("loads nothing beside a load that outlived its connection, and puts the copy back once it has ended", {
    timeout: 25 * MINUTES,
  }, async () => {
    const notes = () => nodes.query(STACK, "select string_agg(name, ',' order by name) from note");
    const { id } = await takeSnapshot(deps, { services });
    await back();
    const before = notes();
    nodes.query(STACK, "insert into note values ('unsaved')");
    // Each load is noted, and the first one takes its time.
    await installSchedule([
      'case "$*" in "exec -i "*)',
      "  echo load >> /tmp/watch/loads",
      '  [ "$(wc -l < /tmp/watch/loads)" -gt 1 ] || sleep 150 ;;',
      "esac",
    ]);
    const loads = async () => (await nodes.manager.run("cat /tmp/watch/loads")).stdout;
    const cut = outlived("loads");
    const failed = await restoreSnapshot(deps, id, { services: cut, only: "db" }).then(
      () => undefined,
      (error: unknown) => error as Error & { hint?: string },
    );
    expect(failed?.message).toMatch(/connection to the server was lost.*may still run/);
    const saved = /opscrew restore (\d{8}T\d{6}Z)/.exec(failed?.hint ?? "")?.[1] ?? "";
    expect(failed?.message).toContain(saved);
    expect(await snapshots("manual")).toContain(saved);
    expect(await loads()).toBe("load\n");
    expect([replicas("app"), replicas("pg"), replicas("writer")]).toEqual(["0", "0", "0"]);
    // Nor may another run, however long nobody has heard of the first one.
    await longAgo();
    await expect(restoreSnapshot(deps, saved, { services: cut, only: "db" })).rejects.toThrow(
      /still runs|currently holding/,
    );
    expect(await loads()).toBe("load\n");

    const over = await nodes.manager.run("flock -w 300 /srv/apps/shop/.swarm-command.lock true", {
      timeoutMs: 6 * MINUTES,
    });
    expect(over.exitCode, over.stderr).toBe(0);
    // That load ended by itself, whole.
    expect(notes()).toBe(before);
    await longAgo();
    await restoreSnapshot(deps, saved, { services: cut, only: "db" });
    expect(await loads()).toBe("load\nload\n");
    expect(await left()).toEqual([]);
    await back();
    expect(notes()).toBe(`${before},unsaved`);
  });

  it("ends a load that hangs with the command it names, and one whose client was killed by itself", {
    timeout: 25 * MINUTES,
  }, async () => {
    const notes = () => nodes.query(STACK, "select string_agg(name, ',' order by name) from note");
    const { id } = await takeSnapshot(deps, { services });
    await back();
    const before = notes();
    // The first load hangs, and so does the second, whose client is killed; each notes its container.
    await installSchedule([
      'case "$*" in "exec -i "*)',
      '  echo "$3" >> /tmp/watch/hung',
      '  case "$(($(wc -l < /tmp/watch/hung)))" in',
      '    1) exec /usr/local/bin/docker exec -i "$3" sleep 3600 ;;',
      '    2) exec timeout -s KILL 5 /usr/local/bin/docker exec -i "$3" sleep 3600 ;;',
      "  esac ;;",
      "esac",
    ]);
    const hung = async () =>
      (await nodes.manager.run("cat /tmp/watch/hung")).stdout.split("\n").filter(Boolean);
    const failure = (error: unknown) => error as Error & { hint?: string };
    const ended = () => nodes.manager.run("flock -w 120 /srv/apps/shop/.swarm-command.lock true");
    const database = () => until("the database", () => nodes.query(STACK, "select 1"));

    const cut = { services: outlived("hung"), only: "db" };
    const first = await restoreSnapshot(deps, id, cut).catch(failure);
    const hint = "hint" in first ? (first.hint ?? "") : "";
    const command = /`(docker service update --force opscrew-shop_db)`/.exec(hint)?.[1] ?? "";
    expect(command, hint).not.toBe("");
    const saved = /opscrew restore (\d{8}T\d{6}Z)/.exec(hint)?.[1] ?? "";
    const forced = await nodes.manager.run(command, { timeoutMs: 5 * MINUTES });
    expect(forced.exitCode, forced.stderr).toBe(0);
    expect((await ended()).exitCode).toBe(0);
    await database();

    await longAgo();
    const second = await restoreSnapshot(deps, saved, cut).catch(failure);
    expect("message" in second ? second.message : "").toMatch(
      /ended it by stopping the database's container/,
    );
    expect([replicas("app"), replicas("pg"), replicas("writer")]).toEqual(["0", "0", "0"]);
    const [, container = ""] = await hung();
    const running = await nodes.manager.run(`docker ps --no-trunc -q | grep -c '^${container}'`);
    expect(running.stdout.trim()).toBe("0");
    expect((await ended()).exitCode).toBe(0);
    await database();

    await restoreSnapshot(deps, saved, cut);
    expect(await hung()).toHaveLength(3);
    expect(await left()).toEqual([]);
    await back();
    expect(notes()).toBe(before);
  });

  it("copies nothing beside a container outside the plan, nor while a release command runs", {
    timeout: 15 * MINUTES,
  }, async () => {
    const before = await snapshots("manual");
    nodes.onManager(
      ...["run", "--detach", "--name", "leftover", "--network", "none", "--entrypoint", "sleep"],
      ...["--volume", `${VOLUME}:/data`, POSTGRES_REF, "3600"],
    );
    try {
      await expect(takeSnapshot(deps, { services })).rejects.toThrow(
        /^leftover still uses the volume/,
      );
      const run = await scheduled();
      expect(run.exitCode, run.stderr).toBe(14);
    } finally {
      nodes.onManager("rm", "--force", "leftover");
    }
    expect(await left()).toEqual([]);
    await back();

    nodes.onManager(
      ...["service", "create", "--detach", "--name", `${STACK}_release`, "--entrypoint", "sleep"],
      ...[
        "--restart-condition",
        "none",
        "--constraint",
        "node.role==manager",
        POSTGRES_REF,
        "3600",
      ],
    );
    try {
      await until("the release command", () =>
        nodes
          .onManager("service", "ps", "--format", "{{.CurrentState}}", `${STACK}_release`)
          .startsWith("Running")
          ? true
          : undefined,
      );
      await expect(takeSnapshot(deps, { services })).rejects.toThrow(/release command/);
      expect((await scheduled()).exitCode).toBe(7);
      expect([replicas("app"), replicas("pg")]).toEqual(["1", "1"]);
    } finally {
      nodes.onManager("service", "rm", `${STACK}_release`);
    }
    expect(await snapshots("manual")).toEqual(before);
    expect(await left()).toEqual([]);
  });
});
