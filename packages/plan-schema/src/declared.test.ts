import { readFile } from "node:fs/promises";
import { describe, expect, expectTypeOf, it } from "vitest";
import { parse } from "yaml";
import {
  AppBuildSchema,
  AppVariableSchema,
  type ArtifactError,
  CronJobSchema,
  DECLARED_BY_DESIGN,
  type DeclaredApp,
  DeclaredAppSchema,
  DeployPlanSchema,
  type PostgresExtension,
  parseArtifact,
  SelfHostedServiceKindSchema,
  ServiceEntrySchema,
  StorageSchema,
  WorkerSchema,
} from "./index";

const FILE = "opscrew/declared.yaml";

/** A fragment that sets every field the fragment takes. */
const EVERY_FIELD = `schemaVersion: 1
app:
  port: 8080
  healthPath: /healthz
  healthTimeoutSeconds: 300
  releaseTimeoutMinutes: 90
  buildContext: apps/web
  dockerfile: apps/web/Dockerfile
  releaseCommand: npm run migrate
  dependsOn: [search]
  memoryMb: 768
  maxBodyMb: 250
  capAdd: [CHOWN, SETUID]
  env:
    - name: DATABASE_URL
      secret: true
    - name: LOG_LEVEL
      optional: true
    - name: VITE_API_URL
      secret: false
      buildArg: true
  build:
    builder: own-dockerfile
    runtime:
      language: node
      version: "24"
    probe: node
processes:
  workers:
    - name: worker
      command: npm run worker
      count: 2
      single: false
      stopGraceSeconds: 60
      memoryMb: 384
      enabled: true
      servers: [data]
  cron:
    - name: nightly
      schedule: "0 3 * * *"
      command: npm run nightly
    - name: digest
      schedule: "@daily"
      route: /api/cron/digest
      enabled: false
services:
  - kind: postgres
    name: db
    options:
      extensions: [vector]
    enabled: true
    memoryMb: 1024
    server: data
  - kind: valkey
    options:
      mode: queue
  - kind: meilisearch
    enabled: false
storage:
  sqlite:
    dir: data
  files:
    dir: uploads
    snapshot: stopped
game:
  console: linuxgsm
`;

function issuesOf(text: string) {
  try {
    parseArtifact("declared", text, FILE);
  } catch (error) {
    return (error as ArtifactError).issues;
  }
  throw new Error("expected the fragment to be rejected");
}

function messageOf(text: string): string {
  try {
    parseArtifact("declared", text, FILE);
  } catch (error) {
    return (error as ArtifactError).message;
  }
  throw new Error("expected the fragment to be rejected");
}

