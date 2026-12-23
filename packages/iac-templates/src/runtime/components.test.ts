// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose and shell syntax in expected contents, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppBuild, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { serviceSpec } from "../catalog";
import {
  GARAGE_STORAGE,
  garageStoragePlan,
  type ServiceEntry,
  withServices,
} from "../catalog/__fixtures__/plans";
import { IMAGES } from "../pins";
import {
  localhostPlan,
  plainPhp,
  withBuild,
  withFiles,
  withSqlite,
} from "../workflow/__fixtures__/plans";
import { renderServices } from "./components";
import {
  CRON_ROUTE_MEMORY_MB,
  hostSettingsServices,
  renderCompose,
  renderRuntimeFiles,
  serverDataFolder,
  sqliteVolumeOwner,
} from "./index";

type Service = Record<string, unknown> & {
  mem_limit?: string;
  memswap_limit?: string;
  volumes?: string[];
  healthcheck?: Record<string, unknown>;
  environment?: Record<string, string>;
  labels?: Record<string, string>;
  command?: string[];
};

/**
 * How a worker's command that a shell must read starts: its script, with `exec` where exec can
 * run it. The same table as `@opscrew/provider-aws`'s ECS worker tests, which must give the same
 * results (#87).
 */
const SHELL_STARTS: ReadonlyArray<readonly [command: string, script: string]> = [
  ["node a.js > out", "exec node a.js > out"],
  ["node worker.js 2>&1", "exec node worker.js 2>&1"],
  ["node a.js < in", "exec node a.js < in"],
  ["node `which a`", "exec node `which a`"],
  ["node 'a b.js'", "exec node 'a b.js'"],
  ['node "a b.js"', 'exec node "a b.js"'],
  ["node *.js", "exec node *.js"],
  ["node ~/a.js", "exec node ~/a.js"],
  ["rq worker $QUEUES", "exec rq worker $QUEUES"],
  // Leading assignments go before exec, which passes them to the command.
  ["NODE_ENV=production node a.js", "NODE_ENV=production exec node a.js"],
  ["FOO=1 BAR=x celery -A shop worker", "FOO=1 BAR=x exec celery -A shop worker"],
  // A chain or a pipeline: exec would end it at its first command.
  ["node a.js && node b.js", "node a.js && node b.js"],
  ["cd app && node worker.js", "cd app && node worker.js"],
  ["node a.js || true", "node a.js || true"],
  ["node a.js; node b.js", "node a.js; node b.js"],
  ["node a.js | tee out", "node a.js | tee out"],
  // A shell's own builtins and keywords, which exec can't run.
  ["exec node a.js", "exec node a.js"],
  ["cd app", "cd app"],
  [". ./env.sh", ". ./env.sh"],
  ["source env.sh", "source env.sh"],
  ["export A=1", "export A=1"],
  ["ulimit -n 4096", "ulimit -n 4096"],
  ["set -e", "set -e"],
  ["trap exit TERM", "trap exit TERM"],
  ["eval node", "eval node"],
  ["if", "if"],
  ["for", "for"],
  ["while", "while"],
  ["case", "case"],
  ["A=1 cd app", "A=1 cd app"],
  // A subshell: `exec (` is a syntax error in dash, bash and ash.
  ["(node cmd)", "(node cmd)"],
  ["( node cmd )", "( node cmd )"],
  ["A=1 (node cmd)", "A=1 (node cmd)"],
  // An assignment whose value a shell must read: left as it is.
  ['A="x y" node a.js', 'A="x y" node a.js'],
];

/** `plan` with `app.build` for `builder`, `probe` and `memoryMb`, and these processes. */
function withApp(
  plan: DeployPlan,
  o: {
    builder?: AppBuild["builder"];
    probe?: AppBuild["probe"];
    memoryMb?: number;
    workers?: Record<string, unknown>[];
    cron?: Record<string, unknown>[];
  },
): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      ...(o.memoryMb === undefined ? {} : { memoryMb: o.memoryMb }),
      ...(o.builder === undefined
        ? {}
        : {
            build: {
              builder: o.builder,
              chosen: "auto",
              reason: "test",
              runtime: { language: "node", version: "24" },
              probe: o.probe ?? "node",
            },
          }),
    },
    processes: { workers: o.workers ?? [], cron: o.cron ?? [] },
  });
}

/** The app with a worker, cron, MySQL and RabbitMQ (the acceptance snapshot). */
const FULL = withApp(withServices([{ kind: "mysql" }, { kind: "rabbitmq" }]), {
  builder: "generated-dockerfile",
  memoryMb: 768,
  workers: [{ name: "worker", command: "node worker.js", source: "library", count: 2 }],
  cron: [
    { name: "cleanup", schedule: "*/15 * * * *", command: "node scripts/cleanup.js" },
    { name: "report", schedule: "0 * * * *", route: "/api/cron/report?full=1" },
  ],
});

function services(plan: DeployPlan): Record<string, Service> {
  return parse(renderCompose(plan).content).services;
}

