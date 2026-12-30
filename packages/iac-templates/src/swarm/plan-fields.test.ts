/*
 * Every field a plan on a Docker Swarm may have, by who reads it (#670). A field that the plan's
 * schema gets and nobody lists here fails the first test: render it (`renderSwarmStack`), refuse it
 * (`ignored.ts`), or say here why neither is needed. A field the Swarm leaves out silently is a bug.
 */
import { readFileSync } from "node:fs";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { withBuild } from "../workflow/__fixtures__/plans";
import { renderSwarmStack, requireSwarmStackSupport } from "./index";

type Node = {
  $ref?: string;
  anyOf?: Node[];
  oneOf?: Node[];
  allOf?: Node[];
  properties?: Record<string, Node>;
  items?: Node;
  additionalProperties?: Node | boolean;
  const?: unknown;
};

const SCHEMA = JSON.parse(
  readFileSync(new URL("../../../plan-schema/schemas/plan.schema.json", import.meta.url), "utf8"),
) as Node;

/** The targets a Swarm has, whose fields count; every other target's don't. */
const SWARM_TARGETS = ["own", "portainer"];

/** The path of every value in the plan: `[]` for a list's items, `*` for free keys. */
function planFields(): string[] {
  const found = new Set<string>();
  const walk = (node: Node, path: string, seen: readonly string[]): void => {
    if (node.$ref !== undefined) {
      if (seen.includes(node.$ref)) return;
      const at = node.$ref
        .split("/")
        .slice(1)
        .reduce((here, key) => (here as Record<string, unknown>)[key], SCHEMA as unknown);
      walk(at as Node, path, [...seen, node.$ref]);
      return;
    }
    const choices = [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])];
    for (const each of choices) {
      const provider = each.properties?.provider?.const;
      if (path === "target" && !SWARM_TARGETS.includes(String(provider))) continue;
      walk(each, path, seen);
    }
    if (node.properties !== undefined) {
      for (const [key, value] of Object.entries(node.properties)) {
        walk(value, path === "" ? key : `${path}.${key}`, seen);
      }
    } else if (node.items !== undefined) {
      walk(node.items, `${path}[]`, seen);
    } else if (typeof node.additionalProperties === "object") {
      walk(node.additionalProperties, `${path}.*`, seen);
    } else if (choices.length === 0) {
      // A list of plain values is one field.
      found.add(path.replace(/\[\]$/, ""));
    }
  };
  walk(SCHEMA, "", []);
  return [...found];
}

/** `under("a.b", "c d")`: `a.b.c` and `a.b.d`. */
const under = (at: string, names: string) => names.split(" ").map((name) => `${at}.${name}`);

/** `renderSwarmStack` reads it, proven below. */
const RENDERED = [
  ...under("app", "name port healthPath single replicas releaseCommand dependsOn capAdd maxBodyMb"),
  "app.memoryMb",
  ...under("app.publicPorts[]", "port protocol containerPort publishMode"),
  ...under("app.healthCheck", "kind command startPeriodSeconds"),
  ...under("app.env[]", "name buildArg buildSecret"),
  ...under("app.build", "builder probe phpRuntime pythonRuntime rubyRuntime jsRuntime"),
  "app.build.runtime.language",
  ...under("deploy", "strategy drainSeconds snapshots healthTimeoutSeconds"),
  ...under("processes.workers[]", "name command count single stopGraceSeconds memoryMb enabled"),
  ...under("processes.cron[]", "name schedule command route enabled"),
  ...under("services[]", "name kind version memoryMb enabled"),
  "storage.sqlite.dir",
  "storage.files.dir",
  ...under("storage.volumes[]", "name dir"),
  ...under("companions[]", "name memoryMb enabled user command entrypoint env.* envFrom"),
  ...under("companions[]", "readOnlyRoot shmSizeMb tmpfs capAdd"),
  ...under("companions[].publicPorts[]", "port protocol containerPort publishMode"),
  ...under("companions[].image", "repository tag digest"),
  ...under("companions[].volumes[]", "volume target readOnly"),
  ...under("companions[].healthCheck", "command intervalSeconds timeoutSeconds retries"),
  "companions[].healthCheck.startPeriodSeconds",
  ...under("dns", "domain www"),
  "security.basicAuth.realm",
  "gameServer.runtime",
  ...under("target", "provider swarm overlayEncrypted access edge caddyMemoryMb web.mode web.port"),
  "environment.name",
];

