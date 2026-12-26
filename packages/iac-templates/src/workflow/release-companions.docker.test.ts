/**
 * `app.dependsOn` (#617) on Docker, with the start script as the deploy runs it: an app without a web
 * process whose release command migrates PostgreSQL, a companion of its own.
 * 1. A first deploy starts the database, whose new folder gets its owner, before the release command.
 * 2. A changed companion is not replaced before a release command that then fails, also when it was
 *    stopped; the next deploy replaces it after the release command.
 * 3. One that isn't up stops the deploy before the release command, by name, while the old version
 *    goes on; the next deploy brings its fix, as no finished deploy ever started it.
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1, and removes its own
 * containers, volumes, network, images and folder.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderCompose } from "../runtime";
import { POSTGRES_COMPANION, withOwnDatabase } from "./__fixtures__/own-database";
import { fakeBin, runSh, skipReason } from "./__fixtures__/sh";
import { switchCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping app.dependsOn on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `needs${RUN}`;
/** The start script's list of companions no finished deploy started (COMPANIONS_NEW). */
const NEW_LIST = ".companions.new";
const IMAGE = `opscrew-needs-${RUN}:v1`;
const POSTGRES = `${POSTGRES_COMPANION.repository}:${POSTGRES_COMPANION.tag}@${POSTGRES_COMPANION.digest}`;
const MIGRATE =
  'psql "$SHOP_DB" -v ON_ERROR_STOP=1 -c "CREATE TABLE IF NOT EXISTS ran (id int); INSERT INTO ran VALUES (1)"';

interface Shape {
  /** The database's shared memory, which makes it another container. */
  shmSizeMb?: number;
  /** The release command goes on to fail after its migration. */
  fails?: boolean;
  /** A second companion the release command needs, which runs this. */
  helper?: string;
}

function planFor({ shmSizeMb = 128, fails = false, helper }: Shape = {}): DeployPlan {
  const [repository = "", rest = ""] = IMAGES.busybox.ref.split(":", 2);
  const busybox = { repository, tag: rest.split("@")[0], digest: IMAGES.busybox.ref.split("@")[1] };
  const own = withOwnDatabase(noWebProcessPlan(), {
    deploy: { snapshots: false },
    volumes: [{ name: "pgdata", dir: "pgdata" }],
    companions: [
      {
        name: "pg",
        image: POSTGRES_COMPANION,
        memoryMb: 256,
        shmSizeMb,
        user: "999:999",
        envFrom: ["POSTGRES_PASSWORD"],
        env: { PGDATA: "/data/pg" },
        volumes: [{ volume: "pgdata", target: "/data" }],
        healthCheck: {
          command: ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
          intervalSeconds: 5,
        },
      },
      ...(helper === undefined
        ? []
        : [
            {
              name: "helper",
              image: busybox,
              memoryMb: 32,
              command: ["sh", "-c", 'trap "exit 0" TERM; while :; do sleep 1; done'],
              healthCheck: {
                command: ["sh", "-c", helper],
                intervalSeconds: 5,
                timeoutSeconds: 3,
                retries: 2,
              },
            },
          ]),
    ],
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
      releaseCommand: fails ? `${MIGRATE} && exit 3` : MIGRATE,
      dependsOn: ["pg", ...(helper === undefined ? [] : ["helper"])],
    },
  });
}

/** The images and folder this test made or pulled, removed at the end. */
const made: string[] = [];
let root: string | undefined;

