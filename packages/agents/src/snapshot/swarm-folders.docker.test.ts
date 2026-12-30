/**
 * A companion's database in the app's snapshots on a real, throwaway Swarm of two nodes
 * (`swarmNodes`): nothing that mounts its folder runs while the files are copied or put back, by
 * `opscrew snapshot`, by the scheduled snapshot and by `opscrew restore`; the copy is of a database
 * that had stopped cleanly; and the restored one opens with the rows of the snapshot.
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
        probe: "node",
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
  const watching: RemoteExec = {
    host: OWN_IPV4,
    run: (command, options) => {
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
    expect([replicas("app"), replicas("pg")]).toEqual(["1", "1"]);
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
    expect(mounting()).toEqual([`${STACK}_app`, `${STACK}_pg`]);
    taken = (await takeSnapshot(deps, { services })).id;
    expect(seen).toEqual(
      expect.arrayContaining([
        { volume: "pgdata", mounting: [] },
        { volume: "uploads", mounting: [`${STACK}_app`, `${STACK}_pg`] },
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
    await restoreSnapshot(deps, taken, { services });
    expect(seen.filter(({ volume }) => volume === "pgdata")).toEqual([
      { volume: "pgdata", mounting: [] },
    ]);
    await back();
    expect(rows()).toBe("first");
    sql("insert into kept values ('after')");
    expect(rows()).toBe("after,first");
    // It never had to recover from files that were copied or replaced while it wrote.
    expect(nodes.onManager("service", "logs", "--raw", `${STACK}_pg`)).not.toMatch(
      /not properly shut down|was interrupted/,
    );
  });

  it("stops it for the scheduled snapshot too", { timeout: 15 * MINUTES }, async () => {
    const facts = await inspectSwarmHost(nodes.manager);
    const units = renderOwnSwarmSnapshotUnits(
      DeployPlanSchema.parse({ ...plan, snapshots: { schedule: { every: "daily", keep: 4 } } }),
      { clusterId: facts.clusterId ?? "", dataNodeId: facts.nodeId ?? "" },
    );
    // The timer's script with a `docker` before the real one that notes what mounts the folder.
    const wrapper = [
      "#!/bin/sh",
      `case "$*" in "run "*${VOLUME}:/data*)`,
      `  { echo copy; /usr/local/bin/docker ps --filter volume=${VOLUME} --format '{{.Label "com.docker.swarm.service.name"}}'; } >> /tmp/watch/seen ;;`,
      "esac",
      'exec /usr/local/bin/docker "$@"',
      "",
    ].join("\n");
    const files = { "/tmp/watch/docker": wrapper, "/tmp/watch/snapshot.sh": units.script };
    for (const [path, input] of Object.entries(files)) {
      const put = `mkdir -p /tmp/watch && cat > ${path} && chmod 755 ${path}`;
      expect((await nodes.manager.run(put, { input })).exitCode).toBe(0);
    }
    const run = await nodes.manager.run("PATH=/tmp/watch:$PATH sh /tmp/watch/snapshot.sh", {
      timeoutMs: 10 * MINUTES,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    expect((await nodes.manager.run("cat /tmp/watch/seen")).stdout).toBe("copy\n");
    const list = await nodes.manager.run("ls /srv/apps/shop/.snapshots | grep -E '^[0-9]{8}T'");
    const scheduled = list.stdout.split("\n").filter((id) => id !== "" && id !== taken);
    expect(scheduled).toHaveLength(1);
    expect(copiedState(scheduled[0] ?? "")).toMatch(/: +shut down$/);
    await back();
    expect(rows()).toBe("after,first");
  });
});