describe("the services on a server", () => {
  it("renders an app with a worker, cron, MySQL and RabbitMQ (snapshot)", () => {
    const compose = renderCompose(FULL);
    expect(Object.keys(parse(compose.content).services)).toEqual([
      "app",
      "app-proxy",
      "worker",
      "cron",
      "mysql",
      "rabbitmq",
    ]);
    expect(compose.content).toMatchSnapshot();
    const files = renderRuntimeFiles(FULL);
    expect(files.map((file) => file.path)).toEqual([
      "opscrew/runtime/services/mysql/my.cnf",
      "opscrew/runtime/services/rabbitmq/rabbitmq.conf",
      "opscrew/runtime/crontab",
      "opscrew/runtime/edge/compose.yaml",
    ]);
    // The edge's file has its own tests and snapshots (src/edge).
    for (const file of files.filter((f) => !f.path.startsWith("opscrew/runtime/edge/"))) {
      expect(file.kind).toBe("runtime");
      expect(file.content).toMatchSnapshot(file.path);
    }
  });

  it("gives every service a memory limit, its health check, the internal network and no ports", () => {
    const plan = withServices(
      [
        { kind: "postgres" },
        { kind: "valkey", options: { mode: "queue" } },
        { kind: "mysql", memoryMb: 640 },
        { kind: "mariadb" },
        { kind: "mongodb" },
        { kind: "rabbitmq" },
        { kind: "nats" },
        { kind: "kafka" },
        { kind: "redpanda" },
        { kind: "garage" },
        { kind: "opensearch" },
        { kind: "elasticsearch" },
        { kind: "meilisearch" },
        { kind: "typesense" },
        { kind: "clickhouse" },
        { kind: "neo4j" },
      ],
      { storage: GARAGE_STORAGE },
    );
    const all = services(plan);
    for (const service of plan.services) {
      const rendered = all[service.name] as Service;
      expect(rendered.image).toBe(IMAGES[serviceSpec(service.kind).image].ref);
      expect(rendered.mem_limit).toBe(`${service.memoryMb}m`);
      expect(rendered.memswap_limit).toBe(rendered.mem_limit);
      expect(rendered.restart).toBe("unless-stopped");
      expect(rendered.networks).toEqual(["internal"]);
      expect(rendered.ports).toBeUndefined();
      expect(rendered.healthcheck).toMatchObject({ interval: "10s", retries: 6 });
      expect(rendered.security_opt).toEqual(["no-new-privileges:true"]);
    }
    expect(all.mysql?.mem_limit).toBe("640m");
    expect(all.app?.depends_on).toEqual(
      Object.fromEntries(plan.services.map((s) => [s.name, { condition: "service_healthy" }])),
    );
  });

  it("gives MySQL a longer first start on this computer only (#379)", () => {
    const server = withServices([{ kind: "mysql" }, { kind: "mariadb", name: "maria" }]);
    const local = DeployPlanSchema.parse({ ...server, target: localhostPlan().target });
    expect(services(server).mysql?.healthcheck?.start_period).toBe("60s");
    expect(services(local).mysql?.healthcheck).toEqual({
      ...services(server).mysql?.healthcheck,
      start_period: "180s",
    });
    expect(services(local).maria?.healthcheck).toEqual(services(server).maria?.healthcheck);
  });

  it("keeps the data under /srv/data/<app>/<service>, or in a volume for images that run as their own user", () => {
    const all = services(
      withServices([{ kind: "mysql" }, { kind: "mongodb" }, { kind: "kafka" }, { kind: "garage" }]),
    );
    expect(all.mysql?.volumes?.[0]).toBe("/srv/data/shop/mysql:/var/lib/mysql");
    expect(all.mongodb?.volumes).toEqual([
      "/srv/data/shop/mongodb/db:/data/db",
      "/srv/data/shop/mongodb/configdb:/data/configdb",
    ]);
    expect(all.garage?.volumes?.[0]).toBe("/srv/data/shop/garage:/var/lib/garage");
    // With the folders its image also declares as volumes: none is left anonymous.
    expect(all.kafka?.volumes).toEqual([
      "kafka_data:/var/lib/kafka/data",
      "kafka_secrets:/etc/kafka/secrets",
      "kafka_config:/mnt/shared/config",
    ]);
    const doc = parse(renderCompose(withServices([{ kind: "kafka" }])).content);
    expect(Object.keys(doc.volumes)).toEqual([
      "kamal-proxy-config",
      "kafka_data",
      "kafka_secrets",
      "kafka_config",
    ]);
  });

  it("keeps the data of Garage on the storage server in its volume <service>_data, never under /srv/data (076)", () => {
    for (const plan of [garageStoragePlan(), garageStoragePlan({ dir: "/mnt/files" })]) {
      const rendered = renderServices(plan, { kind: "server" }, "files");
      expect(rendered.volumes).toEqual(["bucket_data"]);
      expect((rendered.services.bucket as Service).volumes?.[0]).toBe(
        "bucket_data:/var/lib/garage",
      );
    }
  });

  const rehearsal = "a1".repeat(32);
  it.each([
    [rehearsal, `/srv/data/shop/db.pgvector-17-${rehearsal}`],
    [`private-${rehearsal}`, `/srv/data/.opscrew-rebuild.shop.db/live-${rehearsal}`],
  ])("binds PostgreSQL generation %s without creating missing paths", (generation, folder) => {
    const deployment = { postgresDataGenerations: { db: generation } };
    const db: ServiceEntry = {
      kind: "postgres",
      version: "17",
      options: { logins: "separate", extensions: ["vector"] },
    };
    const plan = withServices([db], { deployment });
    expect(services(plan).db?.volumes).toEqual([
      {
        type: "bind",
        source: folder,
        target: "/var/lib/postgresql/data",
        bind: { create_host_path: false },
      },
      {
        type: "bind",
        source: `${folder}/PG_VERSION`,
        target: "/run/opscrew-migrated-pg-version",
        read_only: true,
        bind: { create_host_path: false },
      },
    ]);
    expect(services(withServices([db])).db?.volumes).toEqual([
      "/srv/data/shop/db:/var/lib/postgresql/data",
    ]);
    // The folder the data is in on a server, which the agents' commands name.
    expect(serverDataFolder(plan, "db")).toBe(folder);
    expect(serverDataFolder(withServices([db]), "db")).toBe("/srv/data/shop/db");
    expect(() => withServices([{ kind: "postgres" }], { deployment })).toThrow();
    expect(() =>
      withServices([db], { deployment: { postgresDataGenerations: { db: "../../other" } } }),
    ).toThrow();
  });

  it("reads a service's settings and secrets from its env file", () => {
    const all = services(withServices([{ kind: "mysql" }, { kind: "nats" }, { kind: "kafka" }]));
    for (const name of ["mysql", "nats", "kafka"]) {
      expect(all[name]?.env_file, name).toEqual([`${name}.env`]);
      expect(all[name]?.environment, name).toBeUndefined();
    }
  });

  it("lets Garage make the app's key and bucket itself when it starts, from its env file", () => {
    const all = services(withServices([{ kind: "garage" }], { storage: GARAGE_STORAGE }));
    expect(all.garage?.command).toEqual(["/garage", "server", "--single-node", "--default-bucket"]);
    expect(all.garage?.env_file).toEqual(["garage.env"]);
  });

  it("mounts each settings file read-only from opscrew/runtime/services/<name>/, recreating the service when it changes", () => {
    const small = services(withServices([{ kind: "mysql" }, { kind: "nats" }, { kind: "garage" }]));
    expect(small.mysql?.volumes?.[1]).toBe(
      "./services/mysql/my.cnf:/etc/mysql/conf.d/opscrew.cnf:ro",
    );
    expect(small.nats?.volumes?.[1]).toBe(
      "./services/nats/nats.conf:/etc/nats/nats-server.conf:ro",
    );
    expect(small.garage?.volumes?.[1]).toBe("./services/garage/garage.toml:/etc/garage.toml:ro");
    const label = (all: Record<string, Service>) =>
      all.mysql?.labels?.["dev.opscrew.config-sha256"];
    const larger = services(withServices([{ kind: "mysql", memoryMb: 1024 }]));
    expect(label(small)).toMatch(/^[0-9a-f]{64}$/);
    expect(label(larger)).not.toBe(label(small));
    expect(label(services(withServices([{ kind: "mysql" }])))).toBe(label(small));
  });

  it("sets RabbitMQ's hostname and runs MongoDB with its keyFile when it is a replica set", () => {
    const all = services(
      withServices([{ kind: "rabbitmq" }, { kind: "mongodb", options: { replicaSet: true } }]),
    );
    expect(all.rabbitmq?.hostname).toBe("rabbitmq");
    // `$` would be Compose's: the script has none.
    expect(all.mongodb?.command).toEqual([
      "bash",
      "-c",
      expect.stringContaining("--replSet rs0 --keyFile /data/configdb/keyfile"),
    ]);
  });

  it("waits for Neo4j's clean stop, which takes longer than Compose's 10 seconds", () => {
    const all = services(withServices([{ kind: "neo4j" }, { kind: "mysql" }]));
    expect(all.neo4j?.stop_grace_period).toBe("60s");
    expect(all.mysql?.stop_grace_period).toBeUndefined();
  });

  it("refuses a version OpsCrew does not pin", () => {
    expect(() => renderCompose(withServices([{ kind: "mysql", version: "9.7" }]))).toThrow(
      "asks for MySQL 9.7",
    );
  });

  it("leaves out a service the plan turned off", () => {
    const all = services(withServices([{ kind: "mysql", enabled: false }]));
    expect(all.mysql).toBeUndefined();
    expect(all.app?.depends_on).toBeUndefined();
    expect(
      renderRuntimeFiles(withServices([{ kind: "mysql", enabled: false }])).map((f) => f.path),
    ).toEqual(["opscrew/runtime/edge/compose.yaml"]);
  });
});

