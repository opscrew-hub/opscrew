/**
 * `opscrew vpn grant --login-file` against the real engines (#736): each service runs from its
 * pinned image with the catalog's own Compose settings, at the private address the plan gives it;
 * `vpnGrant` makes the login with the real `grant` step (a Valkey's, Redis's or Dragonfly's is in
 * the service's environment, as provision stores it) and writes its file. Then the printed command
 * runs exactly as printed, with a query added, in a container of the engine's own client, as this
 * user: a read answers, a write is refused, and the password is in no argument of any process
 * there, no output, no file the client left and no log of the service. A `~/.my.cnf` that names
 * another server is there all along. On Valkey, a login that goes from full to read-only gives a
 * file that never signs in with full access.
 *
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1, and removes what it made
 * (the images too, when they weren't there before). The login file is mounted at its own path, so
 * it needs Linux or macOS.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyHostPlan, type HostFacts, HostFactsSchema } from "@opscrew/connector-ssh-host";
import {
  IMAGES,
  renderCompose,
  renderRuntimeFiles,
  serviceEnvSecret,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  type GRANTABLE_KINDS,
  PlanServiceSchema,
  REDIS_PROTOCOL_KINDS,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { allocateNetwork } from "../network";
import { withNetwork } from "../network/__fixtures__/plans";
import { serviceEnvSecrets, withGrantHashes } from "../provision/secrets";
import { assembleAppEnv } from "../shared";
import {
  GeneratedValuesSchema,
  generatedValuesFile,
  recordGeneratedEntries,
} from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import { updateServerAddresses } from "../shared/server-record";
import {
  createTestPhaseDeps,
  DEPLOYED_AT,
  freshFacts,
  ScriptedApprovalHandler,
  testKeyMaker,
  testKeyPair,
  testPlan,
} from "../testing";
import { vpnGrant } from "./grants";
import type { VpnLoginFile } from "./login-file";
import type { VpnServices } from "./servers";

type Kind = (typeof GRANTABLE_KINDS)[number];

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  if (process.platform === "win32") return "it mounts the login file at its own path";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) console.warn(`[agents] skipping the login file against real engines: ${reason}`);

const SERVICE = "store";
const DECLARED: ReadonlySet<string> = new Set(REDIS_PROTOCOL_KINDS);

/** A pinned `name:tag@sha256:…` as `name@sha256:…`, the form `docker image inspect` finds. */
const byDigest = (ref: string) => ref.replace(/:[^:@/]+@/, "@");

