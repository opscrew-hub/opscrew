/**
 * Two companions never write to one folder at the same time (#621), on Docker, with the start and
 * rollback scripts as the deploy runs them.
 * 1. A database companion gets another name and keeps its folder. With `app.dependsOn`, the deploy
 *    stops before it starts the new one. Without it, the old one stops first, and starts again when
 *    the deploy fails, in the start script or in the check after it.
 * 2. Two companions swap their folders.
 * 3. One that ends right after each start doesn't hold the deploy up for ever.
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1, and removes its own
 * containers, volumes, network, images and folder.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderCompose } from "../runtime";
import { POSTGRES_COMPANION, withOwnDatabase } from "./__fixtures__/own-database";
import { fakeBin, runSh, skipReason } from "./__fixtures__/sh";
import { renderRotateCheck } from "./rotate";
import { snapshotScript } from "./snapshot-script";
import { SNAPSHOT_FUNCTIONS } from "./snapshots";
import { rollbackCommands, START_SWITCHED, switchCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping companions' folders on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `folders${RUN}`;
const IMAGE = `opscrew-folders-${RUN}`;
const POSTGRES = `${POSTGRES_COMPANION.repository}:${POSTGRES_COMPANION.tag}@${POSTGRES_COMPANION.digest}`;
const [REPOSITORY = "", REST = ""] = IMAGES.busybox.ref.split(":", 2);
const BUSYBOX = {
  repository: REPOSITORY,
  tag: REST.split("@")[0],
  digest: IMAGES.busybox.ref.split("@")[1],
};
const WAITS = 'trap "exit 0" TERM; while :; do sleep 1; done';

const database = (name: string) => ({
  name,
  image: POSTGRES_COMPANION,
  memoryMb: 256,
  user: "999:999",
  envFrom: ["POSTGRES_PASSWORD"],
  env: { PGDATA: "/data/pg" },
  volumes: [{ volume: "pgdata", target: "/data" }],
  healthCheck: {
    command: ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
    intervalSeconds: 5,
  },
});
const writer = (name: string, volume: string) => ({
  name,
  image: BUSYBOX,
  memoryMb: 32,
  command: ["sh", "-c", WAITS],
  volumes: [{ volume, target: "/data" }],
});

function planFor(companions: readonly object[], needs?: string): DeployPlan {
  const own = withOwnDatabase(noWebProcessPlan(), {
    deploy: { snapshots: false },
    volumes: ["pgdata", "first", "second"].map((name) => ({ name, dir: name })),
    companions,
  });
  return DeployPlanSchema.parse({
    ...own,
    app: {
      ...own.app,
      name: APP,
      build: {
        builder: "own-dockerfile",
        chosen: "user",
        reason: "Test builder",
        probe: "none",
        runtime: { language: "node", version: "22" },
        workdir: "/work",
      },
      ...(needs === undefined ? {} : { releaseCommand: "true", dependsOn: [needs] }),
    },
  });
}

/** The images and folder this test made or pulled, removed at the end. */
const made: string[] = [];
let root = "";
const dir = () => `${root}/apps/${APP}`;