describe("the logins of Kafka, Redpanda and OpenSearch", () => {
  const LOGINS = withServices([
    { kind: "kafka", options: { login: true } },
    { kind: "redpanda", options: { login: true } },
    { kind: "opensearch" },
  ]);
  const NAMES = ["kafka", "redpanda", "opensearch"];

  it("each start with the login, its password only in the service's env file (snapshot)", () => {
    // A secret in a rendered file throws: the renderer resolves none.
    const compose = renderCompose(LOGINS).content;
    expect(compose).toMatchSnapshot();
    const all = services(LOGINS);
    for (const name of NAMES) {
      expect(all[name]?.env_file, name).toEqual([`${name}.env`]);
      expect(all[name]?.environment, name).toBeUndefined();
    }
    // Each from the container's own copy of its password, written from its env at its first start.
    expect(all.kafka?.command).toEqual([
      "sh",
      "-c",
      expect.stringContaining('"SCRAM-SHA-512=[password=$$(cat /tmp/opscrew-password)]"'),
    ]);
    expect(all.kafka?.command?.[2]).toContain(
      'printf %s "$$SASL_PASSWORD" > /tmp/opscrew-password',
    );
    expect(all.redpanda?.entrypoint).toEqual(["sh", "-c"]);
    expect(all.redpanda?.command?.[0]).toContain('rpk security user create app -p "$$RPK_PASS"');
    expect(all.opensearch?.command?.[2]).toContain("hash.sh -env OPENSEARCH_PASSWORD");
    expect(all.opensearch?.healthcheck?.test).toEqual([
      "CMD-SHELL",
      expect.stringContaining('"$$(cat /tmp/opscrew-password)" | curl -fsS -K - '),
    ]);
  });

  it("leave every `$` of their commands and health checks to the container's shell", () => {
    const all = services(LOGINS);
    for (const name of NAMES) {
      const service = all[name] as Service & { healthcheck: { test: string[] } };
      const words = [...(service.command ?? []), ...service.healthcheck.test];
      expect(words.join("\n").replaceAll("$$", ""), name).not.toContain("$");
      expect(words.join("\n"), name).toContain("$$");
    }
  });

  it("render Kafka and Redpanda without a login as before, from their env file", () => {
    const all = services(withServices([{ kind: "kafka" }, { kind: "redpanda" }]));
    expect(all.kafka?.command).toBeUndefined();
    expect(all.redpanda?.entrypoint).toBeUndefined();
    expect(all.kafka?.env_file).toEqual(["kafka.env"]);
    expect(all.kafka?.healthcheck?.test).toEqual([
      "CMD-SHELL",
      "KAFKA_HEAP_OPTS=-Xmx64m /opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server localhost:9092 > /dev/null",
    ]);
    expect(all.redpanda?.command).toEqual([
      "redpanda",
      "start",
      "--smp",
      "1",
      "--memory",
      "1024M",
      "--reserve-memory",
      "0M",
      "--overprovisioned",
      "--kafka-addr",
      "0.0.0.0:9092",
      "--advertise-kafka-addr",
      "redpanda:9092",
    ]);
    expect(all.redpanda?.env_file).toEqual(["redpanda.env"]);
    expect(all.redpanda?.healthcheck?.test).toEqual([
      "CMD",
      "curl",
      "-fsS",
      "http://localhost:9644/v1/status/ready",
    ]);
  });
});