/** The catalog reads these for a service's container and the app's variables, by the kind. */
const SERVICE_OPTIONS = [
  "services[].variable",
  ...under("services[].variables", "url host port database user password"),
  ...under("services[].options", "mode lockOnHashtags threads logins extensions pooler poolSize"),
  ...under("services[].options", "maxClients replicaSet retentionHours retentionGb login"),
];

/** Refused by the Swarm with the plan's other features (`requireSwarmStackSupport`), each below. */
const REFUSED = [
  "servers[].**",
  "security.sshAllowedCidrs",
  "scaling.loadBalancer.**",
  "scaling.canary.**",
  "scaling.crashLoopRollback.**",
  "scaling.autoscale.**",
  "scaling.workerAutoscale.**",
  "scaling.pool.**",
  "network.**",
  "gameServer.linuxgsm.**",
  "gameServer.agent.**",
  "snapshots.offsite.**",
];

/** Refused by the plan's schema on a Swarm, or without a meaning once {@link REFUSED} is out. */
const REFUSED_BY_SCHEMA = [
  ...under("target", "home.** shares.** created.**"),
  "mailServer.**",
  "dataEncryption.**",
  "tuning[].**",
  "adminPorts[].**",
  "app.healthCheck.installSeconds",
  // Each names one of `servers`.
  "app.servers",
  "processes.workers[].servers",
  "services[].server",
  "services[].replica.**",
  ...under("services[].variables", "replicaUrl replicaHost replicaPort"),
  // Feature 116: needs a self-hosted runner deploy job; refused by schema on Swarms.
  "environment.encryptedEnvFile",
];

/** The app's image, its Dockerfile and the workflow that builds and checks it, as on any target. */
const BUILD = [
  ...under("app", "buildContext dockerfile sharedPaths"),
  ...under("app.build", "chosen reason automatic workdir webRoot githubToken denoPermissions"),
  "app.build.runtime.version",
  ...under("app.build", "phpExtensions phpSwooleExtension phpVersion phpWorkers phpTaskWorkers"),
  ...under("app.build", "phpMaxRequests phpWorkerMemoryMb phpMemoryLimitMb phpConfigCache"),
  ...under("app.build", "phpRequestTimeoutSeconds phpSkipPostAutoloadScripts"),
  ...under("app.build", "phpAuthoritativeAutoload phpSymfonyBuildWarmup"),
  ...under("app.build", "pythonInterface pythonWorkers pythonWorkerMemoryMb pythonMaxRequests"),
  ...under("app.build", "rubyVersion rubyWorkers rubyThreads rubyYjit rubyJemalloc"),
  ...under("app.build", "jvmMaxRamPercentage javaNativeImage goCgoEnabled dotnetNativeAot"),
  ...under("app.build", "elixirVersion otpVersion"),
  ...under("cicd", "provider workflowPath registry host registryHost pool runnerLabels branch"),
  "cicd.skipPaths",
  "security.imageScan",
  "supplyChain.sign",
  ...under("environment", "runner build secrets"),
  ...under("environment.runnerHost", "name arch"),
  ...under("environment.deploySource", "from source requiredChecks"),
];

