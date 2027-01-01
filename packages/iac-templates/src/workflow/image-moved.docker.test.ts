/**
 * A release that moves the app's databases to another image (124, FR-12409) on Docker, with the start
 * script as the deploy runs it: each database first runs the image an earlier release of OpsCrew
 * pinned and gets a row, then the same app is deployed with this release's Compose file.
 * 1. The snapshot is taken from the old containers, records their images, and is the only one.
 * 2. Each database then runs this release's image on the same data, and the row is there.
 * 3. The next deploy, where no image moves, takes none.
 * 4. A pgvector database gets this release's image and its extension's update the same way.
 * 5. MongoDB has a case of its own, by the host's kernel: the earlier release's 8.0.34 refuses to start
 *    on some (SERVER-121912), Ubuntu's 7.0 ones included, which GitHub's runners have. Where it starts,
 *    it moves as the others do. Where it refuses, its data is written by this release's image first, and
 *    the deploy repairs it: so GitHub alone doesn't show that 8.0.40 opens the data 8.0.34 wrote.
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1, and removes its own
 * containers, volumes, networks, images and folder.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { initStepsFor, serviceImageRef, serviceSpec } from "../catalog";
import { withServices } from "../catalog/__fixtures__/plans";
import { EARLIER_PINS } from "../catalog/earlier-pins";
import { IMAGES } from "../pins";
import { renderCompose } from "../runtime";
import { fakeBin, runSh, skipReason } from "./__fixtures__/sh";
import { snapshotScript } from "./snapshot-script";
import { switchCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping a moved database image on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const IMAGE = `opscrew-moved-${RUN}:v1`;

/** How a case writes and reads its row, in the service's container. */
interface Data {
  service: Record<string, unknown> & { kind: string; name: string };
  write: string;
  read: string;
}

const sql = (client: string, prefix: string): Pick<Data, "write" | "read"> => ({
  write: `MYSQL_PWD="$${prefix}_ROOT_PASSWORD" ${client} -h 127.0.0.1 -u root app -e "CREATE TABLE t (v varchar(20)); INSERT INTO t VALUES ('kept')"`,
  read: `MYSQL_PWD="$${prefix}_ROOT_PASSWORD" ${client} -h 127.0.0.1 -u root -N -B app -e "SELECT v FROM t"`,
});
const mongo = (script: string) =>
  `HOME=/tmp mongosh --quiet --nodb --eval 'const db = connect("mongodb://127.0.0.1:27017/admin"); db.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD); const t = db.getSiblingDB("app").t; ${script}'`;
const DATA: readonly Data[] = [
  {
    service: { kind: "postgres", name: "db" },
    write: `psql -X -q -U app -d app -v ON_ERROR_STOP=1 -c "CREATE TABLE t (v text); INSERT INTO t VALUES ('kept')"`,
    read: `psql -X -q -At -U app -d app -c "SELECT v FROM t"`,
  },
  { service: { kind: "mysql", name: "orders" }, ...sql("mysql", "MYSQL") },
  { service: { kind: "mariadb", name: "shopdb" }, ...sql("mariadb", "MARIADB") },
  {
    service: { kind: "valkey", name: "cache", options: { mode: "queue" } },
    write: 'REDISCLI_AUTH="$VALKEY_PASSWORD" valkey-cli SET t kept',
    read: 'REDISCLI_AUTH="$VALKEY_PASSWORD" valkey-cli GET t',
  },
];

const MONGO: Data = {
  service: { kind: "mongodb", name: "docs" },
  write: mongo('t.insertOne({ v: "kept" })'),
  read: mongo("print(t.findOne().v)"),
};

/**
 * Whether MongoDB 8.0.34 refuses this host's kernel: 6.19.0 to 7.0.13 as the kernel's name says, which
 * for Ubuntu's 7.0 kernels is always 7.0.0 (`pins.ts`). Each case checks it on the container too.
 */
function refusesKernel(): boolean {
  const release = docker(["info", "--format", "{{.KernelVersion}}"]).trim();
  const [major = 0, minor = 0, patch = 0] = (release.split("-")[0] ?? "").split(".").map(Number);
  return (major === 6 && minor >= 19) || (major === 7 && minor === 0 && patch <= 13);
}
const REFUSED = reason === undefined && refusesKernel();

/** An app without a web process and with `services`, in an image that is only here. */
function planFor(name: string, services: readonly Data["service"][]): DeployPlan {
  const plan = noWebProcessPlan();
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      name,
      build: {
        builder: "own-dockerfile",
        chosen: "user",
        reason: "Test builder",
        probe: "none",
        runtime: { language: "node", version: "22" },
        workdir: "/work",
      },
    },
    services: withServices([...services] as Parameters<typeof withServices>[0]).services,
    deploy: { ...plan.deploy, snapshots: true },
  });
}

