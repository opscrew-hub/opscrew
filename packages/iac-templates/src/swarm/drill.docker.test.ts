/**
 * Both Swarms' scheduled restore drills on the catalog's pinned images.
 * - The Portainer Swarm's `drill-db` container, run with the rendered entrypoint and capabilities,
 *   for PostgreSQL with one login and with two (047), MySQL, MariaDB and MongoDB: twice on the same
 *   scratch volume, then after a drill that was killed halfway. MySQL's and MariaDB's dumps hold a
 *   row larger than the tools and servers take by default.
 * - Your own Swarm's drill container, run with the rendered environment, load and read, for the two
 *   logins.
 * - Your own Swarm's rendered drill script, with `docker info` answered for it: once, then killed
 *   during a restore, then over what that left. No volume of a drill's container stays.
 * The two logins' CHECK calls a function of the owner's that refuses to run for a superuser.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1. The run removes every container
 * and volume it made, and the images it pulled.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { docker, hasImage } from "../__fixtures__/docker";
import { withLogins, withServices } from "../catalog/__fixtures__/plans";
import { loginsSetup } from "../catalog/postgres-logins";
import { DRILL_RECORD_PREFIX, drillRecord, drillRecordsIn } from "../drill/record";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import type { SnapshotPart } from "../workflow/snapshots";
import {
  OWN_SWARM_DRILL_LABEL,
  renderOwnSwarmSnapshotUnits,
  renderPortainerSwarmScheduleStack,
  swarmDrillContainerInitEnv,
  swarmDrillReadinessCommand,
  swarmDrillStackName,
  swarmOnlineExecCountCommand,
  swarmOnlineExecDumpCommand,
  swarmOnlineExecRestoreCommand,
} from "./snapshots";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the Swarm drills on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const IMAGE = IMAGES.postgres.ref;
const PART: SnapshotPart = {
  name: "db",
  kind: "postgres",
  file: "db.dump",
  online: true,
  logins: true,
};
const PASSWORD = fakeSecret("generic-password", "swarm-drill");

const containers: string[] = [];
const volumes: string[] = [];
const pulled: string[] = [];
const HOOK_MS = 300_000;

afterAll(() => {
  for (const name of containers) spawnSync("docker", ["rm", "-fv", name], { stdio: "ignore" });
  for (const name of volumes) spawnSync("docker", ["volume", "rm", name], { stdio: "ignore" });
  for (const image of pulled) spawnSync("docker", ["rmi", image], { stdio: "ignore" });
}, HOOK_MS);

/** `docker args` without Git Bash's path conversion, `input` on stdin, not throwing. */
function attempt(args: string[], input: string | Buffer = "") {
  const env = { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
  const result = spawnSync("docker", args, { env, input, maxBuffer: 256 * 1024 * 1024 });
  return {
    status: result.status,
    stdout: result.stdout,
    output: `${result.stdout}${result.stderr}`,
  };
}

function ok(args: string[], input: string | Buffer = "") {
  const result = attempt(args, input);
  expect(result.status, result.output).toBe(0);
  return result.stdout;
}

async function until(what: string, ready: () => boolean, everyMs = 1000): Promise<void> {
  for (const end = Date.now() + 180_000; Date.now() < end; ) {
    if (ready()) return;
    await new Promise((done) => setTimeout(done, everyMs));
  }
  throw new Error(`Timed out: ${what}`);
}

/** A database container as the drill's (or the app's) starts one, with `env`. */
async function database(name: string, env: string[]): Promise<void> {
  containers.push(name);
  ok(["run", "-d", "--name", name, ...env, IMAGE]);
  const wait = swarmDrillReadinessCommand(PART) ?? "false";
  await until(name, () => attempt(["exec", name, "sh", "-c", wait]).status === 0);
}

/** The drill's `-e` options, with `password` for the shell variable the script sets. */
function envOptions(password: string): string[] {
  const text = (swarmDrillContainerInitEnv(PART) ?? "").replaceAll("$_drill_pw", () => password);
  return text.split(" ").map((word) => word.replaceAll('"', ""));
}

/** A dump of an app's database with the two logins, its rows guarded by the owner's function. */
async function dumpOfApp(): Promise<Buffer> {
  const name = `opscrew-swarm-drill-source-${RUN}`;
  await database(name, envOptions(PASSWORD));
  ok(["exec", name, "sh", "-c", `export PGPASSWORD="$POSTGRES_PASSWORD" && ${loginsSetup("db")}`]);
  const sql = [
    "CREATE FUNCTION public.not_superuser(n integer) RETURNS boolean LANGUAGE plpgsql AS $$",
    "BEGIN",
    "  IF EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.rolsuper AND r.rolname IN (current_user, session_user)) THEN",
    "    RAISE EXCEPTION 'ran as a superuser';",
    "  END IF;",
    "  RETURN n > 0;",
    "END $$;",
    "CREATE TABLE public.orders (n integer CHECK (public.not_superuser(n)));",
    "INSERT INTO public.orders VALUES (1), (2);",
  ].join("\n");
  ok(
    [
      "exec",
      "-i",
      name,
      "psql",
      "-X",
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      "-h",
      "127.0.0.1",
      "-U",
      "app_owner",
      "-d",
      "app",
    ],
    sql,
  );
  return ok(["exec", name, "sh", "-c", swarmOnlineExecDumpCommand(PART) ?? "false"]);
}

function pull(image: string): void {
  if (hasImage(image)) return;
  docker(["pull", image]);
  pulled.push(image);
}

/** A Portainer Swarm plan with one database `db` of `kind` and weekly drills. */
function drillPlan(kind: "postgres" | "mysql" | "mariadb" | "mongodb") {
  const base = portainerTestPlan({ web: { mode: "caddy" } });
  return DeployPlanSchema.parse({
    ...base,
    target: { ...base.target, swarm: true },
    services: withServices([{ name: "db", kind }]).services,
    snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
  });
}

/** The `drill-db` service of `plan`'s schedule stack. */
function drillService(plan: DeployPlan) {
  const { compose } = renderPortainerSwarmScheduleStack(plan, {
    dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
  });
  const service = (
    parse(compose) as {
      services: Record<string, { image: string; entrypoint: string[]; cap_add: string[] }>;
    }
  ).services["drill-db"];
  if (service === undefined) throw new Error("The stack renders no drill.");
  return service;
}

/** A dump of a MySQL, MariaDB or MongoDB with data, taken as the scheduled snapshot takes it. */
async function dumpOf(kind: "mysql" | "mariadb" | "mongodb", image: string): Promise<Buffer> {
  const part: SnapshotPart = { name: "db", kind, file: "db.dump", online: true };
  const name = `opscrew-swarm-drill-source-${kind}-${RUN}`;
  containers.push(name);
  const env = (swarmDrillContainerInitEnv(part) ?? "")
    .replaceAll("$_drill_pw", () => PASSWORD)
    .split(" ")
    .map((word) => word.replaceAll('"', ""));
  ok(["run", "-d", "--name", name, ...env, image]);
  const wait = swarmDrillReadinessCommand(part) ?? "false";
  // MongoDB's image answers during its first setup too, which it says when it is over.
  await until(
    name,
    () =>
      (kind !== "mongodb" || attempt(["logs", name]).output.includes("init process complete")) &&
      attempt(["exec", name, "sh", "-c", wait]).status === 0,
  );
  if (kind === "mongodb") {
    const insert = 'db.getSiblingDB("app").orders.insertOne({ n: 1 })';
    const login = ["-u", "app", "-p", PASSWORD, "--authenticationDatabase", "admin"];
    ok(["exec", name, "mongosh", "--quiet", ...login, "--eval", insert]);
  } else {
    const client = kind === "mysql" ? "mysql" : "mariadb";
    const run = `export MYSQL_PWD="$${kind === "mysql" ? "MYSQL" : "MARIADB"}_ROOT_PASSWORD" && ${client} -h 127.0.0.1 -u root --max-allowed-packet=1G app`;
    // A new session takes the server's new limit: the row is larger than either default.
    ok([
      "exec",
      name,
      "sh",
      "-c",
      `${run} -e "SET GLOBAL max_allowed_packet = 1073741824" && ${run} -e "CREATE TABLE orders (v LONGTEXT); INSERT INTO orders VALUES (REPEAT('x', 73400320))"`,
    ]);
  }
  return ok(["exec", name, "sh", "-c", swarmOnlineExecDumpCommand(part) ?? "false"]);
}

/**
 * The rendered drill on one scratch volume: two drills, then one killed while its server's folder
 * holds `file`, and one over what that left.
 */
async function drills(
  label: string,
  service: ReturnType<typeof drillService>,
  dump: Buffer,
  file: string,
): Promise<void> {
  const snapshotsVolume = `opscrew-swarm-drill-snapshots-${label}-${RUN}`;
  const scratchVolume = `opscrew-swarm-drill-scratch-${label}-${RUN}`;
  for (const volume of [snapshotsVolume, scratchVolume]) {
    volumes.push(volume);
    ok(["volume", "create", volume]);
  }
  const put =
    "mkdir -p /snapshots/20260101T000000Z && cd /snapshots/20260101T000000Z && cat > db.dump && echo '{}' > about.json";
  const mount = ["-v", `${snapshotsVolume}:/snapshots`];
  ok(["run", "--rm", "-i", ...mount, "--entrypoint", "sh", service.image, "-c", put], dump);

  const name = `opscrew-swarm-drill-${label}-${RUN}`;
  containers.push(name);
  const [shell = "", ...args] = service.entrypoint.map((word) => word.replaceAll("$$", () => "$"));
  const caps = service.cap_add.flatMap((cap) => ["--cap-add", cap]);
  const logs = () => attempt(["logs", name]).output;
  const records = () =>
    logs()
      .split("\n")
      .filter((line) => line.startsWith(DRILL_RECORD_PREFIX));
  /** The record number `count`, healthy, its scratch left empty. */
  const passed = async (count: number, cleaned = false) => {
    await until(`record ${count}`, () => records().length >= count);
    const line = records()[count - 1] ?? "";
    expect(drillRecord(line.slice(DRILL_RECORD_PREFIX.length)), logs()).toMatchObject({
      kind: "scheduled",
      result: "healthy",
      removal: "removed",
      cleaned,
      parts: [{ name: "db" }],
      tables: [{ service: "db" }],
    });
    expect(ok(["exec", name, "ls", "-A", "/scratch"]).toString()).toBe("");
  };
  ok([
    "run",
    "-d",
    "--name",
    name,
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    ...caps,
    "-v",
    `${snapshotsVolume}:/snapshots:ro`,
    "-v",
    `${scratchVolume}:/scratch`,
    "--entrypoint",
    shell,
    service.image,
    ...args,
  ]);
  await passed(1);
  // A restart drills again at once.
  ok(["restart", "-t", "1", name]);
  await passed(2);
  ok(["restart", "-t", "1", name]);
  // Only a privileged exec reads the database user's folder.
  await until(
    "the server's folder",
    () => attempt(["exec", "--privileged", name, "test", "-e", file]).status === 0,
    100,
  );
  ok(["kill", name]);
  expect(records(), "the drill ended before the kill").toHaveLength(2);
  ok(["start", name]);
  // It says it first removed what the killed one left.
  await passed(3, true);
  expect(logs()).not.toContain("ran as a superuser");
  ok(["rm", "-fv", name]);
}

function posixSh(): string {
  if (process.platform !== "win32") return "sh";
  const git = "C:\\Program Files\\Git\\usr\\bin\\sh.exe";
  return existsSync(git) ? git : "sh";
}

function toPosixPath(path: string): string {
  if (process.platform !== "win32") return path;
  return path
    .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    .replaceAll("\\", "/");
}

/**
 * Your own Swarm's rendered drill script in a folder of its own, on this Docker engine: its `docker`
 * answers the manager guard, notes the volumes of each container it removes, and with `kill` ends
 * the script during the restore, as a kill would.
 */
function ownDrill(dir: string, dump: Buffer) {
  const app = `drill-own-${RUN}`;
  const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" }, proxied: false });
  const plan = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: app },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
  });
  const part = plan.services.find((service) => service.kind === "postgres")?.name ?? "db";
  const units = renderOwnSwarmSnapshotUnits(plan, { clusterId: "cluster", dataNodeId: "node" });
  const appDir = join(dir, "app");
  const snapshot = join(appDir, ".snapshots", "20260101T000000Z");
  const bin = join(dir, "bin");
  mkdirSync(snapshot, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(snapshot, "about.json"), '{"kind":"scheduled"}\n');
  writeFileSync(join(snapshot, `${part}.dump`), dump);
  const real = execFileSync(posixSh(), ["-c", "command -v docker"]).toString().trim();
  const seen = join(dir, "volumes");
  const mounts = '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}';
  const stubs = {
    docker: [
      "#!/bin/sh",
      `real='${real}'`,
      'case "$1" in',
      "  info) echo 'active true cluster node'; exit 0 ;;",
      "  stack) exit 0 ;;",
      `  rm) "$real" container inspect -f '${mounts}' "$3" >>'${toPosixPath(seen)}' 2>/dev/null ;;`,
      '  exec) if [ "$2" = "-i" ] && [ -n "${KILL_DRILL:-}" ]; then kill -9 "$PPID"; exit 1; fi ;;',
      "esac",
      'exec "$real" "$@"',
      "",
    ],
    // Git's sh on Windows has no util-linux.
    flock: ["#!/bin/sh", "exit 0", ""],
  };
  for (const [name, lines] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), lines.join("\n"));
    chmodSync(join(bin, name), 0o755);
  }
  const script = join(dir, "swarm-drill.sh");
  writeFileSync(
    script,
    (units.drill?.script ?? "").replaceAll(`/srv/apps/${app}`, () => toPosixPath(appDir)),
  );
  const stack = swarmDrillStackName(app);
  const container = `${stack}-${part}`;
  containers.push(container);
  return {
    container,
    part,
    run: (kill = false) =>
      spawnSync(
        posixSh(),
        ["-c", `PATH="${toPosixPath(bin)}:$PATH" exec sh "${toPosixPath(script)}"`],
        {
          env: {
            ...process.env,
            MSYS_NO_PATHCONV: "1",
            MSYS2_ARG_CONV_EXCL: "*",
            ...(kill ? { KILL_DRILL: "1" } : {}),
          },
          encoding: "utf8",
          timeout: HOOK_MS,
        },
      ),
    labelled: () =>
      ok([
        "ps",
        "-a",
        "--filter",
        `label=${OWN_SWARM_DRILL_LABEL}=${stack}`,
        "--format",
        "{{.Names}}",
      ])
        .toString()
        .trim(),
    /** The volumes of the drill containers it removed. */
    removed: () => readFileSync(seen, "utf8").split("\n").filter(Boolean),
  };
}