/** `opscrew provision` and the other commands read it, not the stack. */
const COMMANDS = [
  "app.key",
  // The policy checks refuse an edge in front of it.
  "app.streaming",
  ...under("app.env[]", "secret source optional"),
  ...under("app.migrations", "tool status down"),
  ...under("target", "arch environmentId redeploy web.records"),
  ...under("infra", "engine dir stateEncryption"),
  "credentials.maxAgeDays",
  // Provision waits that long on the user's own Swarm; in a Portainer the release command has it.
  "deploy.releaseTimeoutMinutes",
  ...under("deploy", "keepSnapshots snapshotStop"),
  "storage.files.snapshot",
  "storage.volumes[].snapshot",
  ...under("snapshots", "schedule.** drills.**"),
  "externalServices",
  // Checked against the local OPSCREW_BASIC_AUTH secret at provision time.
  "security.basicAuth.username",
  // Wired into the optional Cloudflare Access IaC root on Own Swarm and Portainer Swarm (FR-11313).
  "security.cloudflareAccess.**",
  // Own Swarm provisions OpsCrew-created buckets via applyStorage and streams S3 vars on stdin (FR-11316).
  "storage.objectStorage.**",
  // Own Swarm creates annotated deploy tags via GitHub API after waitSwarmHealthy succeeds (FR-11317).
  ...under("cicd.deployTags", "enabled release"),
  // Own Swarm supports pull-request previews via forced-command helper (FR-11314); stays refused on Portainer Swarm.
  "environment.previews.**",
  // Dedicated Swarm add-on stacks (`opscrew-<addon>`) with global agents & allowlist proxies (FR-11318); portainer stays refused on Portainer Swarm.
  "portainer.**",
  "gitea.**",
  "headscale.**",
  "observability.beszel.**",
  "observability.grafanaCloud.**",
  "observability.monitoring.**",
  // Bounded Docker Swarm autoscaling (Feature 113 Wave 4, FR-11324..FR-11330): renderSwarmStack
  // substitutes replica vars / minCopies; renderSwarmScalerStack & provision install the scale-gate.
  "scaling.swarmAutoscale.**",
  // Not set up on the user's own Swarm yet: provision and the guide say so.
  ...under("observability.check", "enabled intervalMinutes webhook credentials runner"),
];

/** On the user's own Swarm theirs, or done differently, as docs/guide/docker-swarm.md says. */
const EXPLAINED = [
  ...under("dns", "provider edge zone proxied"),
  ...under("dns.registration", "registrar registeredAt expiresAt autoRenew privacy dnssec"),
  ...under("security", "httpAllowedFrom wafCustomRules wordpressXmlrpc probeRule"),
  ...under("cicd.imageRetention", "enabled keep"),
  // A Swarm starts them together, and one that needs another again until that one is up.
  "companions[].dependsOn",
];

/** Add-ons a Swarm runs, as its plan holds them. */
const GITEA = {
  enabled: true,
  version: "28.4.0",
  hostname: "git.example.com",
  adminEmail: "admin@example.com",
  appIntegration: { enabled: false },
};
const MONITORING = {
  enabled: true,
  where: { kind: "app" },
  versions: { prometheus: "3.15.1", loki: "3.7.9", grafana: "13.3.0", alloy: "1.21.3" },
  retention: { metricsMaxGb: 5 },
};

/** What a design or a command wrote down, which changes nothing that runs. */
const RECORDS = [
  "schemaVersion",
  "createdAt",
  "updatedAt",
  "designOption",
  "target.mode",
  "deploy.reason",
  "processes.workers[].source",
  ...under("services[]", "reason licence"),
  "storage.volumes[].purpose",
  "app.publicPorts[].purpose",
  "companions[].publicPorts[].purpose",
  "cost.**",
  "codeChanges[].**",
  "approvals[].**",
  "deployment.**",
  // A move or a migration under way: its commands and provision's guards read it.
  "retarget.**",
  "cloudflareMove.**",
  "move.**",
  "gameServer.migration.**",
];

const LISTED = [
  ...RENDERED,
  ...SERVICE_OPTIONS,
  ...REFUSED,
  ...REFUSED_BY_SCHEMA,
  ...BUILD,
  ...COMMANDS,
  ...EXPLAINED,
  ...RECORDS,
];

const covers = (entry: string, field: string) =>
  entry.endsWith(".**") ? field.startsWith(entry.slice(0, -2)) : entry === field;

/** `value` behind a proxy that writes each field it is asked for into `read`. */
function watched<T>(value: T, read: Set<string>, path = ""): T {
  if (typeof value !== "object" || value === null) return value;
  return new Proxy(value as object, {
    get(target, key, receiver) {
      const got = Reflect.get(target, key, receiver) as unknown;
      if (typeof key !== "string" || typeof got === "function") return got;
      if (Array.isArray(target)) {
        return /^\d+$/.test(key) ? watched(got, read, `${path}[]`) : got;
      }
      const at = path === "" ? key : `${path}.${key}`;
      read.add(at);
      return watched(got, read, at);
    },
  }) as T;
}

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const OWN = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public", swarm: true };
const IMAGE = { repository: "example/index", tag: "1", digest: `sha256:${"b".repeat(64)}` };

