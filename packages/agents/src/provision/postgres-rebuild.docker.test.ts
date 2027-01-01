/**
 * The rebuild's read-only look (045, T4508) on real Docker: OpsCrew's pinned Alpine PostgreSQL 17,
 * started as a server's Compose project runs it (its Compose labels, its data folder bind-mounted,
 * the passwords passed by name only), switched to separate logins with 047's setup. The look runs
 * through a local `sh` as the server's shell would run it, and:
 * - finds the container, its pinned digest, the bind mount, the cluster's version and locale, the
 *   three logins and no other role, database, tablespace or replication, the database's owners;
 * - changes nothing: the container keeps running unrestarted, the rows are the same, and neither
 *   the candidate's folder nor the dump appears;
 * - sees what puts a database off the path (another database).
 *
 * Linux only (the bind mount and `df` are the host's), and only with OPSCREW_DOCKER_TESTS=1. The
 * run removes its container and folder.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import {
  appDir,
  IMAGES,
  loginsSetup,
  OWNER_PASSWORD_ENV,
  RUNTIME_PASSWORD_ENV,
} from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { factRefusals, pinDigest, rebuildPaths, rebuildPlan } from "./postgres-rebuild";
import { sourceFence } from "./postgres-rebuild-fence";
import { finalCopyScript } from "./postgres-rebuild-final";
import { lookForRebuild, PG17_DATA_DIR, type RebuildProbeTarget } from "./postgres-rebuild-host";
import { preparedArchive, prepareRebuild } from "./postgres-rebuild-remote";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  if (spawnSync("docker", ["version"], { stdio: "ignore" }).status !== 0) {
    return "Docker is not available";
  }
  return undefined;
}

const reason = skipReason();
if (reason) console.warn(`[agents] skipping the rebuild's look on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
/** The Compose project, as the app's name. */
const APP = `rb${RUN}`;
const NAME = `opscrew-rebuild-${RUN}`;
const preparedContainers: string[] = [];
const VOLUME = `${NAME}-fixture`;
const DRIVER =
  "docker:29-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25";
const HOOK_MS = 300_000;

/** A shell on this machine, as the server's would run the look. */
const local: RemoteExec = {
  host: "localhost",
  async run(command, options): Promise<CommandResult> {
    const result = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--mount",
        "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly",
        "--mount",
        `type=volume,source=${VOLUME},target=${root},readonly`,
        "--entrypoint",
        "sh",
        DRIVER,
        "-c",
        command,
      ],
      {
        encoding: "utf8",
        timeout: options?.timeoutMs ?? 120_000,
      },
    );
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error !== undefined ? { timedOut: true } : {}),
    };
  },
};