const volumeNames = () => ok(["volume", "ls", "-q"]).toString().split("\n");

describe.skipIf(reason !== undefined)("Swarm restore drills", () => {
  let dump: Buffer;

  it(
    "takes a dump whose CHECK refuses a superuser",
    async () => {
      pull(IMAGE);
      dump = await dumpOfApp();
      expect(dump.length).toBeGreaterThan(0);
    },
    HOOK_MS,
  );

  it(
    "passes on your own Swarm with two logins",
    async () => {
      const name = `opscrew-swarm-drill-own-${RUN}`;
      await database(name, envOptions(fakeSecret("generic-password", "swarm-drill-copy")));
      ok(["exec", "-i", name, "sh", "-c", swarmOnlineExecRestoreCommand(PART) ?? "false"], dump);
      const count = ok(["exec", name, "sh", "-c", swarmOnlineExecCountCommand(PART) ?? "false"]);
      expect(count.toString().trim()).toBe("1");
    },
    HOOK_MS,
  );

  it(
    "leaves no volume on your own Swarm, after a drill that was killed too",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-own-drill-"));
      try {
        const source = `opscrew-swarm-drill-own-source-${RUN}`;
        await database(source, envOptions(PASSWORD));
        const sql = "CREATE TABLE orders (n integer); INSERT INTO orders VALUES (1)";
        ok(["exec", source, "psql", "-X", "-q", "-h", "127.0.0.1", "-U", "app", "-c", sql]);
        const part: SnapshotPart = { name: "db", kind: "postgres", file: "db.dump", online: true };
        const drill = ownDrill(
          dir,
          ok(["exec", source, "sh", "-c", swarmOnlineExecDumpCommand(part) ?? "false"]),
        );
        const healthy = (cleaned: boolean) => {
          const run = drill.run();
          expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
          expect(drillRecordsIn(run.stdout)).toMatchObject([
            { result: "healthy", removal: "removed", cleaned },
          ]);
          expect(drill.labelled()).toBe("");
          const left = volumeNames();
          expect(drill.removed().length).toBeGreaterThan(0);
          for (const volume of drill.removed()) expect(left).not.toContain(volume);
        };
        healthy(false);

        const killed = drill.run(true);
        expect(killed.status).not.toBe(0);
        expect(drill.labelled()).toBe(drill.container);
        const mounts = '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}';
        const held = ok(["inspect", "-f", mounts, drill.container])
          .toString()
          .split("\n")
          .filter(Boolean);
        expect(held.length).toBeGreaterThan(0);

        healthy(true);
        const left = volumeNames();
        for (const volume of held) expect(left).not.toContain(volume);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    HOOK_MS * 2,
  );

  it(
    "passes on a Portainer Swarm with two logins",
    async () => {
      const service = drillService(withLogins(drillPlan("postgres")));
      await drills("logins", service, dump, "/scratch/pgdata/PG_VERSION");
    },
    HOOK_MS * 2,
  );

  it(
    "passes on a Portainer Swarm with one login",
    async () => {
      // The same rows without the two logins' owners and grants.
      const name = `opscrew-swarm-drill-one-${RUN}`;
      await database(name, envOptions(PASSWORD));
      const sql = "CREATE TABLE orders (n integer); INSERT INTO orders VALUES (1)";
      ok(["exec", name, "psql", "-X", "-q", "-h", "127.0.0.1", "-U", "app", "-c", sql]);
      const part: SnapshotPart = { name: "db", kind: "postgres", file: "db.dump", online: true };
      const one = ok(["exec", name, "sh", "-c", swarmOnlineExecDumpCommand(part) ?? "false"]);
      const service = drillService(drillPlan("postgres"));
      await drills("postgres", service, one, "/scratch/pgdata/PG_VERSION");
    },
    HOOK_MS * 2,
  );

  it.each([
    ["mysql", "/scratch/db/ibdata1"],
    ["mariadb", "/scratch/db/ibdata1"],
    ["mongodb", "/scratch/mongo/WiredTiger"],
  ] as const)(
    "passes on a Portainer Swarm with %s",
    async (kind, file) => {
      const service = drillService(drillPlan(kind));
      pull(service.image);
      await drills(kind, service, await dumpOf(kind, service.image), file);
    },
    HOOK_MS * 3,
  );
});