const noSnapshots = (plan: DeployPlan) => ({
  ...plan,
  deploy: { ...plan.deploy, snapshots: false },
});

/** `shop` on the user's own Swarm, with `fields` over it. */
function own(fields: Record<string, unknown> = {}): DeployPlan {
  return DeployPlanSchema.parse({
    ...noSnapshots(portainerTestPlan({ web: { mode: "caddy" }, proxied: false })),
    target: OWN,
    ...fields,
  });
}

/** `shop` on a Swarm in the user's Portainer. */
function portainer(): DeployPlan {
  const base = noSnapshots(portainerTestPlan({ web: { mode: "proxy", port: 8080 } }));
  return DeployPlanSchema.parse({ ...base, target: { ...base.target, swarm: true } });
}

describe("the fields of a plan on a Docker Swarm (#670)", () => {
  it("lists every one, so that a new field is rendered, refused or explained", () => {
    const fields = planFields();
    expect(fields.length).toBeGreaterThan(300);
    const missing = fields.filter((field) => !LISTED.some((entry) => covers(entry, field)));
    expect(missing, "nothing says what a Swarm does with these fields").toEqual([]);
    const gone = LISTED.filter((entry) => !fields.some((field) => covers(entry, field)));
    expect(gone, "the plan doesn't have these fields any more").toEqual([]);
    expect(new Set(LISTED).size).toBe(LISTED.length);
  });

  it("reads each field listed as rendered", () => {
    const read = new Set<string>();
    const render = (plan: DeployPlan) =>
      renderSwarmStack(watched(plan, read), testContext(), { configs: "file", dataNodeId: NODE });
    const base = withBuild(own(), "railpack");
    render(
      own({
        target: { ...OWN, caddyMemoryMb: 64 },
        app: {
          ...base.app,
          name: "shop-staging",
          releaseCommand: "bin/migrate",
          dependsOn: ["index"],
          publicPorts: [
            { port: 25565, protocol: "tcp", containerPort: 25565, publishMode: "host" },
          ],
          env: [{ name: "API_URL", secret: false, source: "user" }],
        },
        deploy: { ...base.deploy, strategy: "recreate" },
        environment: { name: "staging" },
        processes: {
          workers: [{ name: "mail", command: "node w.js", source: "user" }],
          cron: [{ name: "tidy", schedule: "0 3 * * *", command: "node c.js" }],
        },
        storage: {
          sqlite: { dir: "data" },
          files: { dir: "uploads" },
          volumes: [{ name: "index", dir: "index", purpose: "The search index" }],
        },
        companions: [
          {
            name: "index",
            image: IMAGE,
            memoryMb: 256,
            envFrom: ["API_URL"],
            env: { MODE: "fast" },
            tmpfs: ["/tmp"],
            publicPorts: [
              { port: 25566, protocol: "udp", containerPort: 25566, publishMode: "ingress" },
            ],
            volumes: [{ volume: "index", target: "/data" }],
            healthCheck: { command: ["true"] },
          },
        ],
        security: { basicAuth: { username: "ops", realm: "Restricted" } },
        services: withServices([{ name: "cache", kind: "valkey", enabled: true }]).services,
      }),
    );
    render(portainer());
    render(
      own({
        target: { ...OWN, edge: "nginx" },
        app: { ...base.app, maxBodyMb: 20 },
      }),
    );
    const { port: _port, healthPath: _path, ...app } = base.app;
    render(
      own({
        app: { ...app, healthCheck: { kind: "command", command: "true" } },
        deploy: { ...base.deploy, strategy: "recreate" },
        dns: { provider: "none", proxied: false },
        gameServer: { runtime: "docker" },
      }),
    );
    expect(RENDERED.filter((field) => !read.has(field.replace(/\.\*$/, "")))).toEqual([]);
  });

  /** Why `plan` is refused, with what to do; `""` when it isn't. */
  const refusal = (plan: DeployPlan) => {
    try {
      requireSwarmStackSupport(plan, {});
    } catch (error) {
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      const { message, hint } = error as Error & { hint: string };
      return `${message}\n${hint}`;
    }
    return "";
  };

  it("allows public ports on both kinds of Swarm, the app's and a companion's (FR-11321)", () => {
    const ports = [
      { port: 25565, protocol: "tcp", publishMode: "host", purpose: "The game" },
      { port: 25565, protocol: "udp", publishMode: "ingress", purpose: "The game's query" },
    ];
    for (const plan of [own(), portainer()]) {
      expect(refusal(plan)).toBe("");
      const game = { ...plan, app: { ...plan.app, publicPorts: ports } } as DeployPlan;
      expect(refusal(game)).toBe("");
      const beside = {
        ...plan,
        companions: [
          { name: "index", image: IMAGE, memoryMb: 256, enabled: true, publicPorts: [ports[0]] },
          { name: "spare", image: IMAGE, memoryMb: 256, enabled: false, publicPorts: [ports[1]] },
        ],
      } as DeployPlan;
      expect(refusal(beside)).toBe("");
    }
  });

  it("refuses what else a Swarm stack has nothing for, by its name", () => {
    /** Fields as a plan holds them, and what the refusal names. */
    const fields: [Record<string, unknown>, RegExp][] = [
      [{ servers: [{ name: "data" }] }, /extra servers \(servers\)/],
      [{ scaling: { canary: { enabled: true } } }, /scaling\.canary/],
      [{ scaling: { crashLoopRollback: {} } }, /scaling\.crashLoopRollback/],
      [
        { network: {} },
        /a private network \(network\): a Docker Swarm already provides private overlay networks across all its nodes[\s\S]*target\.overlayEncrypted: true/,
      ],
      [
        { gameServer: { agent: { enabled: true } } },
        /game-server action agent \(gameServer\.agent\.enabled: true\)/,
      ],
      [
        { gameServer: { runtime: "linuxgsm", linuxgsm: {} } },
        /bare-metal LinuxGSM game server \(gameServer\.runtime: "linuxgsm"\)/,
      ],
      [
        { snapshots: { offsite: { provider: "r2", bucket: "shop-prod-backups" } } },
        /copy of its snapshots off the server \(snapshots\.offsite\)[\s\S]*opscrew snapshot offsite off/,
      ],
    ];
    const security: [Record<string, unknown>, RegExp][] = [
      [{ sshAllowedCidrs: ["203.0.113.4/32"] }, /\(security\.sshAllowedCidrs\)/],
    ];
    // target.home is refused by the plan schema itself on Swarm.
    expect(() =>
      DeployPlanSchema.parse({
        ...own(),
        target: {
          ...OWN,
          access: "home",
          home: { provider: "cloudflare", intervalMinutes: 5 },
        },
      }),
    ).toThrow();
    for (const plan of [own(), portainer()]) {
      for (const [more, named] of fields) {
        expect(refusal({ ...plan, ...more } as DeployPlan)).toMatch(named);
      }
      for (const [more, named] of security) {
        const secured = { ...plan, security: { ...plan.security, ...more } } as DeployPlan;
        expect(refusal(secured)).toMatch(named);
      }
      // Off, none of them changes anything.
      const off = {
        ...plan,
        portainer: { enabled: false },
        scaling: { canary: { enabled: false } },
        observability: { beszel: { enabled: false }, check: { enabled: true } },
      } as unknown as DeployPlan;
      expect(refusal(off)).toBe("");
    }
  });

  it("allows storage.objectStorage, cicd.deployTags, and non-Caddy edge servers on Swarm (T11311, T11314)", () => {
    const allowed: Record<string, unknown>[] = [
      { storage: { objectStorage: { provider: "r2", bucket: "shop-files" } } },
      { cicd: { ...own().cicd, deployTags: { enabled: true } } },
    ];
    for (const more of allowed) {
      expect(refusal({ ...own(), ...more } as DeployPlan)).toBe("");
      expect(refusal({ ...portainer(), ...more } as DeployPlan)).toBe("");
    }
    for (const edge of ["nginx", "openlitespeed"] as const) {
      expect(refusal({ ...own(), target: { ...OWN, edge } } as DeployPlan)).toBe("");
      expect(
        refusal({ ...portainer(), target: { ...portainer().target, edge } } as DeployPlan),
      ).toBe("");
    }
  });

  it("allows environment.previews on Own Swarm and refuses it on Portainer Swarm explaining why and what to use instead (T11312)", () => {
    const previews = {
      environment: {
        name: "preview",
        previews: { cap: 3, lifetimeDays: 7, domain: "preview.example.com", seed: null },
      },
    };
    expect(refusal({ ...own(), ...previews } as DeployPlan)).toBe("");
    const portainerRefusal = refusal({ ...portainer(), ...previews } as DeployPlan);
    expect(portainerRefusal).toMatch(
      /previews of pull requests \(environment\.previews\) on a Portainer Swarm/,
    );
    expect(portainerRefusal).toMatch(/PORTAINER_API_KEY/);
    expect(portainerRefusal).toMatch(/ADR 0026/);
    expect(portainerRefusal).toMatch(/your own Docker Swarm over SSH/);
  });

  it("allows Swarm add-ons on both targets except portainer add-on on Portainer Swarm (T11313)", () => {
    const sharedAddons: Record<string, unknown>[] = [
      { gitea: GITEA },
      { headscale: { enabled: true, version: "0.29.8", hostname: "mesh.example.com" } },
      { observability: { beszel: { enabled: true, version: "0.21.1" } } },
      {
        observability: {
          grafanaCloud: {
            enabled: true,
            version: "1.21.3",
            metrics: { url: "https://prom.example.com/api/prom/push", user: "123" },
            logs: { url: "https://logs.example.com/loki/api/v1/push", user: "456" },
          },
        },
      },
      { observability: { monitoring: MONITORING } },
    ];
    // Each as the plan's own schema takes it (FR-11318): on both targets, never a hand-made object.
    for (const more of sharedAddons) {
      for (const plan of [own(), portainer()]) {
        expect(refusal(DeployPlanSchema.parse({ ...plan, ...more })), JSON.stringify(more)).toBe(
          "",
        );
      }
    }
    // Portainer add-on is allowed on Own Swarm, refused on Portainer Swarm.
    expect(refusal({ ...own(), portainer: { enabled: true } } as DeployPlan)).toBe("");
    expect(refusal({ ...portainer(), portainer: { enabled: true } } as DeployPlan)).toMatch(
      /Portainer add-on \(portainer\) on a Portainer target/,
    );
  });

  it("refuses each setting of an add-on that its stack on a Swarm has nothing for (FR-11318)", () => {
    const subdomain = {
      access: "subdomain",
      hostname: "status.example.com",
      allowedEmails: ["ops@example.com"],
    };
    const cases: [Record<string, unknown>, RegExp][] = [
      [
        { observability: { beszel: { enabled: true, version: "0.21.1", ...subdomain } } },
        /observability\.beszel\.access: "subdomain"[\s\S]*SSH tunnel/,
      ],
      [
        { portainer: { enabled: true, version: "2.45.2", ...subdomain } },
        /portainer\.access: "subdomain"[\s\S]*SSH tunnel/,
      ],
      [
        {
          observability: {
            monitoring: {
              ...MONITORING,
              where: { kind: "shared", owner: { plan: "opscrew/plan.yaml", server: "monitoring" } },
            },
          },
        },
        /observability\.monitoring\.where\.kind: "shared"/,
      ],
      [{ gitea: { ...GITEA, database: "postgres" } }, /gitea\.database: "postgres"/],
      [
        { gitea: { ...GITEA, appIntegration: { enabled: true } } },
        /gitea\.appIntegration\.enabled: true/,
      ],
    ];
    for (const [more, said] of cases) {
      expect(refusal({ ...own(), ...more } as DeployPlan), JSON.stringify(more)).toMatch(said);
    }
  });

  it("allows scaling.swarmAutoscale on Own Swarm and Portainer Swarm while refusing non-Swarm scaling fields (T11324)", () => {
    const withSwarmAutoscale = {
      scaling: {
        swarmAutoscale: {
          app: own().app.name,
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 6,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
            allowScaleInRemoval: true,
          },
        },
      },
    };
    expect(refusal({ ...own(), ...withSwarmAutoscale } as unknown as DeployPlan)).toBe("");
    expect(refusal({ ...portainer(), ...withSwarmAutoscale } as unknown as DeployPlan)).toBe("");
  });
});