const labelled = (...args: string[]) =>
  spawnSync("docker", [...args, "--filter", `label=com.docker.compose.project=${APP}`], {
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter(Boolean);

function removeAll(): void {
  const ids = labelled("ps", "-aq");
  if (ids.length > 0) spawnSync("docker", ["rm", "-f", "-v", ...ids], { stdio: "ignore" });
  for (const kind of ["volume", "network"]) {
    const names = labelled(kind, "ls", "-q");
    if (names.length > 0) spawnSync("docker", [kind, "rm", ...names], { stdio: "ignore" });
  }
}

afterAll(() => {
  removeAll();
  for (const ref of made) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
  if (root !== "") rmSync(root, { recursive: true, force: true });
}, 300_000);

/** One deploy as the workflow runs it: the start script, then the rollback's after a failure. */
function deploy(plan: DeployPlan, version: string, o: { outsideFails?: boolean } = {}) {
  const env = {
    WORK: root,
    APP,
    OPSCREW_APPS_DIR: `${root}/apps`,
    OPSCREW_EDGE_DIR: `${root}/edge`,
    MSYS_NO_PATHCONV: "1",
    MSYS2_ARG_CONV_EXCL: "*",
  };
  const at = (name: string) => join(dir(), name);
  for (const name of [".env.previous", START_SWITCHED]) rmSync(at(name), { force: true });
  if (existsSync(at(".env"))) copyFileSync(at(".env"), at(".env.previous"));
  writeFileSync(at("compose.yaml"), renderCompose(plan).content);
  const image = `${IMAGE}:${version}`;
  const start = runSh(switchCommands(plan, []), [image], env);
  if (start.status === 0 && o.outsideFails !== true) return { ...start, back: undefined };
  const back = runSh(rollbackCommands(plan), [image], env);
  return { ...start, back: back.stdout.split("\n").at(-1), output: start.output + back.output };
}

/** The companions that run and have the folder `volume`, by name. */
const running = (volume: string) =>
  labelled("ps", "--filter", `volume=${APP}_vol_${volume}`, "--format", "{{.Names}}")
    .map((name) => name.replace(`${APP}-`, "").replace(/-\d+$/, ""))
    .filter((name) => name !== "app")
    .sort();

/** Each time two companions that write to one folder ran at once, after a docker command. */
const together = () => readFileSync(`${root}/together`, "utf8");

describe.skipIf(reason !== undefined)(
  "companions that write to one folder, on Docker",
  { timeout: 1_800_000 },
  () => {
    beforeAll(() => {
      for (const ref of [POSTGRES, IMAGES.busybox.ref]) if (!hasImage(ref)) made.push(ref);
      root = mkdtempSync(join(tmpdir(), "opscrew-folders-")).replaceAll("\\", "/");
      mkdirSync(dir(), { recursive: true });
      mkdirSync(`${root}/edge/sites`, { recursive: true });
      const context = `${root}/image`;
      mkdirSync(context, { recursive: true });
      for (const [version, command] of [
        ["good", WAITS],
        ["bad", "exit 1"],
      ]) {
        writeFileSync(
          join(context, "Dockerfile"),
          `FROM ${IMAGES.busybox.ref}\nUSER nobody\nCMD ${JSON.stringify(["sh", "-c", command])}\n`,
        );
        docker(["build", "-q", "-t", `${IMAGE}:${version}`, context]);
        made.unshift(`${IMAGE}:${version}`);
      }
      docker(["tag", `${IMAGE}:good`, `${IMAGE}:next`]);
      made.unshift(`${IMAGE}:next`);
      writeFileSync(
        join(dir(), "app.env"),
        `POSTGRES_PASSWORD=${randomBytes(16).toString("hex")}\n`,
      );
      const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
      fakeBin(root, {
        // The app's image is only here, so nothing pulls it; Compose pulls the companions' itself.
        docker: [
          "#!/bin/sh",
          'if [ "$1" = compose ] && [ "$2" = pull ]; then exit 0; fi',
          'if [ "$1" = logout ]; then exit 0; fi',
          'if [ "$1" != compose ]; then exec REAL "$@"; fi',
          'case " $* " in',
          '  *" --wait-timeout "* | *" run "*) REAL "$@"; status=$? ;;',
          '  *" --wait "*) timeout 400 REAL "$@"; status=$?; [ "$status" != 124 ] || touch "$WORK/hung" ;;',
          '  *) REAL "$@"; status=$? ;;',
          "esac",
          "for v in pgdata first second; do",
          '  names="$(REAL ps --filter "volume=$APP""_vol_$v" --format "{{.Names}}" | grep -v -e "-app-" -e "-release-" | tr "\\n" " ")"',
          '  if [ "$(echo $names | wc -w)" -gt 1 ]; then echo "$v: $names" >> "$WORK/together"; fi',
          "done",
          'exit "$status"',
        ]
          .join("\n")
          .replaceAll("REAL", `"${real}"`),
      });
    }, 600_000);

    beforeEach(() => writeFileSync(`${root}/together`, ""));

    it("never has two while a database gets another name", () => {
      const psql = (service: string, sql: string) =>
        docker(["exec", `${APP}-${service}-1`, "psql", "-U", "postgres", "-At", "-c", sql]);
      const id = (service: string) => docker(["inspect", "-f", "{{.Id}}", `${APP}-${service}-1`]);
      const first = deploy(planFor([database("db")]), "good");
      expect(first.status, first.output).toBe(0);
      psql("db", "CREATE TABLE kept AS SELECT 7 AS n");
      const db = id("db");

      // 1. Before a release command: nothing starts, and the message says why.
      const app = id("app");
      const refused = deploy(planFor([database("pg")], "pg"), "next");
      expect(running("pgdata"), refused.output).toEqual(["db"]);
      expect(refused.status, refused.output).not.toBe(0);
      expect(refused.output).toMatch(/The companion pg .*folder pgdata.*\bdb\b/);
      expect([id("db"), id("app")]).toEqual([db, app]);

      // 2. The new version doesn't start: the old database runs again, alone.
      const bad = deploy(planFor([database("pg")]), "bad");
      expect(bad.status, bad.output).not.toBe(0);
      expect(bad.back, bad.output).toBe("restored");
      expect(running("pgdata"), bad.output).toEqual(["db"]);
      expect(id("db")).toBe(db);

      // The plan calls it pg now, so a restore's stop didn't reach it: nothing empties its folder.
      const snapshots = (...lines: string[]) =>
        spawnSync("sh", ["-s"], {
          cwd: dir(),
          env: { ...process.env, OPSCREW_APPS_DIR: `${root}/apps` },
          encoding: "utf8",
          input: [
            "cat > snapshot.sh <<'SCRIPT'",
            ...snapshotScript(planFor([database("pg")])),
            "SCRIPT",
            SNAPSHOT_FUNCTIONS,
            "if snapshot_alone vol_pgdata; then echo alone; fi",
            ...lines,
          ].join("\n"),
        });
      // A rotation would create `pg` again beside it, so what looks before it names both.
      const rotateCheck = () =>
        spawnSync("sh", ["-c", renderRotateCheck(planFor([database("pg")]), []).join("\n")], {
          cwd: dir(),
          encoding: "utf8",
        });
      const rotation = rotateCheck();
      expect(rotation.stdout, rotation.stderr).toContain("companion db pg pgdata\n");
      const restore = snapshots(
        "mkdir -p .snapshots/copy/volumes",
        'echo copy > ".snapshots/copy/$(part_file vol_pgdata)"',
        `docker stop -t 1 ${APP}-app-1 > /dev/null`,
        "if part_restore vol_pgdata copy; then echo restored; fi",
        `docker start ${APP}-app-1 > /dev/null`,
      );
      expect(`${restore.stdout}${restore.stderr}`).toContain(
        `The container ${APP}-db-1 still runs and writes to the folder`,
      );
      expect(restore.stderr).toContain(
        `The container ${APP}-db-1 writes to the folder of vol_pgdata, but it is no companion in opscrew/plan.yaml, so OpsCrew changed nothing`,
      );
      expect(restore.stdout).toBe("");
      expect(psql("db", "SELECT n FROM kept")).toBe("7");

      // 3. It starts, but the check from outside fails.
      const outside = deploy(planFor([database("pg")]), "next", { outsideFails: true });
      expect(outside.status, outside.output).toBe(0);
      expect(outside.back, outside.output).toBe("restored");
      expect(running("pgdata"), outside.output).toEqual(["db"]);
      expect(id("db")).toBe(db);

      // 4. A deploy that works, and the next one takes the old container away.
      const renamed = deploy(planFor([database("pg")]), "next");
      expect(renamed.status, renamed.output).toBe(0);
      expect(running("pgdata")).toEqual(["pg"]);
      expect(snapshots().stdout).toBe("alone\n");
      const ready = rotateCheck();
      expect(ready.status, ready.stderr).toBe(0);
      expect(ready.stdout).not.toContain("companion");
      const next = deploy(planFor([database("pg")], "pg"), "good");
      expect(next.status, next.output).toBe(0);
      expect(labelled("ps", "-a", "--format", "{{.Names}}").sort()).toEqual([
        `${APP}-app-1`,
        `${APP}-pg-1`,
      ]);
      expect(psql("pg", "SELECT n FROM kept")).toBe("7");
      expect(together()).toBe("");
    });

    it("never has two while companions swap their folders", () => {
      const before = deploy(planFor([writer("one", "first"), writer("two", "second")]), "good");
      expect(before.status, before.output).toBe(0);
      const swapped = deploy(planFor([writer("one", "second"), writer("two", "first")]), "next");
      expect(swapped.status, swapped.output).toBe(0);
      expect([running("first"), running("second")]).toEqual([["two"], ["one"]]);
      expect(together()).toBe("");
    });

    it("names a companion that ends right after each start, with and without app.dependsOn", () => {
      const ends = {
        name: "ends",
        image: BUSYBOX,
        memoryMb: 32,
        command: ["sh", "-c", "sleep 2"],
        healthCheck: { command: ["true"], intervalSeconds: 30, startPeriodSeconds: 30 },
      };
      for (const needs of ["ends", undefined]) {
        const stuck = deploy(planFor([ends], needs), "good");
        expect(existsSync(`${root}/hung`), stuck.output).toBe(false);
        expect(stuck.status, stuck.output).not.toBe(0);
        expect(stuck.output).toMatch(
          /::error::The companion ends.* did not start or did not pass its health check within 300 seconds/,
        );
      }
    });
  },
);