/** The last other image an earlier release pinned for `ref`'s repository. */
function earlier(ref: string): string {
  const [name = "", digest = ""] = ref.split("@");
  const repository = name.slice(0, name.lastIndexOf(":"));
  const pin = EARLIER_PINS.filter(
    (each) => each.ref.startsWith(`${repository}:`) && !each.ref.endsWith(digest),
  ).at(-1);
  if (pin === undefined) throw new Error(`No earlier image of ${repository}.`);
  return pin.ref;
}

const made = new Set<string>();
const apps: string[] = [];
let root = "";

/** The app's folder with its env files and `deploy`, which runs the start script. */
function project(plan: DeployPlan) {
  const app = plan.app.name;
  apps.push(app);
  const dir = `${root}/apps/${app}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "app.env"), "");
  for (const service of plan.services) {
    const secrets = new Map<string, string>();
    const env = serviceSpec(service.kind).environment({
      plan,
      service,
      secretRef: (name) => {
        if (!secrets.has(name)) secrets.set(name, randomBytes(16).toString("hex"));
        return secrets.get(name) ?? "";
      },
    });
    const lines = Object.entries(env).map(([name, value]) => `${name}=${value}\n`);
    writeFileSync(join(dir, `${service.name}.env`), lines.join(""));
  }
  writeFileSync(join(dir, "snapshot.sh"), `${snapshotScript(plan).join("\n")}\n`);
  const env = {
    WORK: root,
    OPSCREW_APPS_DIR: `${root}/apps`,
    OPSCREW_EDGE_DIR: `${root}/edge`,
    MSYS_NO_PATHCONV: "1",
    MSYS2_ARG_CONV_EXCL: "*",
  };
  const compose = (...args: string[]) =>
    docker(["compose", ...args], { cwd: dir, env: { ...process.env, APP_IMAGE: IMAGE } });
  /** Writes the plan's Compose file, with the earlier images when `old`. */
  const write = (old: boolean) => {
    let content = renderCompose(plan).content;
    for (const service of plan.services) {
      const ref = serviceImageRef(service);
      for (const each of [ref, earlier(ref)]) if (!hasImage(each)) made.add(each);
      expect(content).toContain(ref);
      if (old) content = content.replaceAll(ref, earlier(ref));
    }
    writeFileSync(join(dir, "compose.yaml"), content);
  };
  return {
    /** Starts the services on the earlier images without a deploy, healthy or not. */
    putBack: () => {
      write(true);
      compose("up", "-d", ...plan.services.map(({ name }) => name));
    },
    logs: (service: string) => compose("logs", "--no-color", service),
    /** Deploys the plan's Compose file, with the earlier images when `old`. */
    deploy: (old: boolean) => {
      write(old);
      const result = runSh(switchCommands(plan, initStepsFor(plan)), [IMAGE], env);
      const logs = () =>
        plan.services
          .map(({ name }) => compose("logs", "--no-color", "--tail", "40", name).slice(-4000))
          .join("\n");
      expect(result.status, result.status === 0 ? "" : `${result.output}\n${logs()}`).toBe(0);
      return result.output;
    },
    sh: (service: string, script: string) =>
      compose("exec", "-T", service, "sh", "-c", script).trim(),
    image: (service: string) =>
      docker(["inspect", "-f", "{{.Config.Image}}", compose("ps", "-q", service)]),
    /** What each snapshot says it holds. */
    snapshots: () =>
      readdirSync(join(dir, ".snapshots"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map(
          (entry) =>
            JSON.parse(readFileSync(join(dir, ".snapshots", entry.name, "about.json"), "utf8")) as {
              taken: string;
              services: { name: string; image?: string; size?: number }[];
            },
        ),
  };
}

afterAll(() => {
  for (const app of apps) {
    for (const kind of ["container", "volume", "network"] as const) {
      const all = kind === "container" ? ["-a"] : [];
      const filter = `label=com.docker.compose.project=${app}`;
      const ids = spawnSync("docker", [kind, "ls", "-q", ...all, "--filter", filter], {
        encoding: "utf8",
      })
        .stdout.split("\n")
        .filter(Boolean);
      const force = kind === "container" ? ["-f", "-v"] : [];
      if (ids.length > 0) spawnSync("docker", [kind, "rm", ...force, ...ids], { stdio: "ignore" });
    }
  }
  if (root !== "") {
    // The services' containers leave files of their own users in the app's folder.
    const mount = `${root}:/made`;
    const clean = ["run", "--rm", "-v", mount, IMAGES.busybox.ref, "rm", "-rf", "/made/apps"];
    const env = { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
    spawnSync("docker", clean, { stdio: "ignore", env });
    rmSync(root, { recursive: true, force: true });
  }
  for (const ref of made) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
}, 300_000);

describe.skipIf(reason !== undefined)(
  "a release that moves a database to another image, on Docker",
  { timeout: 1_800_000 },
  () => {
    const start = () => {
      if (root !== "") return;
      root = mkdtempSync(join(tmpdir(), "opscrew-image-moved-")).replaceAll("\\", "/");
      mkdirSync(`${root}/edge/sites`, { recursive: true });
      mkdirSync(`${root}/image`, { recursive: true });
      for (const { ref } of [IMAGES.busybox]) if (!hasImage(ref)) made.add(ref);
      writeFileSync(
        join(root, "image", "Dockerfile"),
        `FROM ${IMAGES.busybox.ref}\nUSER nobody\nCMD ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 1; done"]\n`,
      );
      docker(["build", "-q", "-t", IMAGE, `${root}/image`]);
      made.add(IMAGE);
      const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
      fakeBin(root, {
        // The app's image is only here, so nothing pulls it; Compose pulls the databases' itself.
        docker: [
          "#!/bin/sh",
          'if [ "$1" = compose ] && [ "$2" = pull ]; then exit 0; fi',
          'if [ "$1" = logout ]; then exit 0; fi',
          `exec "${real}" "$@"`,
        ].join("\n"),
        // Git Bash has no flock, and nothing else deploys here.
        ...(process.platform === "win32" ? { flock: "#!/bin/sh\nexit 0" } : {}),
      });
    };

    /** Deploys `data` on the earlier images with a row in each, then on this release's. */
    const moves = (name: string, data: readonly Data[], said: string) => {
      start();
      const plan = planFor(
        name,
        data.map(({ service }) => service),
      );
      const app = project(plan);
      const pins = new Map(plan.services.map((each) => [each.name, serviceImageRef(each)]));
      app.deploy(true);
      for (const { service, write } of data) {
        expect(app.image(service.name)).toBe(earlier(pins.get(service.name) ?? ""));
        app.sh(service.name, write);
      }

      expect(app.deploy(false)).toContain(`which starts these services on another image: ${said}.`);
      const taken = app.snapshots();
      expect(taken).toHaveLength(1);
      for (const { service, read } of data) {
        expect(app.image(service.name)).toBe(pins.get(service.name));
        expect(app.sh(service.name, read), service.name).toBe("kept");
        const copy = taken[0]?.services.find((each) => each.name === service.name);
        expect(copy?.image).toBe(earlier(pins.get(service.name) ?? ""));
        expect(copy?.size).toBeGreaterThan(0);
      }

      expect(app.deploy(false)).not.toContain("took a snapshot");
      expect(app.snapshots()).toEqual(taken);
    };

    it("copies each from its old container first, and keeps its rows on the new image", () => {
      moves(`moved${RUN}`, DATA, "db orders shopdb cache");
    });

    it.skipIf(REFUSED)("moves MongoDB the same way, where the earlier image starts", () => {
      // On a busy computer its first setup and the health check's shells together pass the default limit.
      const service = { ...MONGO.service, memoryMb: 1024 };
      moves(`docs${RUN}`, [{ ...MONGO, service }], "docs");
    });

    it.runIf(REFUSED)(
      "repairs a MongoDB that doesn't start on this kernel, with its rows",
      async () => {
        start();
        const plan = planFor(`docs${RUN}`, [MONGO.service]);
        const app = project(plan);
        app.deploy(false);
        app.sh("docs", MONGO.write);
        app.putBack();
        await expect
          .poll(() => app.logs("docs"), { timeout: 120_000, interval: 2000 })
          .toContain("MongoDB cannot start");

        const output = app.deploy(false);
        expect(output).toContain("::warning::docs on the app's server isn't healthy");
        expect(output).not.toContain("which starts these services on another image");
        const now = serviceImageRef(plan.services[0] as DeployPlan["services"][number]);
        expect(app.image("docs")).toBe(now);
        expect(app.sh("docs", MONGO.read)).toBe("kept");
        // The only snapshot is the one taken once it was healthy again.
        const taken = app.snapshots();
        expect(taken).toHaveLength(1);
        expect(taken[0]?.services.find(({ name }) => name === "docs")?.image).toBe(now);
      },
    );

    it("does the same for pgvector, whose extension is then updated", () => {
      start();
      const plan = planFor(`vector${RUN}`, [
        { kind: "postgres", name: "db", options: { extensions: ["vector"] } },
      ]);
      const app = project(plan);
      const ask = (query: string) => app.sh("db", `psql -X -q -At -U app -d app -c "${query}"`);
      const version = () => ask("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
      app.deploy(true);
      const before = version();
      ask("CREATE TABLE t (v vector(3)); INSERT INTO t VALUES ('[1,2,3]')");

      expect(app.deploy(false)).toContain("which starts these services on another image: db.");
      expect(app.snapshots()).toHaveLength(1);
      expect(app.image("db")).toBe(IMAGES.pgvector.ref);
      expect(ask("SELECT v FROM t")).toBe("[1,2,3]");
      expect(version()).not.toBe(before);
    });
  },
);