describe("the search engines' host setting", () => {
  const plan = (provider: "hetzner" | "own" = "hetzner") =>
    withServices(
      [{ kind: "opensearch" }, { kind: "elasticsearch" }, { kind: "meilisearch" }],
      {},
      { provider },
    );

  it("is raised on a cloud server by one privileged one-shot container per app, which every engine that needs it waits for (snapshot)", () => {
    const compose = renderCompose(plan());
    expect(compose.content).toMatchSnapshot();
    const all = services(plan());
    expect(Object.keys(all)).toEqual([
      "app",
      "app-proxy",
      "sysctl",
      "opensearch",
      "elasticsearch",
      "meilisearch",
    ]);
    const sysctl = all.sysctl as Service;
    expect(sysctl).toMatchObject({
      image: IMAGES.caddy.ref,
      privileged: true,
      network_mode: "none",
      read_only: true,
      mem_limit: "16m",
      security_opt: ["no-new-privileges:true"],
    });
    expect(sysctl.networks).toBeUndefined();
    expect(sysctl.restart).toBeUndefined();
    // Only that one setting, also in the host's /etc/sysctl.d so a restart keeps it.
    expect(sysctl.command).toEqual([
      "sh",
      "-c",
      [
        "set -e",
        "echo '# Managed by OpsCrew: kernel settings the services of its apps need.' > /etc/sysctl.d/90-opscrew.conf.tmp",
        'v=$$(sysctl -n vm.max_map_count); if [ "$$v" -lt 262144 ]; then v=262144; sysctl -w vm.max_map_count=$$v; fi; echo "vm.max_map_count = $$v" >> /etc/sysctl.d/90-opscrew.conf.tmp',
        "mv /etc/sysctl.d/90-opscrew.conf.tmp /etc/sysctl.d/90-opscrew.conf",
      ].join("; "),
    ]);
    expect(sysctl.volumes).toEqual(["/etc/sysctl.d:/etc/sysctl.d"]);
    // The engine itself gets the open-file limit it needs.
    expect(all.opensearch?.ulimits).toEqual({ nofile: { soft: 65536, hard: 65536 } });
    expect(all.meilisearch?.ulimits).toBeUndefined();
    expect(all.elasticsearch?.ulimits).toEqual({ nofile: { soft: 65536, hard: 65536 } });
    for (const engine of ["opensearch", "elasticsearch"]) {
      expect(all[engine]?.depends_on, engine).toEqual({
        sysctl: { condition: "service_completed_successfully" },
      });
    }
    expect(all.meilisearch?.depends_on).toBeUndefined();
    // The app waits for the engines, not for the one-shot container.
    expect(all.app?.depends_on).toEqual({
      opensearch: { condition: "service_healthy" },
      elasticsearch: { condition: "service_healthy" },
      meilisearch: { condition: "service_healthy" },
    });
    expect(hostSettingsServices(plan())).toEqual(["sysctl"]);
  });

  it.skipIf(spawnSync("sh", ["-c", "true"]).error !== undefined)(
    "keeps the higher of the wanted and the kernel's value, live and in the file (real shell)",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-sysctl-"));
      try {
        const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "_", dir], {
          encoding: "utf8",
        }).stdout.trim();
        const [, , command] = (services(plan()).sysctl?.command ?? []) as string[];
        const script = (command ?? "").replaceAll("$$", "$").replaceAll("/etc/sysctl.d", root);
        // The kernel's value lives in the file `live`.
        const stub = `sysctl() { if [ "$1" = -n ]; then cat "${root}/live"; else echo "\${2#*=}" > "${root}/live"; fi; }`;
        const run = (live: string) => {
          writeFileSync(join(dir, "live"), `${live}\n`);
          const result = spawnSync("sh", ["-c", `${stub}\n${script}`], { encoding: "utf8" });
          expect(result.status, result.stderr).toBe(0);
          return {
            live: readFileSync(join(dir, "live"), "utf8").trim(),
            file: readFileSync(join(dir, "90-opscrew.conf"), "utf8"),
          };
        };
        expect(run("65530")).toEqual({
          live: "262144",
          file: "# Managed by OpsCrew: kernel settings the services of its apps need.\nvm.max_map_count = 262144\n",
        });
        expect(run("1048576")).toEqual({
          live: "1048576",
          file: "# Managed by OpsCrew: kernel settings the services of its apps need.\nvm.max_map_count = 1048576\n",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("is left to the host plan on a server the user owns", () => {
    const all = services(plan("own"));
    expect(all.sysctl).toBeUndefined();
    expect(all.opensearch?.depends_on).toBeUndefined();
    expect(hostSettingsServices(plan("own"))).toEqual([]);
  });

  it("is left out with the engine turned off", () => {
    const off = withServices([{ kind: "elasticsearch", enabled: false }]);
    expect(services(off).sysctl).toBeUndefined();
    expect(hostSettingsServices(off)).toEqual([]);
  });
});

describe("the web service", () => {
  it("gets its memory limit from app.memoryMb, as does the release command", () => {
    const base = withServices([]);
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, memoryMb: 1024, releaseCommand: "npm run migrate" },
    });
    const all = services(plan);
    expect(all.app?.mem_limit).toBe("1024m");
    expect(all.app?.memswap_limit).toBe("1024m");
    expect(all.release?.mem_limit).toBe("1024m");
    expect(services(withServices([])).app?.mem_limit).toBe("512m");
  });
});

describe("the workers", () => {
  const plan = withApp(withServices([{ kind: "postgres" }]), {
    builder: "generated-dockerfile",
    workers: [
      {
        name: "worker",
        command: "celery -A app worker",
        source: "library",
        count: 3,
        memoryMb: 384,
        stopGraceSeconds: 45,
      },
      { name: "beat", command: "celery -A app beat", source: "library", single: true },
      { name: "mailer", command: "node mailer.js", source: "user", enabled: false },
    ],
  });
  const all = services(plan);

  it("run one service each from the app's image, with no port, health check or capability", () => {
    expect(all.worker?.image).toBe(all.app?.image);
    expect(all.worker?.env_file).toEqual(["app.env"]);
    expect(all.worker?.ports).toBeUndefined();
    expect(all.worker?.healthcheck).toEqual({ disable: true });
    expect(all.worker?.cap_drop).toEqual(["ALL"]);
    expect(all.worker?.networks).toEqual(["internal"]);
    expect(all.worker?.restart).toBe("unless-stopped");
    expect(all.worker?.depends_on).toEqual({ db: { condition: "service_healthy" } });
    expect(all.mailer).toBeUndefined();
  });

  it("get their count, grace period and memory limit from the plan", () => {
    expect(all.worker?.deploy).toEqual({ replicas: 3 });
    expect(all.worker?.stop_grace_period).toBe("45s");
    expect(all.worker?.mem_limit).toBe("384m");
    expect(all.worker?.memswap_limit).toBe("384m");
    expect(all.beat?.deploy).toEqual({ replicas: 1 });
    expect(all.beat?.stop_grace_period).toBe("30s");
    expect(all.beat?.mem_limit).toBe("256m");
  });

  it("start with exec, so the command is PID 1 and gets SIGTERM; `$` is left for the shell", () => {
    const dollar = services(
      withApp(withServices([]), {
        workers: [{ name: "worker", command: "rq worker $QUEUES", source: "user" }],
      }),
    );
    expect(dollar.worker?.command).toEqual(["sh", "-c", "exec rq worker $$QUEUES"]);
  });

  it("start in exec form without a shell when the command is plain words, so the image's ENTRYPOINT gets it", () => {
    const plain = services(
      withApp(withServices([]), {
        builder: "own-dockerfile",
        workers: [{ name: "queue", command: "php artisan queue:work --tries=3", source: "user" }],
      }),
    );
    expect(plain.queue?.command).toEqual(["php", "artisan", "queue:work", "--tries=3"]);
    for (const [command, script] of SHELL_STARTS) {
      const rendered = services(
        withApp(withServices([]), {
          builder: "own-dockerfile",
          workers: [{ name: "worker", command, source: "user" }],
        }),
      );
      // Compose reads `$` itself, so the file doubles it for the shell.
      const literal = script.replace(/\$/g, () => "$$");
      expect(rendered.worker?.command, command).toEqual(["sh", "-c", literal]);
    }
  });

  it("start a chain, a builtin or a shell assignment without exec under every builder", () => {
    for (const builder of ["railpack", "buildpacks"] as const) {
      for (const [command, script] of SHELL_STARTS) {
        const rendered = services(
          withApp(withServices([]), {
            builder,
            workers: [{ name: "worker", command, source: "user" }],
          }),
        );
        expect(rendered.worker?.command, `${builder}: ${command}`).toEqual([
          script.replace(/\$/g, () => "$$"),
        ]);
      }
    }
  });

  it("start the way each builder's image needs (snapshot)", () => {
    const forms = Object.fromEntries(
      (["generated-dockerfile", "own-dockerfile", "buildpacks", "railpack"] as const).map(
        (builder) => {
          const rendered = services(
            withApp(withServices([]), {
              builder,
              workers: [
                { name: "worker", command: "node worker.js", source: "procfile" },
                { name: "queue", command: "node queue.js", source: "library" },
              ],
              cron: [{ name: "cleanup", schedule: "@daily", command: "node cleanup.js" }],
            }),
          );
          const start = (s: Service | undefined) => ({
            entrypoint: s?.entrypoint,
            command: s?.command,
          });
          return [
            builder,
            {
              worker: start(rendered.worker),
              queue: start(rendered.queue),
              cron: start(rendered.cron),
            },
          ];
        },
      ),
    );
    // A Procfile worker too: its name need not be its Procfile type (design normalises names).
    expect(forms.buildpacks).toEqual({
      worker: { entrypoint: ["/cnb/lifecycle/launcher"], command: ["exec node worker.js"] },
      queue: { entrypoint: ["/cnb/lifecycle/launcher"], command: ["exec node queue.js"] },
      cron: {
        entrypoint: ["/cnb/lifecycle/launcher", "--"],
        command: ["supercronic", "/etc/opscrew/crontab"],
      },
    });
    expect(forms.railpack?.queue).toEqual({
      entrypoint: undefined,
      command: ["exec node queue.js"],
    });
    expect(forms.railpack?.cron.command).toEqual(["exec supercronic /etc/opscrew/crontab"]);
    expect(forms["own-dockerfile"]?.worker.command).toEqual(["node", "worker.js"]);
    expect(forms["generated-dockerfile"]?.worker.command).toEqual(["node", "worker.js"]);
    expect(forms).toMatchSnapshot();
  });
});