function docker(args: string[], cwd?: string) {
  const result = spawnSync("docker", args, { cwd, encoding: "utf8", timeout: 600_000 });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

function ok(args: string[], cwd?: string): string {
  const { status, output } = docker(args, cwd);
  if (status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} failed: ${output}`);
  return output;
}

/** Every file under `dir`, as one text. */
function filesUnder(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

interface Engine {
  /** Run with `sh -c` in the service's container by its administrator: the row the login reads. */
  seed: string;
  /** The image whose client the user would have. */
  client: keyof typeof IMAGES;
  /** The client's program, as the process list shows it. */
  program: string;
  /** The printed command with a query that takes a moment, so the process list shows the client. */
  read: (command: string) => string;
  write: (command: string) => string;
  refused: RegExp;
}

/** The printed `mongosh` command with a script of its own for `<query.js>`. */
const mongoScript = (name: string) => (command: string) =>
  command.replace("<query.js>", `/out/${name}.js`);
const MONGO_SCRIPTS = {
  "read.js": 'sleep(1000); print(db.items.findOne({ name: "tea" }).name + "-" + (40 + 2));\n',
  "write.js": 'db.items.insertOne({ name: "cake" });\n',
};
const ITEMS =
  "CREATE TABLE items (id INT PRIMARY KEY, name VARCHAR(20)); INSERT INTO items VALUES (1, 'tea')";

const sql = (flag: string, sleep: string) => ({
  read: (command: string) =>
    `${command} ${flag} "SELECT ${sleep}; SELECT CONCAT(name, '-', 40 + 2) FROM items"`,
  write: (command: string) => `${command} ${flag} "INSERT INTO items VALUES (2, 'cake')"`,
});
const redis = (cli: string, variable: string): Engine => ({
  seed: `REDISCLI_AUTH="$${variable}" ${cli} SET greeting tea-42`,
  client: "redis",
  program: "redis-cli",
  read: (command) => `${command} -r 10 -i 0.1 GET greeting`,
  write: (command) => `${command} SET greeting cake`,
  refused: /NOPERM/,
});

const ENGINES: Record<Kind, Engine> = {
  postgres: {
    seed: `psql -v ON_ERROR_STOP=1 -U app -d app -c "${ITEMS}"`,
    client: "postgres",
    program: "psql",
    ...sql("-c", "pg_sleep(1)"),
    refused: /permission denied for table items/,
  },
  mysql: {
    seed: `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot app -e "${ITEMS}"`,
    client: "mysql",
    program: "mysql",
    ...sql("-e", "SLEEP(1)"),
    refused: /INSERT command denied/,
  },
  mariadb: {
    seed: `MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb -uroot app -e "${ITEMS}"`,
    client: "mariadb",
    program: "mariadb",
    ...sql("-e", "SLEEP(1)"),
    refused: /INSERT command denied/,
  },
  mongodb: {
    seed: `mongosh --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin app --eval 'db.items.insertOne({ name: "tea" })'`,
    client: "mongodb",
    program: "mongosh",
    read: mongoScript("read"),
    write: mongoScript("write"),
    refused: /not authorized on app/,
  },
  valkey: redis("valkey-cli", "VALKEY_PASSWORD"),
  redis: redis("redis-cli", "REDIS_PASSWORD"),
  dragonfly: redis("redis-cli", "DFLY_requirepass"),
};

/** An app of its own whose only service is `kind`, with the device `laptop` on its network. */
async function world(kind: Kind) {
  const engine = ENGINES[kind];
  const spec = serviceSpec(kind);
  const app = `opscrew-login-${randomBytes(3).toString("hex")}`;
  const { network: _none, ...base } = testPlan({ postgres: false, userSecret: false });
  const deployed = {
    ...base,
    app: { ...base.app, name: app },
    services: [
      PlanServiceSchema.parse({
        name: SERVICE,
        kind,
        version: spec.defaultVersion,
        memoryMb: spec.memory.defaultMb,
        options: DECLARED.has(kind) ? { mode: "cache" } : {},
        reason: `The app uses ${spec.title}.`,
        licence: spec.licence.id,
      }),
    ],
    deployment: { lastApplyAt: DEPLOYED_AT },
  };
  const { network, privateKeys } = allocateNetwork(deployed, {}, testKeyMaker("server"));
  const prefix = network.range.split(".").slice(0, 3).join(".");
  const laptop = {
    name: "laptop",
    address: `${prefix}.100`,
    publicKey: testKeyPair("laptop").publicKey,
    addedAt: DEPLOYED_AT,
  };
  const deps = await createTestPhaseDeps({
    approvalHandler: new ScriptedApprovalHandler(() => true),
  });
  await writeArtifact(
    "plan",
    deps.paths.files.plan,
    withNetwork(deployed, { ...network, devices: [laptop] }),
  );
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: "203.0.113.10" },
  }));
  await recordGeneratedEntries(deps, "network", privateKeys);

  // The `grant` step runs for real, as root in a container with this computer's Docker, so the
  // server's own files (`/etc/opscrew`) stay in it. Its image has no `runuser`, which only changes
  // the user here. The network's plan would change the network, so it is only taken as applied.
  const machine = `${app}-machine`;
  const started = docker([
    ...["run", "-d", "--rm", "--init", "--name", machine],
    ...["-v", "/var/run/docker.sock:/var/run/docker.sock", "--entrypoint", "sh"],
    ...[IMAGES.dockerCli.ref, "-c"],
    `printf '#!/bin/sh\\nshift 3\\nexec "$@"\\n' > /usr/local/bin/runuser && chmod 755 /usr/local/bin/runuser && sleep 1800`,
  ]);
  if (started.status !== 0) throw new Error(`the server's container: ${started.output}`);
  const services: VpnServices = {
    remote: async () => ({
      host: "server",
      run: async (command, { input = "", timeoutMs = 60_000 } = {}) => {
        const ran = spawnSync("docker", ["exec", "-i", machine, "sh", "-c", command], {
          input,
          encoding: "utf8",
          timeout: timeoutMs,
        });
        return { exitCode: ran.status ?? 1, stdout: ran.stdout ?? "", stderr: ran.stderr ?? "" };
      },
    }),
    host: {
      inspect: async () =>
        HostFactsSchema.parse(freshFacts({ user: "deploy", privilege: "docker" })) as HostFacts,
      apply: async (remote, plan, options) =>
        plan.steps.some((step) => step.id === "grant")
          ? applyHostPlan(remote, plan, options)
          : { applied: [], skipped: [] },
    },
  };

  const dir = join(deps.paths.root, "server");
  const compose = (...args: string[]) => ["compose", "-p", app, ...args];

  /** Runs the service as the deploy of the present plan does, with the row the login reads. */
  async function deploy(): Promise<void> {
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const { values } = await assembleAppEnv({ plan, ask: async () => ({ skip: true }) });
    const grants =
      (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema))?.grants ?? {};
    const env = serviceEnvSecrets(plan, {
      values: { ...values, services: withGrantHashes(plan, values.services, grants) },
    })[serviceEnvSecret(SERVICE)];
    const rendered = parse(renderCompose(plan).content);
    const own = rendered.services[SERVICE];
    delete own.depends_on;
    delete own.ports;
    // The app server's private address, which the service is published on, is the container's.
    own.networks = { device: { ipv4_address: `${prefix}.1` } };
    // Its data in a volume that goes with the container, not in /srv/data.
    own.volumes = ((own.volumes ?? []) as string[]).map((volume) =>
      volume.replace(/^\/srv\/data\/[^:]+:/, ""),
    );
    const subnet = { subnet: network.range, gateway: `${prefix}.254` };
    const files = new Map([
      [
        "compose.yaml",
        stringify({
          services: { [SERVICE]: own },
          networks: { device: { ipam: { config: [subnet] } } },
          ...(rendered.configs === undefined ? {} : { configs: rendered.configs }),
        }),
      ],
      [`${SERVICE}.env`, env ?? ""],
    ]);
    for (const { path, content } of renderRuntimeFiles(plan)) {
      const name = path.replace(/^opscrew\/runtime\//, "");
      if (name.startsWith("services/")) files.set(name, content);
    }
    for (const [name, content] of files) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    const up = docker(compose("up", "-d", "--wait", "--wait-timeout", "300"), dir);
    if (up.status !== 0) {
      throw new Error(`${kind}: ${up.output}\n${docker(compose("logs"), dir).output}`);
    }
    ok(compose("exec", "-T", SERVICE, "sh", "-c", engine.seed), dir);
  }

  /**
   * `line` with sh in a container of the engine's client, as this user, with every process's
   * arguments kept: `password` is in none of them, nor in what the client printed or left.
   */
  function onDevice(name: string, line: string, file: string, password: string) {
    const out = join(deps.paths.root, `out-${name}`);
    mkdirSync(join(out, "home"), { recursive: true });
    // The user's own option file, for a database of theirs.
    writeFileSync(
      join(out, "home", ".my.cnf"),
      "[client]\nhost=192.0.2.1\nport=3307\nuser=me\npassword=mine\n",
      { mode: 0o600 },
    );
    for (const [script, text] of Object.entries(MONGO_SCRIPTS)) {
      writeFileSync(join(out, script), text);
    }
    const watch =
      "while [ ! -e /out/done ]; do cat /proc/[0-9]*/cmdline; echo; sleep 0.1; done > /out/seen 2>/dev/null &";
    const args = [
      ...["run", "--rm", "--network", `${app}_device`],
      ...["--user", `${process.getuid?.()}:${process.getgid?.()}`, "-e", "HOME=/out/home"],
      ...["-v", `${dirname(file)}:${dirname(file)}:ro`, "-v", `${out}:/out`],
      ...["--entrypoint", "sh", IMAGES[engine.client].ref, "-c"],
      `${watch}\n${line}\nstatus=$?; touch /out/done; wait; exit $status`,
    ];
    const ran = docker(args);
    const seen = readFileSync(join(out, "seen"), "utf8").replaceAll("\0", " ");
    // `includes`, so a failure never prints the password.
    for (const [where, text] of Object.entries({
      "the command": args.join(" "),
      "a process's arguments": seen,
      "the output": ran.output,
      "a file the client left": filesUnder(out),
    })) {
      expect(text.includes(password), `${name}: the password in ${where}`).toBe(false);
    }
    return { ...ran, seen };
  }

  /** Neither the service's log nor anything OpsCrew showed has the password. */
  function expectNotShown(password: string): void {
    const logs = ok(compose("logs", "--no-color"), dir);
    expect(logs.includes(password), "the password in the service's log").toBe(false);
    const shown = `${deps.reporter.text()}${JSON.stringify(deps.audit.entries)}`;
    expect(shown.includes(password), "the password in what OpsCrew showed").toBe(false);
  }

  const remove = () => {
    docker(compose("down", "-v", "--remove-orphans"), dir);
    docker(["rm", "-f", machine]);
  };
  return { deps, services, prefix, deploy, onDevice, expectNotShown, remove };
}

describe.skipIf(reason !== undefined)("the login file against real engines", () => {
  const hadImages = new Map<string, boolean>();
  const worlds: Awaited<ReturnType<typeof world>>[] = [];

  async function started(kind: Kind) {
    for (const image of [serviceSpec(kind).image, ENGINES[kind].client, "dockerCli"] as const) {
      const { ref } = IMAGES[image];
      if (hadImages.has(ref)) continue;
      hadImages.set(ref, docker(["image", "inspect", byDigest(ref)]).status === 0);
    }
    const w = await world(kind);
    worlds.push(w);
    return w;
  }

  afterEach(() => {
    for (const w of worlds.splice(0)) {
      w.remove();
      rmSync(w.deps.paths.root, { recursive: true, force: true });
    }
  }, 120_000);

  afterAll(() => {
    for (const [ref, had] of hadImages) if (!had) docker(["image", "rm", byDigest(ref)]);
  }, 300_000);

  it.each(Object.entries(ENGINES) as [Kind, Engine][])(
    "%s: the printed command reads, can't write and shows no password",
    async (kind, engine) => {
      const w = await started(kind);
      // A database is there when its login is made; a cache starts with the login declared.
      if (!DECLARED.has(kind)) await w.deploy();
      const result = await vpnGrant(w.deps, "laptop", SERVICE, {
        loginFile: true,
        services: w.services,
      });
      if (DECLARED.has(kind)) await w.deploy();

      expect(result.address).toBe(`${w.prefix}.1`);
      const { file, command } = result.loginFile as VpnLoginFile;
      const { password } = result.connection;
      expect(readFileSync(file, "utf8").includes(password)).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);

      const read = w.onDevice("read", engine.read(command), file, password);
      expect(read.output).toContain("tea-42");
      expect(read.status, read.output).toBe(0);
      expect(read.seen).toContain(engine.program);

      const write = w.onDevice("write", engine.write(command), file, password);
      expect(write.output).toMatch(engine.refused);
      // redis-cli answers an error with exit code 0.
      if (!DECLARED.has(kind)) expect(write.status).not.toBe(0);
      const again = w.onDevice("again", engine.read(command), file, password);
      expect(again.output).toContain("tea-42");
      w.expectNotShown(password);
    },
    600_000,
  );

  it("valkey: a login that goes from full to read-only gives a file that never writes", async () => {
    const { read, write, refused } = ENGINES.valkey;
    const w = await started("valkey");
    const full = await vpnGrant(w.deps, "laptop", SERVICE, {
      full: true,
      yesFullAccess: true,
      services: w.services,
    });
    await w.deploy();

    const result = await vpnGrant(w.deps, "laptop", SERVICE, {
      loginFile: true,
      services: w.services,
    });
    const { file, command } = result.loginFile as VpnLoginFile;
    const { password } = result.connection;
    expect(password === full.connection.password, "the full login's password").toBe(false);
    // The server still has the full login: the file's password doesn't sign in at all.
    const early = w.onDevice("early", write(command), file, password);
    expect(early.output).toMatch(/WRONGPASS/);
    expect(early.output).not.toMatch(/^OK$/m);

    await w.deploy();
    expect(w.onDevice("read", read(command), file, password).output).toContain("tea-42");
    expect(w.onDevice("write", write(command), file, password).output).toMatch(refused);
    // And the full login's password is no longer the login's.
    const old = join(dirname(file), "old.login");
    writeFileSync(old, `${full.connection.password}\n`, { mode: 0o600 });
    const before = write(command.replace(file, old));
    expect(w.onDevice("old", before, old, full.connection.password).output).toMatch(/WRONGPASS/);
    w.expectNotShown(password);
  }, 600_000);
});
