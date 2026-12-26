/**
 * An app that brings its own database (#617) on Docker, on this computer's layout: PostgreSQL as a
 * companion that runs as 999:999 with its data in the app's folder `pgdata` (`snapshot: stopped`),
 * and an app that is healthy only while that database answers with at least 50 orders.
 * - its new folder gets the companion's user before the first start, one with content never does;
 * - a snapshot stops the app and its companions for that folder's copy, and they run again after
 *   it, after SIGTERM during the copy, and after a kill once the next snapshot runs; also when
 *   the app is held meanwhile, and when a signal comes while they start again. It stops nothing
 *   when the folder may not fit on the disk;
 * - a companion Compose made anew runs again when its folder's owner step fails;
 * - a restore puts the database back and leaves the `none` folder as it is;
 * - a drill starts the companions on the restored folder, cut off and with no published port, ends
 *   healthy and changes nothing of production.
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1. It removes its projects,
 * its volumes and the images it built or pulled, never anything else.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { docker, hasImage } from "../__fixtures__/docker";
import { testPlan } from "../__fixtures__/plans";
import { DRILL_APPROVAL_FILE, drillApprovalLine, drillRecord, renderDrill } from "../drill";
import { onThisComputer } from "../edge/__fixtures__/localhost";
import { IMAGES } from "../pins";
import { renderCompose } from "../runtime";
import {
  companionFolderLines,
  companionFolders,
  ownFoldersCommand,
} from "../runtime/companion-folders";
import { writeCompanionEnvFilesScript } from "../runtime/companions";
import { POSTGRES_COMPANION, withOwnDatabase } from "./__fixtures__/own-database";
import { withBuild } from "./__fixtures__/plans";
import { skipReason } from "./__fixtures__/sh";
import { restoreApprovalLine, snapshotScript } from "./snapshot-script";
import { STOPPED_CONTAINERS } from "./snapshots";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping an app's own database on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `own${RUN}`;
const PROJECT = `opscrew-${APP}`;
const DRILL = `${APP}-drill`;
const POSTGRES = `${POSTGRES_COMPANION.repository}:${POSTGRES_COMPANION.tag}@${POSTGRES_COMPANION.digest}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `what` once it is true, asked every half second for up to `ms`. */
async function until(what: string, check: () => boolean, ms = 180_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Not within ${ms / 1000} s: ${what}.`);
    await sleep(500);
  }
}

function ownPlan(): DeployPlan {
  const [repository = "", rest = ""] = IMAGES.busybox.ref.split(":", 2);
  const digest = IMAGES.busybox.ref.split("@")[1];
  const busybox = { repository, tag: rest.split("@")[0], digest };
  const own = withOwnDatabase(
    withBuild(onThisComputer(testPlan()), "railpack", { language: "node", version: "22" }),
  );
  return DeployPlanSchema.parse({
    ...own,
    app: {
      ...own.app,
      name: APP,
      build: { ...own.app.build, probe: "wget" },
      env: [...own.app.env, { name: "SHOP_DB", secret: true, source: "user", optional: false }],
    },
    companions: own.companions
      ?.filter((companion) => companion.name !== "idle")
      .map((companion) =>
        companion.name === "pg"
          ? companion
          : {
              ...companion,
              image: busybox,
              command: ["sh", "-c", 'trap "exit 0" TERM; while :; do sleep 1; done'],
            },
      ),
  });
}

/** The images and folder this test made or pulled, removed at the end. */
const made: string[] = [];
let root: string | undefined;

/** Every container (`ps`), volume or network of the Compose project `project`. */
function objects(project: string, kind: "ps" | "volume" | "network"): string[] {
  const list = kind === "ps" ? ["ps", "-aq"] : [kind, "ls", "-q"];
  const label = `label=com.docker.compose.project=${project}`;
  return spawnSync("docker", [...list, "--filter", label], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean);
}

afterAll(() => {
  for (const project of [DRILL, PROJECT]) {
    for (const kind of ["ps", "volume", "network"] as const) {
      const ids = objects(project, kind);
      if (ids.length === 0) continue;
      const remove = kind === "ps" ? ["rm", "-f", "-v"] : [kind, "rm"];
      spawnSync("docker", [...remove, ...ids], { encoding: "utf8" });
    }
  }
  for (const ref of made) spawnSync("docker", ["image", "rm", ref], { encoding: "utf8" });
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
}, 300_000);

describe.skipIf(reason !== undefined)(
  "an app that brings its own database, on Docker",
  { timeout: 1_800_000 },
  () => {
    it("starts, is copied whole, restored and drilled", async () => {
      const plan = ownPlan();
      for (const ref of [POSTGRES, IMAGES.busybox.ref]) if (!hasImage(ref)) made.push(ref);
      root = mkdtempSync(join(tmpdir(), "opscrew-own-database-")).replaceAll("\\", "/");
      const apps = `${root}/apps`;
      const dir = `${apps}/${APP}`;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        MSYS_NO_PATHCONV: "1",
        MSYS2_ARG_CONV_EXCL: "*",
        OPSCREW_APPS_DIR: apps,
        OPSCREW_EDGE_DIR: `${root}/edge`,
      };

      // The app, as another user than the database's: its health check's wget asks the database.
      const context = `${root}/image`;
      mkdirSync(context, { recursive: true });
      writeFileSync(
        join(context, "Dockerfile"),
        [
          `FROM ${POSTGRES}`,
          `RUN printf '%s\\n' '#!/bin/sh' 'test "$(psql "$SHOP_DB" -Atc "SELECT count(*) FROM orders")" -ge 50' > /usr/local/bin/wget && chmod 755 /usr/local/bin/wget`,
          "USER nobody",
          "ENTRYPOINT []",
          `CMD ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 1; done"]`,
          "",
        ].join("\n"),
      );
      const build = `opscrew-own-database-test:${RUN}`;
      docker(["build", "-q", "-t", build, context], { env });
      made.unshift(build);
      const imageId = docker(["image", "inspect", "--format", "{{.Id}}", build]);
      const image = `opscrew-local/${APP}:${imageId.replace(/^sha256:/, "").slice(0, 12)}`;
      docker(["tag", build, image]);
      made.unshift(image);

      // Production as this computer renders it, but for the app's image and the edge.
      const rendered = parse(renderCompose(plan).content);
      const { app, pg, indexer } = rendered.services;
      const password = randomBytes(16).toString("hex");
      const settings = `POSTGRES_PASSWORD=${password}\nSHOP_DB=postgres://postgres:${password}@pg:5432/postgres\n`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "compose.yaml"),
        stringify({
          name: rendered.name,
          services: {
            app: {
              image,
              restart: "unless-stopped",
              env_file: ["app.env"],
              healthcheck: app.healthcheck,
              volumes: app.volumes,
              networks: ["internal"],
            },
            pg,
            indexer,
          },
          networks: { internal: {} },
          volumes: rendered.volumes,
        }),
      );
      writeFileSync(join(dir, "app.env"), settings);
      writeFileSync(join(dir, ".env"), `APP_IMAGE=${image}\n`);
      writeFileSync(join(dir, "snapshot.sh"), `${snapshotScript(plan).join("\n")}\n`);
      const compose = (args: string[]) => docker(["compose", ...args], { cwd: dir, env });
      const script = (lines: readonly string[]) => {
        const result = spawnSync("sh", ["-e", "-s"], {
          cwd: dir,
          env,
          input: `${lines.join("\n")}\n`,
          encoding: "utf8",
        });
        expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
      };
      const box = (volume: string, command: string) =>
        docker(["run", "--rm", "-v", `${volume}:/v`, IMAGES.busybox.ref, "sh", "-c", command]);
      const owner = (volume: string) => box(volume, "stat -c %u:%g /v");

      // 1. The deploy's own steps before the companions start. Without them the folder is root's.
      script(writeCompanionEnvFilesScript(plan));
      compose(["up", "--no-start", "--no-deps", "indexer", "pg"]);
      expect(owner(`${PROJECT}_vol_pgdata`)).toBe("0:0");
      script(companionFolderLines(plan));
      expect(owner(`${PROJECT}_vol_pgdata`)).toBe("999:999");
      expect(owner(`${PROJECT}_vol_scratch`)).toBe("999:999");
      compose(["up", "-d", "--wait", "pg", "indexer"]);
      const psql = (sql: string) =>
        compose(["exec", "-T", "pg", "psql", "-U", "postgres", "-X", "-q", "-At", "-c", sql]);
      psql("CREATE TABLE orders (id int); INSERT INTO orders SELECT generate_series(1, 50)");
      compose(["up", "-d", "--wait", "app"]);
      expect(compose(["exec", "-T", "pg", "sh", "-c", "df -m /dev/shm | tail -n 1"])).toMatch(
        /\s128\s/,
      );

      // A folder with content keeps its owner at the next deploy.
      box(`${PROJECT}_vol_scratch`, "echo kept > /v/kept && chown 0:0 /v");
      script(companionFolderLines(plan));
      expect(owner(`${PROJECT}_vol_scratch`)).toBe("0:0");
      expect(owner(`${PROJECT}_vol_pgdata`)).toBe("999:999");
      box(`${PROJECT}_vol_uploads`, "echo first > /v/file");

      // So does one with 100,000 files, in the memory a stack's one-off service has (#621).
      box(
        `${PROJECT}_vol_scratch`,
        "mkdir /v/many && cd /v/many && seq 1 100000 | xargs touch && mv /v/kept /v/many/kept",
      );
      const scratch = companionFolders(plan).filter(({ key }) => key === "vol_scratch");
      const looks = spawnSync(
        "sh",
        [
          "-c",
          ownFoldersCommand(scratch, () => `${PROJECT}_vol_scratch`)
            .replace("docker run", "docker run --memory 16m --memory-swap 16m --workdir /")
            .replace("/f0 999", "/f0/many 999"),
        ],
        { env, encoding: "utf8" },
      );
      expect(looks.status, looks.stderr).toBe(0);
      expect(looks.stderr).not.toContain("Killed");
      expect(box(`${PROJECT}_vol_scratch`, "stat -c %u:%g /v/many")).toBe("0:0");
      box(`${PROJECT}_vol_scratch`, "mv /v/many/kept /v/kept && rm -rf /v/many");

      const services = ["app", "pg", "indexer"];
      const id = (service: string) => compose(["ps", "-aq", service]);
      const ids = Object.fromEntries(services.map((service) => [service, id(service)]));
      const inspect = (service: string, format: string) =>
        docker(["inspect", "--format", format, ids[service] ?? ""]);
      const state = (service: string) =>
        inspect(service, "{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{end}}");
      const policy = (service: string) => inspect(service, "{{.HostConfig.RestartPolicy.Name}}");
      const well = () =>
        state("app") === "running:healthy" &&
        state("pg") === "running:healthy" &&
        state("indexer") === "running:";
      const asBefore = async () => {
        await until("the app and its companions run and are healthy", well);
        for (const service of services) {
          expect(id(service)).toBe(ids[service]);
          expect(policy(service)).toBe("unless-stopped");
        }
        expect(existsSync(join(dir, STOPPED_CONTAINERS))).toBe(false);
      };
      const snap = (args: string[], input = "") => {
        const result = spawnSync("sh", [`${dir}/snapshot.sh`, ...args], {
          cwd: dir,
          env,
          input,
          encoding: "utf8",
          timeout: 1_800_000,
        });
        const record = result.stdout
          .split("\n")
          .find((each) => each.startsWith("drill-record "))
          ?.slice("drill-record ".length);
        return {
          status: result.status,
          stdout: result.stdout,
          output: `${result.stdout}${result.stderr}`,
          record: record === undefined ? undefined : drillRecord(record),
        };
      };
      const snapshots = () =>
        readdirSync(join(dir, ".snapshots")).filter((name) => /^\d{8}T\d{6}Z$/.test(name));

      // 2. A snapshot: each container stopped once and runs again.
      const started = inspect("pg", "{{.State.StartedAt}}");
      const taken = snap(["take", "manual"]);
      expect(taken.status, taken.output).toBe(0);
      const snapshot = taken.stdout.trim();
      expect(readdirSync(join(dir, ".snapshots", snapshot, "volumes")).sort()).toEqual([
        "pgdata.tar.gz",
        "uploads.tar.gz",
      ]);
      expect(inspect("pg", "{{.State.StartedAt}}")).not.toBe(started);
      expect(inspect("pg", "{{.State.ExitCode}}")).toBe("0");
      await asBefore();

      // 3. A drill, its companions on the copy. The restored database keeps its login, which the
      // copy's settings (`.env.preview`) therefore hold.
      const before = services.map((service) => inspect(service, "{{.State.StartedAt}}"));
      const files = renderDrill(
        plan,
        { id: snapshot, parts: ["vol_pgdata", "vol_uploads"] },
        { image, env: { app: settings, services: {} } },
      );
      const prefix = `.drill/${snapshot}/`;
      const input = [
        `image ${image}`,
        ...files.map(
          (file) =>
            `file ${file.path.slice(prefix.length)} ${Buffer.from(file.content).toString("base64")}`,
        ),
        "",
      ].join("\n");
      const approve = (action: "keep" | "remove") =>
        writeFileSync(
          join(dir, DRILL_APPROVAL_FILE),
          `${drillApprovalLine({
            ...(action === "remove" ? {} : { id: snapshot }),
            action,
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          })}\n`,
        );
      approve("keep");
      const kept = snap(["drill", snapshot, "--keep"], input);
      expect(kept.status, kept.output).toBe(0);
      expect(kept.record, kept.output).toMatchObject({
        result: "healthy",
        parts: [{ name: "vol_pgdata" }, { name: "vol_uploads" }],
        health: { state: "healthy" },
      });
      expect(docker(["network", "inspect", "--format", "{{.Internal}}", `${DRILL}_internal`])).toBe(
        "true",
      );
      const copies = objects(DRILL, "ps");
      expect(copies).toHaveLength(3);
      for (const copy of copies) {
        const format =
          "{{json .NetworkSettings.Ports}} {{json .Mounts}} {{json .NetworkSettings.Networks}}";
        const about = docker(["inspect", "--format", format, copy]);
        expect(about).not.toContain("HostPort");
        expect(about).not.toContain(`${PROJECT}_`);
        expect(about).toContain(`${DRILL}_internal`);
      }
      // The folder no snapshot has starts empty, its new owner's.
      expect(box(`${DRILL}_vol_scratch`, "ls -A /v; stat -c %u:%g /v")).toBe("999:999");
      expect(box(`${DRILL}_vol_uploads`, "cat /v/file")).toBe("first");
      approve("remove");
      expect(snap(["drill", "--remove"]).stdout).toContain("drill-removal removed");
      for (const kind of ["ps", "volume", "network"] as const) {
        expect(objects(DRILL, kind)).toEqual([]);
      }
      expect(services.map((service) => inspect(service, "{{.State.StartedAt}}"))).toEqual(before);

      // 4. A restore: the rows and files of the snapshot, the `none` folder as it is.
      psql("DELETE FROM orders WHERE id = 1; INSERT INTO orders VALUES (51), (52)");
      box(`${PROJECT}_vol_uploads`, "echo second > /v/file");
      box(`${PROJECT}_vol_scratch`, "echo later > /v/later");
      writeFileSync(
        join(dir, ".restore-snapshot"),
        `${restoreApprovalLine(snapshot, undefined, Math.floor(Date.now() / 1000) + 600)}\n`,
      );
      const restored = snap(["restore", snapshot]);
      expect(restored.status, restored.output).toBe(0);
      await asBefore();
      expect(psql("SELECT count(*), min(id), max(id) FROM orders")).toBe("50|1|50");
      expect(box(`${PROJECT}_vol_uploads`, "cat /v/file")).toBe("first");
      expect(box(`${PROJECT}_vol_scratch`, "cat /v/kept /v/later")).toBe("kept\nlater");
      expect(owner(`${PROJECT}_vol_pgdata`)).toBe("999:999");

      // 5. A cut during the copy, which a large file makes long enough to meet.
      box(`${PROJECT}_vol_pgdata`, "dd if=/dev/urandom of=/v/large bs=1M count=600 2> /dev/null");
      const had = snapshots();
      /** Its process group gets `signal` during the copy, and `again` while pg gets healthy again. */
      const cut = async (signal: "SIGTERM" | "SIGKILL" | undefined, again?: "SIGINT") => {
        await sleep(1_100);
        const run = spawn("sh", [`${dir}/snapshot.sh`, "take", "manual"], {
          cwd: dir,
          env,
          detached: true,
          stdio: "ignore",
        });
        const ended = new Promise((resolve) => run.once("exit", resolve));
        const pid = run.pid;
        if (pid === undefined) throw new Error("the snapshot did not start");
        await until("the app and its database stopped for the copy", () =>
          services.every((service) => state(service).startsWith("exited")),
        );
        // A reboot in this moment starts them again: Docker's own policy says so.
        for (const service of services) expect(policy(service)).toBe("always");
        if (signal !== undefined) process.kill(-pid, signal);
        if (again !== undefined) {
          await until("the database starts again", () => state("pg") === "running:starting");
          process.kill(-pid, again);
        }
        await ended;
        // Nothing of the run is left once everything runs again, whoever ignored the signal.
        if (signal === "SIGKILL") return;
        await until("every process of the snapshot ended", () => {
          try {
            process.kill(-pid, 0);
            return false;
          } catch {
            return true;
          }
        });
      };
      const unfinished = () =>
        readdirSync(join(dir, ".snapshots")).filter((name) => name.endsWith(".taking"));
      await cut("SIGTERM");
      await until("the database starts again", () => state("pg").startsWith("running"));
      expect(unfinished()).toEqual([]);
      await asBefore();
      expect(snapshots()).toEqual(had);

      // Ctrl-C while the database gets healthy again: in the normal course, and as a second signal.
      for (const first of [undefined, "SIGTERM"] as const) {
        await cut(first, "SIGINT");
        await asBefore();
      }

      await cut("SIGKILL");
      expect(existsSync(join(dir, STOPPED_CONTAINERS))).toBe(true);
      const next = snap(["take", "manual"]);
      expect(next.status, next.output).toBe(0);
      await asBefore();
      expect(psql("SELECT count(*) FROM orders")).toBe("50");

      // 6. The app is held, as on the first deploy after the data moved into an encrypted volume:
      // the snapshot starts what it stopped itself.
      await sleep(1_100);
      writeFileSync(join(dir, ".snapshots/.held"), "encryption 2026-12-26T10:00:00Z\n");
      const held = snap(["take", "release", "--version", imageId]);
      expect(held.status, held.output).toBe(0);
      await asBefore();
      rmSync(join(dir, ".snapshots/.held"));

      // 7. 10 GiB with 1.2 GiB free, and a folder of more than 600 MiB: nothing stops.
      const shims = `${root}/shims`;
      const shim = (name: string, lines: readonly string[]) => {
        mkdirSync(shims, { recursive: true });
        writeFileSync(join(shims, name), `#!/bin/sh\n${lines.join("\n")}\n`);
        chmodSync(join(shims, name), 0o755);
      };
      const path = env.PATH;
      shim("df", [
        "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'",
        "echo '/dev/sda1 10485760 9227469 1258291 88% /'",
      ]);
      const ran = services.map((service) => inspect(service, "{{.State.StartedAt}}"));
      env.PATH = `${shims}:${path}`;
      await sleep(1_100);
      const full = snap(["take", "manual"]);
      env.PATH = path;
      expect(full.status, full.output).toBe(2);
      expect(services.map((service) => inspect(service, "{{.State.StartedAt}}"))).toEqual(ran);

      // 8. The deploy changes both companions, and the step that gives their folder its owner fails.
      rmSync(join(shims, "df"));
      const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
      shim("docker", [
        'case "$*" in *chown*) echo "no space left on device" >&2; exit 1 ;; esac',
        `exec ${real} "$@"`,
      ]);
      const file = parse(readFileSync(join(dir, "compose.yaml"), "utf8"));
      for (const name of ["pg", "indexer"]) file.services[name].labels = { changed: "yes" };
      writeFileSync(join(dir, "compose.yaml"), stringify(file));
      const before8 = id("pg");
      const failed = spawnSync("sh", ["-e", "-s"], {
        cwd: dir,
        env: { ...env, PATH: `${shims}:${path}` },
        input: `${companionFolderLines(plan).join("\n")}\necho went on\n`,
        encoding: "utf8",
      });
      expect(failed.status).not.toBe(0);
      expect(failed.stdout).not.toContain("went on");
      expect(id("pg")).not.toBe(before8);
      const runs = (service: string) =>
        docker(["inspect", "--format", "{{.State.Status}}", id(service)]) === "running";
      await until("the companions run again", () => runs("pg") && runs("indexer"), 60_000);
      compose(["down", "-v"]);
    });
  },
);