describe("cron", () => {
  it("runs as one cron service of the app's image with the crontab mounted read-only", () => {
    const cron = services(FULL).cron;
    expect(cron?.command).toEqual(["supercronic", "/etc/opscrew/crontab"]);
    expect(cron?.volumes).toEqual(["./crontab:/etc/opscrew/crontab:ro"]);
    expect(cron?.env_file).toEqual(["app.env"]);
    expect(cron?.healthcheck).toEqual({ disable: true });
    expect(cron?.stop_grace_period).toBe("10s");
    // Its jobs run the app's code.
    expect(cron?.mem_limit).toBe("768m");
    expect(cron?.deploy).toBeUndefined();
  });

  it("has a small limit when its jobs only call the app's routes", () => {
    const route = { name: "report", schedule: "@hourly", route: "/api/report" };
    const limit = (cron: Record<string, unknown>[]) =>
      services(withApp(withServices([]), { builder: "railpack", memoryMb: 768, cron })).cron
        ?.mem_limit;
    expect(limit([route])).toBe(`${CRON_ROUTE_MEMORY_MB}m`);
    expect(limit([route, { name: "cleanup", schedule: "@daily", command: "node c.js" }])).toBe(
      "768m",
    );
    // A disabled command job runs nothing.
    const off = { name: "cleanup", schedule: "@daily", command: "node c.js", enabled: false };
    expect(limit([route, off])).toBe(`${CRON_ROUTE_MEMORY_MB}m`);
  });

  it("is recreated when its crontab changes: supercronic reads it only when it starts", () => {
    const label = (schedule: string) =>
      services(
        withApp(withServices([]), {
          cron: [{ name: "cleanup", schedule, command: "node cleanup.js" }],
        }),
      ).cron?.labels?.["dev.opscrew.config-sha256"];
    expect(label("@daily")).toMatch(/^[0-9a-f]{64}$/);
    expect(label("@hourly")).not.toBe(label("@daily"));
    expect(label("@daily")).toBe(label("@daily"));
  });

  it("schedules every enabled job in UTC", () => {
    const crontab = renderRuntimeFiles(FULL).find((f) => f.path === "opscrew/runtime/crontab");
    const lines = crontab?.content.split("\n") ?? [];
    expect(lines).toContain("CRON_TZ=UTC");
    expect(lines).toContain("*/15 * * * * node scripts/cleanup.js");
  });

  it("calls a route with the CRON_SECRET bearer token through the image's probe tool", () => {
    const call = (probe: AppBuild["probe"]) => {
      const plan = withApp(withServices([]), {
        builder: "railpack",
        probe,
        cron: [{ name: "report", schedule: "0 * * * *", route: "/api/cron/report?full=1" }],
      });
      const content = renderRuntimeFiles(plan)[0]?.content ?? "";
      return content.split("\n").find((line) => line.startsWith("0 * * * * ")) ?? "";
    };
    expect(call("node")).toBe(
      `0 * * * * node -e "fetch('http://app:3000/api/cron/report?full=1',{headers:{Authorization:'Bearer '+process.env.CRON_SECRET}}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`,
    );
    expect(call("bun")).toBe(call("node").replace("node -e", "bun -e"));
    // Deno may reach only the app and read only the job's token.
    expect(call("deno")).toBe(
      `0 * * * * deno run --no-prompt --no-config --no-lock --allow-net=app:3000 --allow-env=CRON_SECRET "data:application/javascript,fetch('http://app:3000/api/cron/report?full=1',{headers:{Authorization:'Bearer '+Deno.env.get('CRON_SECRET')}}).then(r=>Deno.exit(r.ok?0:1),()=>Deno.exit(1))"`,
    );
    expect(call("python")).toBe(
      `0 * * * * python -c "import os,urllib.request as u;u.urlopen(u.Request('http://app:3000/api/cron/report?full=1',headers={'Authorization':'Bearer '+os.environ['CRON_SECRET']}))"`,
    );
    expect(call("ruby")).toBe(
      `0 * * * * env RUBYOPT= ruby -rnet/http -e "exit Net::HTTP.get_response(URI('http://app:3000/api/cron/report?full=1'),{'Authorization'=>'Bearer '+ENV['CRON_SECRET']}).is_a?(Net::HTTPSuccess)"`,
    );
    expect(call("php")).toBe(
      `0 * * * * php -r "exit(@file_get_contents('http://app:3000/api/cron/report?full=1',false,stream_context_create(['http'=>['header'=>'Authorization: Bearer '.getenv('CRON_SECRET')]]))===false?1:0);"`,
    );
    expect(call("bash")).toBe(
      `0 * * * * bash -c 'exec 3<>/dev/tcp/app/3000 && printf '\\''GET %s HTTP/1.1\\r\\nHost: app\\r\\nAuthorization: Bearer %s\\r\\nConnection: close\\r\\n\\r\\n'\\'' '\\''/api/cron/report?full=1'\\'' "$CRON_SECRET" >&3 && read -r _ code _ <&3 && [ "\${code#2}" != "$code" ]'`,
    );
  });

  it("quotes a route for the language and the shell", () => {
    const plan = withApp(withServices([]), {
      builder: "generated-dockerfile",
      probe: "node",
      cron: [{ name: "odd", schedule: "@hourly", route: "/it's/$HOME\\" }],
    });
    const line = renderRuntimeFiles(plan)[0]?.content.split("\n").at(-2);
    expect(line).toContain("fetch('http://app:3000/it\\\\'s/\\$HOME\\\\\\\\'");
  });

  it("refuses a route job when the image has no tool that sends the header", () => {
    for (const probe of ["none", "wget"] as const) {
      const plan = withApp(withServices([]), {
        builder: "generated-dockerfile",
        probe,
        cron: [{ name: "report", schedule: "0 * * * *", route: "/api/cron/report" }],
      });
      expect(() => renderRuntimeFiles(plan)).toThrow(
        `The cron job report calls the app's route /api/cron/report, but the app's image has no tool OpsCrew can send the job's Authorization header with (app.build.probe is ${probe} in opscrew/plan.yaml).`,
      );
    }
  });

  it("is left out without an enabled job", () => {
    const plan = withApp(withServices([]), {
      cron: [{ name: "cleanup", schedule: "@daily", command: "node cleanup.js", enabled: false }],
    });
    expect(services(plan).cron).toBeUndefined();
    expect(renderRuntimeFiles(plan).map((f) => f.path)).toEqual([
      "opscrew/runtime/edge/compose.yaml",
    ]);
  });
});