afterAll(() => {
  for (const kind of ["container", "volume", "network"] as const) {
    const filter = `label=com.docker.compose.project=${APP}`;
    const all = kind === "container" ? ["-a"] : [];
    const ids = spawnSync("docker", [kind, "ls", "-q", ...all, "--filter", filter], {
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter(Boolean);
    if (ids.length === 0) continue;
    const force = kind === "container" ? ["-f", "-v"] : [];
    spawnSync("docker", [kind, "rm", ...force, ...ids], { stdio: "ignore" });
  }
  for (const ref of made) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
}, 300_000);

describe.skipIf(reason !== undefined)(
  "a release command that needs the app's own database, on Docker",
  { timeout: 1_800_000 },
  () => {
    it("runs on a first deploy, and never on a companion that isn't up", () => {
      for (const ref of [POSTGRES, IMAGES.busybox.ref]) if (!hasImage(ref)) made.push(ref);
      root = mkdtempSync(join(tmpdir(), "opscrew-release-companions-")).replaceAll("\\", "/");
      const dir = `${root}/apps/${APP}`;
      mkdirSync(dir, { recursive: true });
      mkdirSync(`${root}/edge/sites`, { recursive: true });
      const context = `${root}/image`;
      mkdirSync(context, { recursive: true });
      writeFileSync(
        join(context, "Dockerfile"),
        [
          `FROM ${POSTGRES}`,
          "USER nobody",
          "ENTRYPOINT []",
          `CMD ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 1; done"]`,
          "",
        ].join("\n"),
      );
      docker(["build", "-q", "-t", IMAGE, context]);
      made.unshift(IMAGE);

      const password = randomBytes(16).toString("hex");
      writeFileSync(
        join(dir, "app.env"),
        `POSTGRES_PASSWORD=${password}\nSHOP_DB=postgres://postgres:${password}@pg:5432/postgres\n`,
      );
      const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
      fakeBin(root, {
        // The app's image is only here, so nothing pulls it; Compose pulls the companions' itself.
        docker: [
          "#!/bin/sh",
          'if [ "$1" = compose ] && [ "$2" = pull ]; then exit 0; fi',
          'if [ "$1" = logout ]; then exit 0; fi',
          `exec "${real}" "$@"`,
        ].join("\n"),
      });
      const env = {
        WORK: root,
        OPSCREW_APPS_DIR: `${root}/apps`,
        OPSCREW_EDGE_DIR: `${root}/edge`,
        MSYS_NO_PATHCONV: "1",
        MSYS2_ARG_CONV_EXCL: "*",
      };
      const deploy = (plan: DeployPlan) => {
        writeFileSync(join(dir, "compose.yaml"), renderCompose(plan).content);
        return runSh(switchCommands(plan, []), [IMAGE], env);
      };
      const compose = (...args: string[]) =>
        docker(["compose", ...args], { cwd: dir, env: { ...process.env, APP_IMAGE: IMAGE } });
      const id = (service: string) => compose("ps", "-aq", service);
      const state = (service: string) =>
        docker([
          "inspect",
          "--format",
          "{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{end}}",
          id(service),
        ]);
      const ran = () =>
        Number(
          compose(
            ...["exec", "-T", "pg", "psql", "-U", "postgres", "-At", "-c"],
            "SELECT count(*) FROM ran",
          ),
        );

      // 1. A first deploy whose release command needs the companion.
      const first = deploy(planFor());
      expect(first.status, first.output).toBe(0);
      expect(ran()).toBe(1);
      expect(state("pg")).toBe("running:healthy");
      expect(state("app")).toBe("running:");
      expect(
        docker(
          ["run", "--rm", "-v", `${APP}_vol_pgdata:/v`, IMAGES.busybox.ref].concat([
            "stat",
            "-c",
            "%u:%g",
            "/v",
          ]),
        ),
      ).toBe("999:999");
      expect(existsSync(join(dir, NEW_LIST))).toBe(false);

      // 2. A changed database, first with a release command that fails, running and stopped.
      const [pg, app] = [id("pg"), id("app")];
      for (const stopped of [false, true]) {
        if (stopped) compose("stop", "pg");
        const before = stopped ? 2 : 1;
        const failed = deploy(planFor({ shmSizeMb: 192, fails: true }));
        expect(failed.status, failed.output).not.toBe(0);
        expect(failed.output).toContain("The companions it needs (pg) go on running");
        expect(id("pg")).toBe(pg);
        expect(id("app")).toBe(app);
        expect(state("pg")).toBe("running:healthy");
        expect(state("app")).toBe("running:");
        expect(ran()).toBe(before + 1);
      }
      const changed = deploy(planFor({ shmSizeMb: 192 }));
      expect(changed.status, changed.output).toBe(0);
      expect(id("pg")).not.toBe(pg);
      expect(ran()).toBe(4);

      // 3. A new companion that never gets healthy, then its fix.
      const [pg3, app3] = [id("pg"), id("app")];
      const broken = deploy(planFor({ shmSizeMb: 192, helper: "exit 1" }));
      expect(broken.status, broken.output).not.toBe(0);
      expect(broken.output).toContain("The companion helper, which app.dependsOn in");
      expect(ran()).toBe(4);
      expect([id("pg"), id("app")]).toEqual([pg3, app3]);
      expect(state("app")).toBe("running:");
      const fixed = deploy(planFor({ shmSizeMb: 192, helper: "exit 0" }));
      expect(fixed.status, fixed.output).toBe(0);
      expect(ran()).toBe(5);
      expect(state("helper")).toBe("running:healthy");
      expect(existsSync(join(dir, NEW_LIST))).toBe(false);
    });
  },
);