function docker(args: string[], env: Record<string, string> = {}, input = ""): string {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    input,
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function sql(text: string): string {
  return docker(
    [
      "exec",
      "-i",
      NAME,
      "psql",
      "-X",
      "-q",
      "-At",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "app",
      "-d",
      "app",
    ],
    {},
    text,
  );
}

let root: string;
let target: RebuildProbeTarget;

const ROWS = "SELECT md5(string_agg(id || ':' || body, ',' ORDER BY id)) FROM notes;";

describe.skipIf(reason !== undefined)("the rebuild's look on Docker (T4508)", () => {
  beforeAll(async () => {
    docker(["volume", "create", VOLUME]);
    root = docker(["volume", "inspect", "-f", "{{.Mountpoint}}", VOLUME]);
    target = {
      app: APP,
      service: "db",
      dataDir: posix.join(root, "db"),
      candidate: posix.join(root, "db.pgvector-17"),
      dump: posix.join(root, ".opscrew-rebuild-db.dump"),
    };
    docker([
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${VOLUME}:/fixture`,
      IMAGES.busybox.ref,
      "mkdir",
      "/fixture/db",
    ]);
    const env = {
      POSTGRES_USER: "app",
      POSTGRES_DB: "app",
      POSTGRES_PASSWORD: fakeSecret("generic-password", `${NAME}-superuser`),
      [OWNER_PASSWORD_ENV]: fakeSecret("generic-password", `${NAME}-owner`),
      [RUNTIME_PASSWORD_ENV]: fakeSecret("generic-password", `${NAME}-runtime`),
    };
    const save = (name: string, contents: string) =>
      docker(
        [
          "run",
          "--rm",
          "-i",
          "--network",
          "none",
          "-v",
          `${VOLUME}:/fixture`,
          IMAGES.busybox.ref,
          "sh",
          "-c",
          'umask 077; cat > "/fixture/$1"',
          "sh",
          name,
        ],
        {},
        contents,
      );
    save(
      "db.env",
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
    );
    save("compose.yaml", `name: ${APP}\nservices:\n  db:\n    image: ${IMAGES.postgres.ref}\n`);
    docker(
      [
        "run",
        "-d",
        "--name",
        NAME,
        "--label",
        `com.docker.compose.project=${APP}`,
        "--label",
        "com.docker.compose.service=db",
        "--label",
        "com.docker.compose.oneoff=False",
        "--label",
        "com.docker.compose.config-hash=fixture",
        "-v",
        `${target.dataDir}:${PG17_DATA_DIR}`,
        ...Object.keys(env).flatMap((name) => ["-e", name]),
        IMAGES.postgres.ref,
      ],
      env,
    );
    const deadline = Date.now() + 180_000;
    const ready = ["exec", NAME, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"];
    while (spawnSync("docker", ready, { stdio: "ignore" }).status !== 0) {
      if (Date.now() > deadline) throw new Error(`${NAME} did not start.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    sql(
      "CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL); INSERT INTO notes (body) VALUES ('čaša'), ('東京');",
    );
    docker(["exec", NAME, "sh", "-c", loginsSetup("db")]);
  }, HOOK_MS);

  afterAll(() => {
    if (reason !== undefined) return;
    spawnSync("docker", ["rm", "-fv", NAME], { stdio: "ignore" });
    for (const id of preparedContainers)
      spawnSync("docker", ["rm", "-f", "-v", id], { stdio: "ignore" });
    docker(["volume", "rm", VOLUME]);
  }, HOOK_MS);

  it(
    "rehearses as deploy while the source parent remains root-owned 0755",
    async () => {
      const base = testPlan({ deployed: true });
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, name: APP },
        services: base.services.map((s) =>
          s.kind === "postgres"
            ? { ...s, version: "17", options: { extensions: ["vector"], logins: "separate" } }
            : s,
        ),
      });
      const service = plan.services.find((s) => s.kind === "postgres")!;
      const appFolder = root + "/app-files",
        privateRoot = root + "/managed-data";
      const admin = (script: string) =>
        docker([
          "run",
          "--rm",
          "--network",
          "none",
          "-v",
          `${VOLUME}:/fixture`,
          IMAGES.busybox.ref,
          "sh",
          "-ec",
          script,
        ]);
      admin(
        "test \"$(stat -c '%u:%a' /fixture)\" = 0:755; mkdir -m 750 /fixture/managed-data /fixture/app-files; cp /fixture/compose.yaml /fixture/db.env /fixture/app-files; chown -R 1000:1000 /fixture/managed-data /fixture/app-files",
      );
      const peerGroup = docker([
        "run",
        "--rm",
        "--network",
        "none",
        "-v",
        "/var/run/docker.sock:/var/run/docker.sock:ro",
        IMAGES.busybox.ref,
        "stat",
        "-c",
        "%g",
        "/var/run/docker.sock",
      ]);
      const slot = rebuildPaths(plan, service, "private");
      const mappedCandidate = privateRoot + "/" + posix.basename(slot.candidate);
      const unprivileged: RemoteExec = {
        host: "localhost",
        async run(command, options) {
          const script = (options?.input ?? command)
            .replaceAll(slot.candidate, mappedCandidate)
            .replaceAll(appDir(plan), appFolder)
            .replaceAll(`/srv/data/${APP}`, root)
            .replaceAll("'/srv/data'", `'${privateRoot}'`);
          const proc = spawnSync(
            "docker",
            [
              "run",
              "--rm",
              "-i",
              "--network",
              "none",
              "--read-only",
              "--user",
              "1000:1000",
              "--group-add",
              peerGroup,
              "--mount",
              "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly",
              "--mount",
              `type=volume,source=${VOLUME},target=${root}`,
              "--entrypoint",
              "sh",
              DRIVER,
              "-c",
              options?.input ? "sh -s" : script,
            ],
            {
              input: options?.input ? script : "",
              encoding: "utf8",
              timeout: options?.timeoutMs ?? 120_000,
            },
          );
          return {
            exitCode: proc.status ?? 1,
            stdout: proc.stdout ?? "",
            stderr: proc.stderr ?? "",
          };
        },
      };
      const check = await unprivileged.run(
        `test ! -w '${root}' && test -w '${privateRoot}' && test -w '${appFolder}'`,
      );
      expect(check.exitCode).toBe(0);
      const look = await lookForRebuild(
        unprivileged,
        { ...target, privateCandidate: mappedCandidate },
        (v) => v,
      );
      expect(look.facts?.layout).toBe("private");
      if (!look.facts) throw new Error("Missing source.");
      const input = {
        plan,
        change: { service, recorded: [], planned: ["vector"] },
        environment: "prod",
        facts: look.facts,
      };
      const hash = rebuildPlan(input).hash;
      preparedContainers.push(`opscrew-pgrebuild-${hash.slice(0, 20)}`);
      const before = sql(ROWS);
      const actual = await prepareRebuild(unprivileged, input, hash);
      expect(await preparedArchive(unprivileged, input, hash)).toBe(actual);
      expect(sql(ROWS)).toBe(before);
      expect(admin("stat -c '%u:%a' /fixture")).toBe("0:755");
    },
    HOOK_MS,
  );

  it(
    "reads the source's facts, puts it on the path, and changes nothing",
    async () => {
      const before = {
        started: docker(["inspect", "-f", "{{.State.StartedAt}}", NAME]),
        rows: sql(ROWS),
      };
      const look = await lookForRebuild(local, target, (text) => text);
      expect(look.containers).toBe(1);
      const facts = look.facts;
      if (facts === undefined) throw new Error("No facts.");
      expect(facts.container).toBe(docker(["inspect", "-f", "{{.Id}}", NAME]));
      expect(facts.digests.some((d) => d.endsWith(`@${pinDigest(IMAGES.postgres.ref)}`))).toBe(
        true,
      );
      expect(["amd64", "arm64"]).toContain(facts.arch);
      expect(facts.mounts).toContainEqual({
        type: "bind",
        source: target.dataDir,
        destination: PG17_DATA_DIR,
      });
      expect(facts.dataVersion).toBe("17");
      expect(Math.floor(facts.serverVersionNum / 10000)).toBe(17);
      expect([facts.encoding, facts.collate, facts.ctype, facts.localeProvider]).toEqual([
        "UTF8",
        "en_US.utf8",
        "en_US.utf8",
        "c",
      ]);
      expect(facts.roles).toEqual(["app", "app_owner", "app_runtime"]);
      expect(facts.otherRoles + facts.otherDatabases + facts.tablespaces).toBe(0);
      expect(facts.slots + facts.senders + facts.prepared).toBe(0);
      expect(facts.subscriptions + facts.publications + facts.eventTriggers).toBe(0);
      expect([facts.databaseOwner, facts.publicOwner]).toEqual(["app_owner", "app_owner"]);
      expect(facts.extensions).toEqual(["plpgsql"]);
      expect(facts.sizeBytes).toBeGreaterThan(0);
      expect(facts.freeBytes).toBeGreaterThan(0);
      expect([facts.candidate, facts.dump]).toEqual(["absent", "absent"]);
      const refusals = factRefusals(look, { service: "db", source: target.dataDir, recorded: [] });
      // Only free space can put a small test database off the path, on a nearly full disk.
      expect(refusals.filter((r) => !r.includes("free"))).toEqual([]);

      expect(docker(["inspect", "-f", "{{.State.StartedAt}}", NAME])).toBe(before.started);
      expect(docker(["inspect", "-f", "{{.State.Running}}", NAME])).toBe("true");
      expect(sql(ROWS)).toBe(before.rows);
      docker([
        "run",
        "--rm",
        "--network",
        "none",
        "-v",
        `${VOLUME}:/fixture:ro`,
        IMAGES.busybox.ref,
        "sh",
        "-c",
        "test ! -e /fixture/db.pgvector-17 && test ! -e /fixture/.opscrew-rebuild-db.dump",
      ]);
    },
    HOOK_MS,
  );

  it(
    "sees another database, which puts it off the path",
    async () => {
      docker([
        "exec",
        NAME,
        "psql",
        "-X",
        "-q",
        "-U",
        "app",
        "-d",
        "postgres",
        "-c",
        "CREATE DATABASE other",
      ]);
      try {
        const look = await lookForRebuild(local, target, (text) => text);
        expect(look.facts?.otherDatabases).toBe(1);
        const refusals = factRefusals(look, {
          service: "db",
          source: target.dataDir,
          recorded: [],
        });
        expect(refusals.join("\n")).toMatch(/1 other databases besides app/);
      } finally {
        docker([
          "exec",
          NAME,
          "psql",
          "-X",
          "-q",
          "-U",
          "app",
          "-d",
          "postgres",
          "-c",
          "DROP DATABASE other",
        ]);
      }
    },
    HOOK_MS,
  );
  it(
    "restores and stops an isolated candidate using an actual on-disk dump, and preserves the running source",
    async () => {
      const look = await lookForRebuild(local, target, (text) => text);
      if (!look.facts) throw new Error("Missing source facts.");
      const base = testPlan({ deployed: true });
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, name: APP },
        services: base.services.map((s) =>
          s.kind === "postgres"
            ? { ...s, version: "17", options: { logins: "separate", extensions: ["vector"] } }
            : s,
        ),
      });
      const service = plan.services.find((s) => s.name === "db");
      if (!service) throw new Error("Missing PostgreSQL.");
      const input = {
        plan,
        environment: "test",
        change: { service, recorded: [], planned: ["vector"] },
        facts: look.facts,
      };
      const hash = rebuildPlan(input).hash;
      preparedContainers.push(`opscrew-pgrebuild-${hash.slice(0, 20)}`);
      const paths = rebuildPaths(plan, service);
      // The fixture volume replaces the operator's paths, including the folder with the same Compose project and env file.
      const mapped: RemoteExec = {
        host: "localhost",
        async run(command, options) {
          const scoped = (options?.input ?? command)
            .replaceAll(appDir(plan), root)
            .replaceAll(paths.source.slice(0, paths.source.lastIndexOf("/")), root);
          const args = [
            "run",
            "--rm",
            "-i",
            "--network",
            "none",
            "--read-only",
            "--mount",
            "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly",
            "--mount",
            `type=volume,source=${VOLUME},target=${root}`,
            "--entrypoint",
            "sh",
            DRIVER,
            "-s",
          ];
          const result = spawnSync("docker", args, {
            encoding: "utf8",
            input: scoped,
            timeout: options?.timeoutMs ?? 120000,
          });
          if (result.status !== 0)
            throw new Error("Prepare fixture: " + (result.error?.message ?? result.stderr));
          return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
        },
      };
      const before = sql(ROWS);
      // The rehearsal leaves it out, since it would keep the app out, and says so.
      sql("ALTER DATABASE app CONNECTION LIMIT 0;");
      const leftOut: string[] = [];
      const checksum = await prepareRebuild(mapped, input, hash, (note) => leftOut.push(note));
      expect(leftOut).toEqual([expect.stringContaining("the connection limit of 0")]);
      // The final copy compares the rows as a login the limit would keep out.
      sql("ALTER DATABASE app CONNECTION LIMIT -1;");
      expect(checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(await preparedArchive(mapped, input, hash)).toBe(checksum);
      await expect(preparedArchive(mapped, input, "1".repeat(64))).rejects.toThrow();
      expect(sql(ROWS)).toBe(before);
      expect(docker(["inspect", "-f", "{{.State.Running}}", NAME])).toBe("true");
      const name = `opscrew-pgrebuild-${hash.slice(0, 20)}`;
      expect(
        docker(["inspect", "-f", "{{.HostConfig.NetworkMode}} {{.State.Running}}", name]),
      ).toBe("none false");
      await expect(prepareRebuild(mapped, input, hash)).rejects.toThrow();
      // Production accepted another row after the online rehearsal. Only a fresh final copy can contain it.
      sql("INSERT INTO notes (body) VALUES ('after-rehearsal');");
      const finalRows = sql(ROWS);
      expect(finalRows).not.toBe(before);
      const cutoverHash = randomBytes(32).toString("hex");
      const finalName = `opscrew-final-${cutoverHash.slice(0, 20)}`;
      preparedContainers.push(finalName, `opscrew-frozen-${cutoverHash.slice(0, 20)}`);
      docker(["stop", "-t", "30", NAME]);
      const copy = await mapped.run("sh -s", {
        input: finalCopyScript(input, hash, cutoverHash, IMAGES.pgvector.ref),
        timeoutMs: HOOK_MS,
      });
      expect(copy.stdout).toMatch(new RegExp(`verified ${cutoverHash} [0-9a-f]{64} [0-9a-f]{64}`));
      expect(
        docker(["inspect", "-f", "{{.State.Running}} {{.HostConfig.NetworkMode}}", finalName]),
      ).toBe("false none");
      docker(["start", finalName]);
      await waitForPg(finalName);
      expect(
        docker(["exec", finalName, "psql", "-XqAt", "-U", "app", "-d", "app", "-c", ROWS]),
      ).toBe(finalRows);
      docker(["stop", "-t", "30", finalName]);
      await mapped.run("sh -s", {
        input: sourceFence(APP, "db", input.facts.container, cutoverHash, "restore"),
      });
      docker(["start", NAME]);
      await waitForPg(NAME);
      expect(sql(ROWS)).toBe(finalRows);
      docker([
        "run",
        "--rm",
        "--network",
        "none",
        "-v",
        `${VOLUME}:/fixture`,
        IMAGES.busybox.ref,
        "sh",
        "-c",
        "printf x >> /fixture/.opscrew-rebuild-db.dump",
      ]);
      await expect(preparedArchive(mapped, input, hash)).rejects.toThrow();
      expect(sql(ROWS)).toBe(finalRows);
    },
    HOOK_MS,
  );
  it(
    "atomically fences the old bind mount from stale Compose releases and restores the original cluster",
    async () => {
      const id = docker(["inspect", "-f", "{{.Id}}", NAME]);
      const before = sql(ROWS);
      const hash = randomBytes(32).toString("hex");
      const exchange = (direction: "retire" | "restore") => {
        const script = sourceFence(APP, "db", id, hash, direction).replaceAll(
          `/srv/data/${APP}`,
          root,
        );
        return docker(
          [
            "run",
            "--rm",
            "-i",
            "--network",
            "none",
            "--read-only",
            "--mount",
            "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly",
            "--mount",
            `type=volume,source=${VOLUME},target=${root},readonly`,
            "--entrypoint",
            "sh",
            DRIVER,
            "-s",
          ],
          {},
          script,
        );
      };
      expect(() => exchange("retire")).toThrow();
      docker(["stop", "-t", "30", NAME]);
      expect(exchange("retire")).toBe(`retire ${hash}`);
      expect(exchange("retire")).toBe(`retire ${hash}`);
      docker([
        "run",
        "--rm",
        "--network",
        "none",
        "-v",
        `${VOLUME}:/fixture:ro`,
        IMAGES.busybox.ref,
        "sh",
        "-c",
        `test -f /fixture/db && test -s /fixture/db.original-${hash}/PG_VERSION`,
      ]);
      // Docker may accept the start and report the mount or entrypoint failure asynchronously.
      spawnSync("docker", ["start", NAME], { stdio: "ignore" });
      const stopBy = Date.now() + 10_000;
      while (
        docker(["inspect", "-f", "{{.State.Running}}", NAME]) === "true" &&
        Date.now() < stopBy
      ) {
        expect(
          spawnSync("docker", ["exec", NAME, "pg_isready", "-q", "-U", "app", "-d", "app"], {
            stdio: "ignore",
          }).status,
        ).not.toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(docker(["inspect", "-f", "{{.State.Running}}", NAME])).toBe("false");
      expect(exchange("restore")).toBe(`restore ${hash}`);
      expect(exchange("restore")).toBe(`restore ${hash}`);
      docker(["start", NAME]);
      const deadline = Date.now() + 60_000;
      while (
        spawnSync(
          "docker",
          ["exec", NAME, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"],
          { stdio: "ignore" },
        ).status !== 0
      ) {
        if (Date.now() >= deadline) throw new Error("The restored original did not restart.");
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(sql(ROWS)).toBe(before);
    },
    HOOK_MS,
  );
});

async function waitForPg(id: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (
    spawnSync(
      "docker",
      ["exec", id, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"],
      { stdio: "ignore" },
    ).status !== 0
  ) {
    if (Date.now() >= deadline) throw new Error("The fixture database did not restart.");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