/** Postgres and Valkey as 012 rendered them, with only the limits and paths new (FR-1325). */
describe("Postgres and Valkey", () => {
  const entries: ServiceEntry[] = [
    { kind: "postgres" },
    { kind: "valkey", options: { mode: "queue" } },
  ];
  const all = services(withServices(entries));

  it("keep their output apart from the limits, the paths and Valkey's own memory limit", () => {
    expect(all.db).toEqual({
      image: IMAGES.postgres.ref,
      restart: "unless-stopped",
      env_file: ["db.env"],
      volumes: ["/srv/data/shop/db:/var/lib/postgresql/data"],
      healthcheck: {
        test: ["CMD-SHELL", "pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}"],
        interval: "10s",
        timeout: "5s",
        retries: 6,
      },
      mem_limit: "512m",
      memswap_limit: "512m",
      security_opt: ["no-new-privileges:true"],
      logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
      networks: ["internal"],
    });
    // Its ACL file from the password in its env (catalog/placement.test.ts has the wrapper).
    expect(all.queue?.command).toEqual([
      "sh",
      "-c",
      expect.stringMatching(
        / && exec docker-entrypoint\.sh valkey-server --aclfile \/tmp\/opscrew-users\.acl --appendonly yes --maxmemory 96mb --maxmemory-policy noeviction$/,
      ),
    ]);
    expect(all.queue?.command?.[2]).toContain('printf %s "$$VALKEY_PASSWORD" | sha256sum');
    expect(all.queue?.env_file).toEqual(["queue.env"]);
    expect(all.queue?.volumes).toEqual(["/srv/data/shop/queue:/data"]);
    expect(all.queue?.healthcheck).toMatchObject({
      test: [
        "CMD-SHELL",
        'REDISCLI_AUTH="$$(cat /tmp/opscrew-password)" valkey-cli ping | grep -q PONG',
      ],
    });
  });
});