describe("DeclaredAppSchema", () => {
  it("parses a fragment with every field", () => {
    expect(parseArtifact("declared", EVERY_FIELD, FILE)).toEqual({
      schemaVersion: 1,
      app: {
        port: 8080,
        healthPath: "/healthz",
        healthTimeoutSeconds: 300,
        releaseTimeoutMinutes: 90,
        buildContext: "apps/web",
        dockerfile: "apps/web/Dockerfile",
        releaseCommand: "npm run migrate",
        dependsOn: ["search"],
        memoryMb: 768,
        maxBodyMb: 250,
        capAdd: ["CHOWN", "SETUID"],
        env: [
          { name: "DATABASE_URL", secret: true },
          { name: "LOG_LEVEL", optional: true },
          { name: "VITE_API_URL", secret: false, buildArg: true },
        ],
        build: {
          builder: "own-dockerfile",
          runtime: { language: "node", version: "24" },
          probe: "node",
        },
      },
      processes: {
        workers: [
          {
            name: "worker",
            command: "npm run worker",
            count: 2,
            single: false,
            stopGraceSeconds: 60,
            memoryMb: 384,
            enabled: true,
            servers: ["data"],
          },
        ],
        cron: [
          { name: "nightly", schedule: "0 3 * * *", command: "npm run nightly" },
          { name: "digest", schedule: "@daily", route: "/api/cron/digest", enabled: false },
        ],
      },
      services: [
        {
          kind: "postgres",
          name: "db",
          options: { extensions: ["vector"] },
          enabled: true,
          memoryMb: 1024,
          server: "data",
        },
        { kind: "valkey", options: { mode: "queue" } },
        { kind: "meilisearch", enabled: false },
      ],
      storage: { sqlite: { dir: "data" }, files: { dir: "uploads", snapshot: "stopped" } },
      game: { console: "linuxgsm" },
    });
  });

  it("takes the game's console delivery, attach or linuxgsm, and nothing else in game", () => {
    expect(parseArtifact("declared", "schemaVersion: 1\ngame:\n  console: attach\n", FILE)).toEqual(
      { schemaVersion: 1, game: { console: "attach" } },
    );
    expect(issuesOf("schemaVersion: 1\ngame:\n  console: linuxgsm\n  stdin: true\n")).toEqual([
      { path: "game.stdin", message: "is not a known field (check the spelling or remove it)" },
    ]);
    expect(issuesOf("schemaVersion: 1\ngame:\n  console: telnet\n")[0]?.path).toBe("game.console");
    expect(issuesOf("schemaVersion: 1\ngame: {}\n")[0]?.path).toBe("game.console");
  });

  it("takes rcon's port and password variable exactly when the console is rcon", () => {
    expect(
      parseArtifact(
        "declared",
        "schemaVersion: 1\ngame:\n  console: rcon\n  rcon:\n    port: 25575\n    passwordVar: RCON_PASSWORD\n",
        FILE,
      ),
    ).toEqual({
      schemaVersion: 1,
      game: { console: "rcon", rcon: { port: 25575, passwordVar: "RCON_PASSWORD" } },
    });
    const missing = issuesOf("schemaVersion: 1\ngame:\n  console: rcon\n");
    expect(missing.map((issue) => issue.path)).toEqual(["game.rcon"]);
    expect(missing[0]?.message).toMatch(/is required with console: rcon/);
    const refused = issuesOf(
      "schemaVersion: 1\ngame:\n  console: linuxgsm\n  rcon:\n    port: 25575\n    passwordVar: RCON_PASSWORD\n",
    );
    expect(refused.map((issue) => issue.path)).toEqual(["game.rcon"]);
    expect(refused[0]?.message).toMatch(/is only for console: rcon/);
    expect(
      issuesOf(
        "schemaVersion: 1\ngame:\n  console: rcon\n  rcon:\n    port: 70000\n    passwordVar: RCON_PASSWORD\n",
      )[0]?.path,
    ).toBe("game.rcon.port");
  });

  it("needs only schemaVersion", () => {
    expect(parseArtifact("declared", "schemaVersion: 1\n", FILE)).toEqual({ schemaVersion: 1 });
    expect(issuesOf("app:\n  port: 8080\n")).toEqual([
      { path: "schemaVersion", message: "Invalid input: expected 1" },
    ]);
  });

  it("refuses an unknown field, naming the file, the field and the fix", () => {
    expect(issuesOf("schemaVersion: 1\napp:\n  prot: 8080\n")).toEqual([
      { path: "app.prot", message: "is not a known field (check the spelling or remove it)" },
    ]);
    const message = messageOf("schemaVersion: 1\napp:\n  prot: 8080\n");
    expect(message).toContain(`${FILE} is not valid:`);
    expect(message).toContain("  - app.prot: is not a known field");
    expect(message).toContain("Fix the field shown above");
  });

  it("refuses a wrong type with the plan's own message", () => {
    expect(issuesOf('schemaVersion: 1\napp:\n  port: "8080"\n')).toEqual([
      { path: "app.port", message: "Invalid input: expected number, received string" },
    ]);
    expect(issuesOf("schemaVersion: 1\napp:\n  healthPath: health\n")).toEqual([
      { path: "app.healthPath", message: "must start with `/`, for example `/health`" },
    ]);
    expect(issuesOf("schemaVersion: 1\napp:\n  env:\n    - name: 1X\n")).toEqual([
      {
        path: "app.env.0.name",
        message: "must be an environment variable name such as `DATABASE_URL` (never a value)",
      },
    ]);
  });

  it("takes app.capAdd from the companions' allowlist, each once", () => {
    const fragment = parseArtifact(
      "declared",
      "schemaVersion: 1\napp:\n  capAdd: [CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER]\n",
      FILE,
    );
    expect(fragment.app?.capAdd).toEqual(["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"]);
    for (const cap of ["SYS_ADMIN", "NET_ADMIN", "ALL"]) {
      expect(issuesOf(`schemaVersion: 1\napp:\n  capAdd: [CHOWN, ${cap}]\n`)).toEqual([
        { path: "app.capAdd.1", message: expect.stringContaining("Invalid option") },
      ]);
    }
    expect(issuesOf("schemaVersion: 1\napp:\n  capAdd: [CHOWN, CHOWN]\n")).toEqual([
      { path: "app.capAdd.1", message: 'duplicate capability "CHOWN"; list each capability once' },
    ]);
    expect(issuesOf("schemaVersion: 1\napp:\n  capAdd: []\n")).toEqual([
      { path: "app.capAdd", message: "must list at least one capability, or omit capAdd" },
    ]);
  });

  it("refuses a field only design sets, saying so", () => {
    const fragment = `schemaVersion: 1
target:
  provider: hetzner
cost: {}
dns: {}
app:
  name: web
  env:
    - name: API_KEY
      source: user
  build:
    builder: railpack
    chosen: user
processes:
  workers:
    - name: worker
      command: npm run worker
      source: procfile
services:
  - kind: postgres
    version: "17"
    reason: The app uses PostgreSQL.
    licence: PostgreSQL
storage:
  objectStorage: {}
`;
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    expect(issuesOf(fragment).sort(byPath)).toEqual(
      [
        "target",
        "cost",
        "dns",
        "app.name",
        "app.env.0.source",
        "app.build.chosen",
        "processes.workers.0.source",
        "services.0.version",
        "services.0.reason",
        "services.0.licence",
        "storage.objectStorage",
      ]
        .map((path) => ({ path, message: DECLARED_BY_DESIGN }))
        .sort(byPath),
    );
    expect(DECLARED_BY_DESIGN).toBe("is set by design, not declared; remove it");
  });

  it("takes a native game's ports and diskGb, never portOffset or target.sharedPorts (FR-9408)", () => {
    const game = `schemaVersion: 1
game:
  runtime: linuxgsm
  linuxgsm:
    serverScript: vhserver
    diskGb: 8
    ports:
      - { name: game, protocol: udp, default: 2456, set: [{ lgsm: port }] }
      - { name: query, protocol: udp, default: 2457, set: derived }
`;
    expect(parseArtifact("declared", game, FILE).game?.linuxgsm).toEqual({
      serverScript: "vhserver",
      diskGb: 8,
      ports: [
        { name: "game", protocol: "udp", default: 2456, public: true, set: [{ lgsm: "port" }] },
        { name: "query", protocol: "udp", default: 2457, public: true, set: "derived" },
      ],
    });
    expect(issuesOf(`${game}    portOffset: 10\n`)).toEqual([
      { path: "game.linuxgsm.portOffset", message: DECLARED_BY_DESIGN },
    ]);
    const sharedPorts = "target:\n  sharedPorts: [{ app: first-app, port: 2466, protocol: udp }]\n";
    expect(issuesOf(`${game}${sharedPorts}`)).toEqual([
      { path: "target", message: DECLARED_BY_DESIGN },
    ]);
  });

  it("keeps the plan's rules for an entry", () => {
    const single = `schemaVersion: 1
processes:
  workers:
    - name: beat
      command: celery beat
      single: true
      count: 2
`;
    expect(issuesOf(single)).toEqual([
      {
        path: "processes.workers.0.count",
        message: "must be 1 when single is true: a scheduler that runs twice runs every job twice",
      },
    ]);
    const secretArg =
      "schemaVersion: 1\napp:\n  env:\n    - name: TOKEN\n      secret: true\n      buildArg: true\n";
    expect(issuesOf(secretArg)).toEqual([
      {
        path: "app.env.0.buildArg",
        message:
          "TOKEN is secret, so it cannot be a build argument: a build argument is recorded in the image's provenance. Remove buildArg from it.",
      },
    ]);
    expect(
      issuesOf(
        "schemaVersion: 1\ncron: []\nprocesses:\n  cron:\n    - name: x\n      schedule: '@daily'\n",
      ),
    ).toEqual([
      { path: "processes.cron.0", message: "needs exactly one of command and route" },
      { path: "cron", message: "is not a known field (check the spelling or remove it)" },
    ]);
    expect(
      issuesOf("schemaVersion: 1\nservices:\n  - kind: valkey\n    options:\n      mode: disk\n"),
    ).toEqual([
      {
        path: "services.0.options.mode",
        message: 'Invalid option: expected one of "cache"|"queue"',
      },
    ]);
  });

  it("types a service's options by its kind", () => {
    type Postgres = Extract<NonNullable<DeclaredApp["services"]>[number], { kind: "postgres" }>;
    expectTypeOf<NonNullable<Postgres["options"]>["extensions"]>().toEqualTypeOf<
      PostgresExtension[] | undefined
    >();
  });

  describe("a service's options fill no default, so design's own value stands", () => {
    const optionsOf = (kind: string, options: string) =>
      parseArtifact(
        "declared",
        `schemaVersion: 1\nservices:\n  - kind: ${kind}\n    options: ${options}\n`,
        FILE,
      ).services?.[0]?.options;

    it("on Valkey and Redis 8", () => {
      expect(optionsOf("valkey", "{ mode: cache }")).toEqual({ mode: "cache" });
      expect(optionsOf("redis", "{ mode: queue }")).toEqual({ mode: "queue" });
    });

    it("on Dragonfly: no lockOnHashtags", () => {
      expect(optionsOf("dragonfly", "{ mode: cache }")).toEqual({ mode: "cache" });
    });

    it("on MongoDB: no replicaSet", () => {
      expect(optionsOf("mongodb", "{}")).toEqual({});
    });

    it("on Kafka and Redpanda: no login", () => {
      expect(optionsOf("kafka", "{ retentionHours: 24 }")).toEqual({ retentionHours: 24 });
      expect(optionsOf("redpanda", "{}")).toEqual({});
    });

    it("keeps the checks between options: Postgres's pooler needs separate logins", () => {
      expect(
        issuesOf(
          `schemaVersion: 1\nservices:\n  - kind: postgres\n    options: { pooler: pgbouncer }\n`,
        ),
      ).toEqual([
        {
          path: "services.0.options.pooler",
          message:
            "`pooler: pgbouncer` needs `logins: separate` under the same options: migrations must reach PostgreSQL directly, and only separate logins give the release its own address.",
        },
      ]);
    });
  });

  it("takes every service kind of the catalog", () => {
    for (const kind of SelfHostedServiceKindSchema.options) {
      expect(
        DeclaredAppSchema.safeParse({ schemaVersion: 1, services: [{ kind }] }).success,
        kind,
      ).toBe(true);
    }
  });

  it("names every field of the plan's app parts, as declared or set by design", () => {
    const declared = DeclaredAppSchema.shape;
    const app = declared.app.unwrap().shape;
    const keys = (shape: object) => Object.keys(shape).sort();
    const plan = DeployPlanSchema.in.shape;
    // `game` alone is the fragment's own: design copies it into gameServer.agent.console.
    expect(keys(declared)).toEqual([...keys(plan), "game"].sort());
    // Both times stand beside what they bound here, and in the plan's `deploy`.
    expect(keys(app)).toEqual(
      [...keys(plan.app.shape), "healthTimeoutSeconds", "releaseTimeoutMinutes"].sort(),
    );
    expect(keys(app.env.unwrap().element.shape)).toEqual(keys(AppVariableSchema.shape));
    expect(keys(app.build.unwrap().shape)).toEqual(keys(AppBuildSchema.shape));
    const processes = declared.processes.unwrap().shape;
    expect(keys(processes.workers.unwrap().element.shape)).toEqual(keys(WorkerSchema.shape));
    expect(keys(processes.cron.unwrap().element.shape)).toEqual(keys(CronJobSchema.shape));
    const planService = keys(ServiceEntrySchema.options[0].shape);
    for (const entry of ServiceEntrySchema.options) expect(keys(entry.shape)).toEqual(planService);
    for (const entry of declared.services.unwrap().element.options) {
      expect(keys(entry.shape)).toEqual(planService);
    }
    expect(keys(declared.storage.unwrap().shape)).toEqual(keys(StorageSchema.shape));
  });

  it("gives values that are valid in the plan", async () => {
    const text = await readFile(new URL("./__fixtures__/plan.yaml", import.meta.url), "utf8");
    const plan = parse(text) as Record<string, Record<string, unknown>>;
    const fragment = parseArtifact("declared", EVERY_FIELD, FILE);
    const {
      env = [],
      build,
      healthTimeoutSeconds,
      releaseTimeoutMinutes,
      ...app
    } = fragment.app ?? {};
    const result = DeployPlanSchema.safeParse({
      ...plan,
      deploy: { ...plan.deploy, strategy: "recreate", healthTimeoutSeconds, releaseTimeoutMinutes },
      app: {
        ...plan.app,
        ...app,
        env: env.map((variable) => ({
          ...variable,
          secret: variable.secret ?? false,
          source: "user",
        })),
        build: { ...build, chosen: "user", reason: "The user declared it." },
      },
      processes: {
        workers: fragment.processes?.workers?.map(({ servers: _, ...worker }) => ({
          ...worker,
          source: "user",
        })),
        cron: fragment.processes?.cron,
      },
      services: fragment.services?.map(({ server: _, ...service }) => ({
        ...service,
        version: "17",
        memoryMb: service.memoryMb ?? 256,
        options: service.options ?? {},
        reason: "Declared.",
        licence: "MIT",
      })),
      storage: fragment.storage,
      companions: [
        {
          name: "search",
          image: { repository: "example/search", tag: "1", digest: `sha256:${"a".repeat(64)}` },
          memoryMb: 256,
        },
      ],
    });
    expect(result.error?.issues ?? []).toEqual([]);
  });

  it("takes the guide's examples of games that share a server, RCON's port included", async () => {
    const guide = await readFile(
      new URL("../../../docs/guide/game-server-agent.md", import.meta.url),
      "utf8",
    );
    const section = guide.split("### Tell OpsCrew about the game's ports")[1]?.split("\n### ")[0];
    const examples = [...(section ?? "").matchAll(/```yaml\r?\n([\s\S]*?)```/g)].map(
      ([, text]) => text ?? "",
    );
    expect(examples).toHaveLength(2);
    // It throws on one the schema refuses.
    for (const example of examples) parseArtifact("declared", example, FILE);
    expect(parseArtifact("declared", examples[1] ?? "", FILE)).toMatchObject({
      game: {
        linuxgsm: { ports: [{}, {}, { name: "rcon", set: "agent", public: false }] },
        agent: { rcon: { port: 19999, protocol: "bercon" } },
      },
    });
  });

  it("bounds app.healthTimeoutSeconds as the plan does, with or without a web process (#617)", () => {
    for (const seconds of [59, 901, 90.5]) {
      expect(
        issuesOf(`schemaVersion: 1\napp:\n  healthTimeoutSeconds: ${seconds}\n`).map(
          (issue) => issue.path,
        ),
        String(seconds),
      ).toEqual(["app.healthTimeoutSeconds"]);
    }
    const text =
      "schemaVersion: 1\napp:\n  healthTimeoutSeconds: 900\n  healthCheck:\n    kind: process\n";
    expect(parseArtifact("declared", text, FILE).app?.healthTimeoutSeconds).toBe(900);
  });

  it("accepts app.healthCheck and refuses it together with port, healthPath or maxBodyMb (FR-6805)", () => {
    expect(
      parseArtifact(
        "declared",
        "schemaVersion: 1\napp:\n  healthCheck:\n    kind: process\n",
        FILE,
      ),
    ).toEqual({
      schemaVersion: 1,
      app: { healthCheck: { kind: "process" } },
    });
    expect(
      parseArtifact(
        "declared",
        "schemaVersion: 1\napp:\n  healthCheck:\n    kind: command\n    command: python -m bot.health\n",
        FILE,
      ),
    ).toEqual({
      schemaVersion: 1,
      app: { healthCheck: { kind: "command", command: "python -m bot.health" } },
    });

    const expected =
      "is for an app without a web process; remove app.port, app.healthPath and app.maxBodyMb, or remove app.healthCheck";
    for (const conflict of ["port: 3000", "healthPath: /health", "maxBodyMb: 50"]) {
      expect(
        issuesOf(`schemaVersion: 1\napp:\n  healthCheck:\n    kind: process\n  ${conflict}\n`),
        conflict,
      ).toEqual([{ path: "app.healthCheck", message: expected }]);
    }
  });

  describe("game.buildMarkerPath (#635)", () => {
    it("accepts a safe marker path for both docker and linuxgsm runtimes", () => {
      expect(
        parseArtifact(
          "declared",
          [
            "schemaVersion: 1",
            "game:",
            "  runtime: docker",
            "  console: attach",
            "  buildMarkerPath: serverfiles/version.txt",
            "",
          ].join("\n"),
          FILE,
        ),
      ).toEqual({
        schemaVersion: 1,
        game: {
          runtime: "docker",
          console: "attach",
          buildMarkerPath: "serverfiles/version.txt",
        },
      });
      expect(
        parseArtifact(
          "declared",
          [
            "schemaVersion: 1",
            "game:",
            "  runtime: linuxgsm",
            "  linuxgsm: { serverScript: valheimserver }",
            "  buildMarkerPath: version.txt",
            "",
          ].join("\n"),
          FILE,
        ),
      ).toEqual({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "valheimserver" },
          buildMarkerPath: "version.txt",
        },
      });
    });

    it.each([
      "../version.txt",
      "/etc/version.txt",
      "lgsm/version.txt",
      "config-lgsm/x/version.txt",
      "secrets-common.cfg",
      ".tmux.conf",
      ".env",
    ])("refuses unsafe or system buildMarkerPath %j", (badPath) => {
      const dockerIssues = issuesOf(
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: docker",
          "  console: attach",
          `  buildMarkerPath: ${JSON.stringify(badPath)}`,
          "",
        ].join("\n"),
      );
      expect(dockerIssues[0]?.path).toBe("game.buildMarkerPath");

      const nativeIssues = issuesOf(
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          `  buildMarkerPath: ${JSON.stringify(badPath)}`,
          "",
        ].join("\n"),
      );
      expect(nativeIssues[0]?.path).toBe("game.buildMarkerPath");
    });

    it("refuses serverfiles/ prefix natively with checkNativeGamePaths", () => {
      const issues = issuesOf(
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: serverfiles/version.txt",
          "",
        ].join("\n"),
      );
      expect(issues).toEqual([
        {
          path: "game.buildMarkerPath",
          message: expect.stringContaining('write "version.txt" instead'),
        },
      ]);
    });

    it("refuses game.buildMarkerPath beside game.agent (enabled or disabled)", () => {
      const besideEnabled = issuesOf(
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: version.txt",
          "  agent:",
          "    enabled: true",
          "    allowedActions: [status]",
          "",
        ].join("\n"),
      );
      expect(besideEnabled).toEqual([
        {
          path: "game.buildMarkerPath",
          message: expect.stringContaining("game.agent.updateLimits.buildMarkerPath"),
        },
      ]);

      const besideDisabled = issuesOf(
        [
          "schemaVersion: 1",
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: valheimserver }",
          "  buildMarkerPath: version.txt",
          "  agent: { enabled: false }",
          "",
        ].join("\n"),
      );
      expect(besideDisabled).toEqual([
        {
          path: "game.buildMarkerPath",
          message: expect.stringContaining("game.agent: { enabled: false }"),
        },
      ]);
    });
  });
});