describe("SQLite", () => {
  /** An app with a release command, a worker and a cron job, on MySQL. */
  const base = withApp(withServices([{ kind: "mysql" }]), {
    builder: "generated-dockerfile",
    workers: [{ name: "worker", command: "node worker.js", source: "library" }],
    cron: [{ name: "cleanup", schedule: "@daily", command: "node cleanup.js" }],
  });
  const app = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, releaseCommand: "npm run migrate" },
  });
  const mounts = (plan: DeployPlan) => services(plan).app?.volumes;

  it("keeps the database's folder in the volume sqlite, mounted in every container of the app's image", () => {
    const compose = renderCompose(withSqlite(app)).content;
    expect(compose).toMatchSnapshot();
    const doc = parse(compose);
    for (const name of ["app", "release", "worker"]) {
      expect(doc.services[name]?.volumes, name).toEqual(["sqlite:/app/storage"]);
    }
    expect(doc.services.cron?.volumes).toEqual([
      "./crontab:/etc/opscrew/crontab:ro",
      "sqlite:/app/storage",
    ]);
    expect(doc.services.mysql?.volumes).not.toContain("sqlite:/app/storage");
    expect(doc.volumes).toEqual({ "kamal-proxy-config": {}, sqlite: {} });
  });

  it("mounts it at the folder the app runs in, for each builder", () => {
    expect(mounts(withSqlite(withBuild(app, "buildpacks")))).toEqual(["sqlite:/workspace/storage"]);
    expect(mounts(withSqlite(withBuild(app, "railpack"), { dir: "db/data" }))).toEqual([
      "sqlite:/app/db/data",
    ]);
    const own = withSqlite(withBuild(app, "own-dockerfile"), { workdir: "/srv/app" });
    expect(mounts(own)).toEqual(["sqlite:/srv/app/storage"]);
    const subfolder = DeployPlanSchema.parse({
      ...app,
      app: { ...app.app, dockerfile: "apps/web/Dockerfile" },
    });
    expect(mounts(withSqlite(subfolder))).toEqual(["sqlite:/app/apps/web/storage"]);
    // Buildpacks and Railpack build a workspace member from the repository root.
    expect(mounts(withSqlite(withBuild(subfolder, "buildpacks")))).toEqual([
      "sqlite:/workspace/apps/web/storage",
    ]);
    expect(mounts(withSqlite(withBuild(subfolder, "railpack")))).toEqual([
      "sqlite:/app/apps/web/storage",
    ]);
  });

  it("refuses the app's own folder: the volume would hide the app's code", () => {
    expect(() => renderCompose(withSqlite(app, { dir: "." }))).toThrow(
      "storage.sqlite.dir in opscrew/plan.yaml is the app's own folder (/app), so the SQLite volume would hide the app's code from its image.",
    );
  });

  it("refuses a folder name the Compose file and the image build cannot hold", () => {
    for (const dir of ["my data", "it's", "db:data"]) {
      expect(() => renderCompose(withSqlite(app, { dir })), dir).toThrow(
        `The SQLite folder /app/${dir} (storage.sqlite.dir in opscrew/plan.yaml) has a character OpsCrew cannot use there: only letters, digits, ".", "_", "-" and "/" work.`,
      );
    }
  });

  it("declares it after the services' own volumes", () => {
    const kafka = withSqlite(withBuild(withServices([{ kind: "kafka" }]), "railpack"));
    expect(Object.keys(parse(renderCompose(kafka).content).volumes)).toEqual([
      "kamal-proxy-config",
      "kafka_data",
      "kafka_secrets",
      "kafka_config",
      "sqlite",
    ]);
  });

  it("refuses an own Dockerfile whose working directory OpsCrew does not know", () => {
    expect(() => renderCompose(withSqlite(withBuild(app, "own-dockerfile")))).toThrow(
      "The app keeps its SQLite database in storage/ on a persistent volume, but OpsCrew does not know the folder the app runs in: the last stage of your Dockerfile (Dockerfile) has no WORKDIR with an absolute path.",
    );
  });

  it("gets its owner from the user each builder's image runs as, unknown for an own Dockerfile", () => {
    expect(sqliteVolumeOwner(withBuild(app, "buildpacks"))).toBe("1002:1001");
    expect(sqliteVolumeOwner(withBuild(app, "railpack"))).toBe("10001:10001");
    expect(sqliteVolumeOwner(withBuild(app, "generated-dockerfile", { language: "node" }))).toBe(
      "1000:1000",
    );
    expect(sqliteVolumeOwner(withBuild(app, "generated-dockerfile", { language: "python" }))).toBe(
      "10001:10001",
    );
    expect(sqliteVolumeOwner(withBuild(app, "own-dockerfile"))).toBeUndefined();
  });

  it("is left out without storage.sqlite", () => {
    const doc = parse(renderCompose(app).content);
    expect(doc.services.app?.volumes).toBeUndefined();
    expect(doc.services.worker?.volumes).toBeUndefined();
    expect(doc.services.cron?.volumes).toEqual(["./crontab:/etc/opscrew/crontab:ro"]);
    expect(doc.volumes).toEqual({ "kamal-proxy-config": {} });
  });
});

describe("the kept folder (storage.files)", () => {
  /** A plain PHP app with a release command, a worker and a cron job, on MySQL. */
  const base = plainPhp(
    withApp(withServices([{ kind: "mysql" }]), {
      workers: [{ name: "worker", command: "php bin/worker.php", source: "user" }],
      cron: [{ name: "cron", schedule: "* * * * *", command: "php bin/cron.php" }],
    }),
  );
  const app = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, releaseCommand: "php bin/migrate.php" },
  });

  it("is the volume files at the folder, in every container of the app's image", () => {
    const doc = parse(renderCompose(withFiles(app)).content);
    for (const name of ["app", "release", "worker"]) {
      expect(doc.services[name]?.volumes, name).toEqual(["files:/app/storage"]);
    }
    expect(doc.services.cron?.volumes).toEqual([
      "./crontab:/etc/opscrew/crontab:ro",
      "files:/app/storage",
    ]);
    expect(doc.services.mysql?.volumes).not.toContain("files:/app/storage");
    expect(doc.volumes).toEqual({ "kamal-proxy-config": {}, files: {} });
  });

  it("comes after SQLite's volume, each at its own folder, after the services' volumes", () => {
    const kafka = withFiles(
      withSqlite(withBuild(withServices([{ kind: "kafka" }]), "railpack"), { dir: "data" }),
      { dir: "uploads" },
    );
    const doc = parse(renderCompose(kafka).content);
    expect(doc.services.app?.volumes).toEqual(["sqlite:/app/data", "files:/app/uploads"]);
    expect(Object.keys(doc.volumes)).toEqual([
      "kamal-proxy-config",
      "kafka_data",
      "kafka_secrets",
      "kafka_config",
      "sqlite",
      "files",
    ]);
  });

  it("is mounted at the folder the app runs in, for each builder", () => {
    const at = (plan: DeployPlan) => services(withFiles(plan, { dir: "uploads" })).app?.volumes;
    expect(at(withBuild(app, "buildpacks"))).toEqual(["files:/workspace/uploads"]);
    expect(at(withBuild(app, "generated-dockerfile"))).toEqual(["files:/app/uploads"]);
    expect(
      services(withFiles(withBuild(app, "own-dockerfile"), { workdir: "/srv/app" })).app?.volumes,
    ).toEqual(["files:/srv/app/storage"]);
  });

  it("refuses an own Dockerfile whose working directory OpsCrew does not know", () => {
    expect(() => renderCompose(withFiles(withBuild(app, "own-dockerfile")))).toThrow(
      "The app keeps the folder storage/ on a persistent volume, but OpsCrew does not know the folder the app runs in: the last stage of your Dockerfile (Dockerfile) has no WORKDIR with an absolute path.",
    );
  });

  it("refuses a folder name the Compose file and the image build cannot hold", () => {
    expect(() => renderCompose(withFiles(app, { dir: "my files" }))).toThrow(
      'The kept folder /app/my files (storage.files.dir in opscrew/plan.yaml) has a character OpsCrew cannot use there: only letters, digits, ".", "_", "-" and "/" work.',
    );
  });

  it("is left out without storage.files", () => {
    const doc = parse(renderCompose(app).content);
    expect(doc.services.app?.volumes).toBeUndefined();
    expect(doc.services.worker?.volumes).toBeUndefined();
    expect(doc.volumes).toEqual({ "kamal-proxy-config": {} });
  });

  it("mounts absolute storage.sqlite.dir and storage.files.dir with own-dockerfile when WORKDIR is known (#143)", () => {
    const own = withFiles(
      withSqlite(withBuild(app, "own-dockerfile"), {
        dir: "/var/lib/app/sqlite",
        workdir: "/var/www/app",
      }),
      { dir: "/var/lib/app/assets" },
    );
    const doc = parse(renderCompose(own).content);
    expect(doc.services.app?.volumes).toEqual([
      "sqlite:/var/lib/app/sqlite",
      "files:/var/lib/app/assets",
    ]);
    expect(doc.volumes).toEqual({
      "kamal-proxy-config": {},
      sqlite: {},
      files: {},
    });
  });

  it("refuses absolute storage folders when own-dockerfile has no known WORKDIR or folder contains WORKDIR", () => {
    const noWorkdirSqlite = withSqlite(withBuild(app, "own-dockerfile"), {
      dir: "/var/lib/app/sqlite",
    });
    expect(() => renderCompose(noWorkdirSqlite)).toThrow(
      "The app keeps its SQLite database in /var/lib/app/sqlite on a persistent volume, but OpsCrew does not know the folder the app runs in: the last stage of your Dockerfile (Dockerfile) has no WORKDIR with an absolute path.",
    );
    const noWorkdirFiles = withFiles(withBuild(app, "own-dockerfile"), {
      dir: "/var/lib/app/assets",
    });
    expect(() => renderCompose(noWorkdirFiles)).toThrow(
      "The app keeps the folder /var/lib/app/assets on a persistent volume, but OpsCrew does not know the folder the app runs in: the last stage of your Dockerfile (Dockerfile) has no WORKDIR with an absolute path.",
    );
    // Defense-in-depth even if an unvalidated plan reaches renderCompose with an ancestor folder.
    const baseOwn = withSqlite(withBuild(app, "own-dockerfile"), {
      dir: "/var/lib/app/sqlite",
      workdir: "/var/www/app",
    });
    const ancestorSqlite = { ...baseOwn, storage: { sqlite: { dir: "/var/www" } } };
    expect(() => renderCompose(ancestorSqlite)).toThrow(
      "storage.sqlite.dir in opscrew/plan.yaml (/var/www) contains the app's own folder (/var/www/app), so the SQLite volume would hide the app's code from its image.",
    );
    const ancestorFiles = { ...baseOwn, storage: { files: { dir: "/var" } } };
    expect(() => renderCompose(ancestorFiles)).toThrow(
      "storage.files.dir in opscrew/plan.yaml (/var) contains the app's own folder (/var/www/app), so the kept-files volume would hide the app's code from its image.",
    );
  });

  it("renders collision-free vol_<name> mounts and top-level volumes for storage.volumes (feature 069)", () => {
    const plan = DeployPlanSchema.parse({
      ...withApp(withServices([{ kind: "postgres" }]), {
        builder: "generated-dockerfile",
        workers: [{ name: "worker", command: "node worker.js", source: "library", count: 1 }],
        cron: [{ name: "cleanup", schedule: "0 * * * *", command: "node cleanup.js" }],
      }),
      app: {
        ...withApp(withServices([{ kind: "postgres" }]), { builder: "generated-dockerfile" }).app,
        releaseCommand: "node migrate.js",
      },
      storage: {
        files: { dir: "uploads" },
        volumes: [
          { name: "media", dir: "storage/media", purpose: "User media" },
          { name: "app-cache", dir: "storage/cache" },
        ],
      },
    });
    const compose = parse(renderCompose(plan).content) as {
      services: Record<string, Service>;
      volumes: Record<string, unknown>;
    };
    const expected = [
      "files:/app/uploads",
      "vol_media:/app/storage/media",
      "vol_app_cache:/app/storage/cache",
    ];
    expect(compose.services.app?.volumes).toEqual(expected);
    expect(compose.services.worker?.volumes).toEqual(expected);
    expect(compose.services.release?.volumes).toEqual(expected);
    expect(compose.services.cron?.volumes).toEqual(expect.arrayContaining(expected));
    expect(Object.keys(compose.volumes)).toEqual(
      expect.arrayContaining(["files", "vol_media", "vol_app_cache"]),
    );

    const ownBase = withBuild(withServices([]), "own-dockerfile");
    const ownAbsolute = DeployPlanSchema.parse({
      ...ownBase,
      app: {
        ...ownBase.app,
        build: {
          ...(ownBase.app.build as NonNullable<DeployPlan["app"]["build"]>),
          workdir: "/var/www/app",
        },
      },
      storage: {
        volumes: [
          { name: "vmail", dir: "/var/vmail" },
          { name: "rspamd", dir: "/var/lib/rspamd" },
        ],
      },
    });
    const ownCompose = parse(renderCompose(ownAbsolute).content) as {
      services: Record<string, Service>;
      volumes: Record<string, unknown>;
    };
    expect(ownCompose.services.app?.volumes).toEqual([
      "vol_vmail:/var/vmail",
      "vol_rspamd:/var/lib/rspamd",
    ]);
    expect(ownCompose.volumes).toEqual({
      "kamal-proxy-config": {},
      vol_vmail: {},
      vol_rspamd: {},
    });

    // Defense-in-depth: an unvalidated ancestor folder in storage.volumes is refused.
    const ancestor = { ...ownAbsolute, storage: { volumes: [{ name: "bad", dir: "/var/www" }] } };
    expect(() => renderCompose(ancestor)).toThrow(
      "storage.volumes[0].dir (bad) in opscrew/plan.yaml (/var/www) contains the app's own folder (/var/www/app), so the volume would hide the app's code from its image.",
    );
  });

  it("renders companions in renderCompose on the internal network with declared volumes (070 Wave 2)", () => {
    const plan = DeployPlanSchema.parse({
      ...withBuild(withServices([]), "generated-dockerfile"),
      storage: { volumes: [{ name: "models", dir: "models" }] },
      companions: [
        {
          name: "ml",
          image: {
            repository: "ghcr.io/immich-app/immich-machine-learning",
            tag: "v1.118.0",
            digest: `sha256:${"a".repeat(64)}`,
          },
          memoryMb: 512,
          volumes: [{ volume: "models", target: "/cache" }],
        },
      ],
    });
    const doc = parse(renderCompose(plan).content);
    expect(doc.services.ml).toMatchObject({
      image: `ghcr.io/immich-app/immich-machine-learning:v1.118.0@sha256:${"a".repeat(64)}`,
      restart: "unless-stopped",
      volumes: ["vol_models:/cache"],
      mem_limit: "512m",
      memswap_limit: "512m",
      cap_drop: ["ALL"],
      networks: ["internal"],
    });
    expect(doc.volumes).toMatchObject({ vol_models: {} });
  });
});
