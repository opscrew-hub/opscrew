import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  allCompanionsOf,
  allPublicPortsOf,
  COMPANION_CAP_ALLOWLIST,
  CompanionServiceSchema,
  checkAutoscalePolicyForPlan,
  companionImageRef,
  companionMemoryMb,
  companionsOf,
  DeclaredAppSchema,
  type DeployPlan,
  DeployPlanSchema,
  hasCompanions,
  hasMailPublicPorts,
  MAX_COMPANIONS,
} from "./index";

const FIXTURES = join(import.meta.dirname, "__fixtures__");
const BASE_PLAN = parseYaml(readFileSync(join(FIXTURES, "plan.yaml"), "utf8")) as Record<
  string,
  unknown
>;
const DIGEST = `sha256:${"a".repeat(64)}`;

function makeCompanion(overrides: Record<string, unknown> = {}) {
  return {
    name: "ml",
    image: {
      repository: "ghcr.io/immich-app/immich-machine-learning",
      tag: "v1.118.0",
      digest: DIGEST,
    },
    memoryMb: 512,
    ...overrides,
  };
}

function makePlan(overrides: Record<string, unknown> = {}): DeployPlan {
  return DeployPlanSchema.parse({
    ...BASE_PLAN,
    ...overrides,
  });
}

function issuesOf(result: {
  success: boolean;
  error?: { issues: readonly { path: readonly PropertyKey[]; message: string }[] };
}): { path: string; message: string }[] {
  if (result.success) return [];
  return (result.error?.issues ?? []).map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

describe("app.dependsOn (#617)", () => {
  const withApp = (dependsOn: unknown, overrides: Record<string, unknown> = {}) =>
    DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      app: { ...(BASE_PLAN.app as object), dependsOn },
      companions: [makeCompanion(), makeCompanion({ name: "off", enabled: false })],
      ...overrides,
    });

  it("takes the names of enabled companions, each once", () => {
    const parsed = withApp(["ml"]);
    expect(issuesOf(parsed)).toEqual([]);
    expect(parsed.data?.app.dependsOn).toEqual(["ml"]);
    expect(makePlan().app).not.toHaveProperty("dependsOn");
    expect(issuesOf(withApp([]))).toEqual([
      {
        path: "app.dependsOn",
        message: "must name at least one companion, or omit dependsOn",
      },
    ]);
    expect(issuesOf(withApp(["ml", "ml"]))).toEqual([
      { path: "app.dependsOn.1", message: 'names "ml" twice; list each companion once' },
    ]);
  });

  it("refuses any other name, also without companions", () => {
    expect(issuesOf(withApp(["db", "off"]))).toEqual([
      {
        path: "app.dependsOn.0",
        message:
          'names "db", which is not a companion; list only names from companions (OpsCrew\'s own services are always ready before the release command)',
      },
      {
        path: "app.dependsOn.1",
        message: 'names the disabled companion "off"; enable it, or take it out of app.dependsOn',
      },
    ]);
    expect(issuesOf(withApp(["ml"], { companions: undefined })).map(({ path }) => path)).toEqual([
      "app.dependsOn.0",
    ]);
  });

  it("is refused where the target has no companions", () => {
    const site = withApp(["ml"], {
      companions: undefined,
      target: {
        provider: "github-pages",
        mode: "pages-workflow",
        site: { tool: "hugo", command: "hugo --minify", outputDir: "public" },
      },
    });
    expect(issuesOf(site)).toContainEqual({
      path: "app.dependsOn",
      message:
        "is refused with GitHub Pages: companions run only on a server, in Portainer or on localhost; take app.dependsOn out, or choose such a target",
    });
  });

  it("is checked in declared.yaml against the companions there", () => {
    const declared = (companions?: unknown) =>
      DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { dependsOn: ["pg"] }, companions });
    expect(issuesOf(declared([makeCompanion()]))).toEqual([
      {
        path: "app.dependsOn.0",
        message:
          'names "pg", which is not a companion; list only names from companions (OpsCrew\'s own services are always ready before the release command)',
      },
    ]);
    // Companions the plan holds are checked there.
    expect(declared().success).toBe(true);
    expect(declared([makeCompanion({ name: "pg" })]).success).toBe(true);
  });
});

describe("CompanionServiceSchema and helpers (Feature 070)", () => {
  it("takes shared memory of 64 to 4096 MB, at most the companion's own memory (#617)", () => {
    const shm = (shmSizeMb: number, memoryMb = 512) =>
      CompanionServiceSchema.safeParse(makeCompanion({ memoryMb, shmSizeMb }));
    expect(shm(64).success).toBe(true);
    expect(shm(512).success).toBe(true);
    expect(shm(4096, 8192).success).toBe(true);
    expect(shm(63).success).toBe(false);
    expect(shm(4097, 8192).success).toBe(false);
    expect(issuesOf(shm(513))).toEqual([
      {
        path: "shmSizeMb",
        message:
          "must be at most the companion's memoryMb (512): shared memory counts toward the container's memory; lower shmSizeMb or raise memoryMb",
      },
    ]);
  });

  it("parses valid digest-pinned companions with exec-form commands, non-secret env, envFrom, volumes, healthCheck, publicPorts, readOnlyRoot, tmpfs, and allowlisted capAdd", () => {
    const parsed = CompanionServiceSchema.parse(
      makeCompanion({
        name: "postfix",
        image: { repository: "mailcow/postfix", tag: "1.76", digest: DIGEST },
        memoryMb: 256,
        entrypoint: ["/docker-entrypoint.sh"],
        command: ["postfix", "start-fg"],
        env: { TZ: "UTC", MAILCOW_HOSTNAME: "mail.example.com" },
        envFrom: ["MAIL_RELAY_KEY"],
        volumes: [{ volume: "vmail", target: "/var/vmail", readOnly: false }],
        dependsOn: ["db", "rspamd"],
        healthCheck: { command: ["postfix", "status"], intervalSeconds: 30 },
        publicPorts: [
          { port: 25, protocol: "tcp", purpose: "SMTP" },
          { port: 587, protocol: "tcp", purpose: "Submission" },
        ],
        readOnlyRoot: true,
        tmpfs: ["/tmp", "/run"],
        capAdd: ["NET_BIND_SERVICE", "CHOWN"],
      }),
    );

    expect(parsed.enabled).toBe(true);
    expect(parsed.readOnlyRoot).toBe(true);
    expect(parsed.healthCheck?.retries).toBe(3);
    expect(companionImageRef(parsed.image)).toBe(`mailcow/postfix:1.76@${DIGEST}`);
    expect(COMPANION_CAP_ALLOWLIST).toContain("NET_BIND_SERVICE");
  });

  it("refuses floating image tags without a SHA-256 digest and rejects invalid repository/tag syntax", () => {
    expect(
      issuesOf(
        CompanionServiceSchema.safeParse(
          makeCompanion({
            image: { repository: "gotenberg/gotenberg", tag: "8", digest: "latest" },
          }),
        ),
      ),
    ).toEqual([
      {
        path: "image.digest",
        message:
          "must be a SHA-256 digest (sha256:<64 lower-case hex digits>); floating tags without a digest are refused",
      },
    ]);

    expect(
      CompanionServiceSchema.safeParse(
        makeCompanion({
          image: { repository: "Gotenberg/Bad Repo", tag: "8", digest: DIGEST },
        }),
      ).success,
    ).toBe(false);
  });

  it("enforces Constitution IV: refuses secret-named and reserved keys in env, and refuses duplicate env/envFrom", () => {
    for (const badKey of [
      "API_SECRET",
      "DB_PASSWORD",
      "AUTH_TOKEN",
      "STRIPE_API_KEY",
      "JWT_PRIVATE_KEY",
      "DATABASE_URL",
      "REDIS_URL",
      "OPSCREW_INTERNAL",
      "COMPOSE_PROJECT_NAME",
      "DOCKER_HOST",
      "LD_PRELOAD",
      "PATH",
    ]) {
      const res = CompanionServiceSchema.safeParse(makeCompanion({ env: { [badKey]: "value" } }));
      expect(res.success, badKey).toBe(false);
    }

    expect(
      issuesOf(
        CompanionServiceSchema.safeParse(makeCompanion({ env: { TZ: "UTC" }, envFrom: ["TZ"] })),
      ),
    ).toEqual([
      {
        path: "envFrom.0",
        message:
          '"TZ" is already set in env; keep non-secret literals in env or secret references in envFrom, not both',
      },
    ]);
  });

  it("refuses privileged flags, disallowed capabilities, shell-string commands, and unsafe mount/tmpfs paths", () => {
    expect(CompanionServiceSchema.safeParse(makeCompanion({ privileged: true })).success).toBe(
      false,
    );
    expect(CompanionServiceSchema.safeParse(makeCompanion({ network_mode: "host" })).success).toBe(
      false,
    );
    expect(CompanionServiceSchema.safeParse(makeCompanion({ capAdd: ["SYS_ADMIN"] })).success).toBe(
      false,
    );
    expect(CompanionServiceSchema.safeParse(makeCompanion({ capAdd: ["NET_ADMIN"] })).success).toBe(
      false,
    );
    expect(CompanionServiceSchema.safeParse(makeCompanion({ command: "sh -c echo" })).success).toBe(
      false,
    );

    for (const unsafePath of [
      "/",
      "/etc",
      "/proc/self",
      "/sys/fs",
      "/dev/null",
      "/var/run/docker.sock",
      "/run/docker.sock",
      "/var/vmail/../etc",
      "relative/path",
    ]) {
      const res = CompanionServiceSchema.safeParse(
        makeCompanion({ volumes: [{ volume: "vmail", target: unsafePath }] }),
      );
      expect(res.success, unsafePath).toBe(false);
    }

    // Disjoint subdirectories under /etc (e.g. /etc/rspamd/local.d) are permitted.
    expect(
      CompanionServiceSchema.safeParse(
        makeCompanion({ volumes: [{ volume: "rspamd", target: "/etc/rspamd/local.d" }] }),
      ).success,
    ).toBe(true);

    // Overlapping mount targets within one companion are refused.
    expect(
      issuesOf(
        CompanionServiceSchema.safeParse(
          makeCompanion({
            volumes: [
              { volume: "data", target: "/var/data" },
              { volume: "sub", target: "/var/data/sub" },
            ],
          }),
        ),
      ),
    ).toEqual([
      {
        path: "volumes.1.target",
        message:
          'mount target "/var/data/sub" overlaps with "/var/data" in companion "ml"; keep mount paths disjoint',
      },
    ]);
  });

  it("enforces MAX_COMPANIONS (24), unique names, and helper calculations", () => {
    const tooMany = Array.from({ length: MAX_COMPANIONS + 1 }, (_, i) =>
      makeCompanion({ name: `svc-${i}` }),
    );
    expect(DeployPlanSchema.safeParse({ ...BASE_PLAN, companions: tooMany }).success).toBe(false);

    const plan = makePlan({
      companions: [
        makeCompanion({ name: "gotenberg", memoryMb: 256 }),
        makeCompanion({ name: "tika", memoryMb: 512 }),
        makeCompanion({ name: "disabled-one", memoryMb: 1024, enabled: false }),
      ],
    });
    expect(hasCompanions(plan)).toBe(true);
    expect(allCompanionsOf(plan)).toHaveLength(3);
    expect(companionsOf(plan).map((c) => c.name)).toEqual(["gotenberg", "tika"]);
    expect(companionMemoryMb(plan)).toBe(768);
  });
});

describe("DeployPlanSchema & DeclaredAppSchema companion cross-field rules (Feature 070)", () => {
  it("validates shared volumes, envFrom references, acyclic dependsOn, companion publicPorts, and allPublicPortsOf", () => {
    const plan = makePlan({
      app: {
        ...(BASE_PLAN.app as Record<string, unknown>),
        env: [{ name: "MAIL_RELAY_KEY", source: "user", secret: true }],
        publicPorts: [{ port: 993, protocol: "tcp", purpose: "IMAPS" }],
      },
      storage: {
        volumes: [{ name: "vmail", dir: "vmail" }],
      },
      deploy: { ...(BASE_PLAN.deploy as Record<string, unknown>), strategy: "recreate" },
      companions: [
        makeCompanion({
          name: "rspamd",
          memoryMb: 256,
          volumes: [{ volume: "vmail", target: "/var/vmail", readOnly: true }],
        }),
        makeCompanion({
          name: "postfix",
          memoryMb: 256,
          envFrom: ["MAIL_RELAY_KEY"],
          volumes: [{ volume: "vmail", target: "/var/vmail" }],
          dependsOn: ["db", "rspamd"],
          publicPorts: [{ port: 25, protocol: "tcp", purpose: "SMTP" }],
        }),
      ],
    });
    expect(allPublicPortsOf(plan).map((p) => `${p.port}/${p.protocol}`)).toEqual([
      "993/tcp",
      "25/tcp",
    ]);
    expect(hasMailPublicPorts(plan)).toBe(true);
  });

  it("refuses name collisions with workers/services, unknown volumes/envFrom/dependsOn, and dependency cycles", () => {
    const bad = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      companions: [
        makeCompanion({
          name: "db",
          volumes: [{ volume: "missing", target: "/data" }],
          envFrom: ["UNDECLARED_SECRET"],
          dependsOn: ["ghost"],
        }),
      ],
    });
    const issues = issuesOf(bad);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "companions.0.name" }),
        expect.objectContaining({ path: "companions.0.volumes.0.volume" }),
        expect.objectContaining({ path: "companions.0.envFrom.0" }),
        expect.objectContaining({ path: "companions.0.dependsOn.0" }),
      ]),
    );

    const cyclic = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      companions: [
        makeCompanion({ name: "a", dependsOn: ["b"] }),
        makeCompanion({ name: "b", dependsOn: ["a"] }),
      ],
    });
    expect(issuesOf(cyclic)).toEqual([
      {
        path: "companions.1.dependsOn.0",
        message: "circular dependency detected (a -> b -> a); companion dependsOn must be acyclic",
      },
    ]);
  });

  it("refuses port collisions across app.publicPorts and companions, and requires recreate strategy for companion publicPorts", () => {
    const colliding = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      app: {
        ...(BASE_PLAN.app as Record<string, unknown>),
        publicPorts: [{ port: 25, protocol: "tcp" }],
      },
      deploy: { ...(BASE_PLAN.deploy as Record<string, unknown>), strategy: "recreate" },
      companions: [
        makeCompanion({
          name: "postfix",
          publicPorts: [{ port: 25, protocol: "tcp" }],
        }),
      ],
    });
    expect(issuesOf(colliding)).toEqual([
      {
        path: "companions.0.publicPorts.0.port",
        message:
          "public port 25/tcp is already claimed by app.publicPorts; each public port/protocol pair may be bound by only one container",
      },
    ]);

    const rolling = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      deploy: { ...(BASE_PLAN.deploy as Record<string, unknown>), strategy: "rolling" },
      companions: [
        makeCompanion({
          name: "postfix",
          publicPorts: [{ port: 25, protocol: "tcp" }],
        }),
      ],
    });
    expect(issuesOf(rolling)).toContainEqual(
      expect.objectContaining({
        path: "deploy.strategy",
      }),
    );
  });

  it("refuses companions on serverless, hosting, managed clouds, multi-server copies, scaling/autoscale, and previews", () => {
    const hosting = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      target: { provider: "hosting", panel: "cpanel", webRoot: "public_html", app: "php" },
      services: [],
      companions: [makeCompanion()],
    });
    expect(issuesOf(hosting)).toContainEqual(expect.objectContaining({ path: "companions" }));

    const workers = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      target: {
        provider: "cloudflare-workers",
        mode: "workers-assets",
        render: "static",
        worker: "shop",
        notFound: "single-page-application",
        site: { tool: "none", outputDir: "dist" },
      },
      services: [],
      companions: [makeCompanion()],
    });
    expect(issuesOf(workers)).toContainEqual(expect.objectContaining({ path: "companions" }));

    const preview = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      environment: {
        name: "previews",
        deploySource: { from: "main" },
        previews: {
          zone: "preview.example.com",
          cap: 3,
          ttlDays: 7,
          server: { mode: "dedicated" },
        },
      },
      companions: [makeCompanion()],
    });
    expect(issuesOf(preview)).toContainEqual(
      expect.objectContaining({ path: "environment.previews" }),
    );

    const baseWithComp = makePlan({ companions: [makeCompanion()] });
    const autoscaleCheck = checkAutoscalePolicyForPlan(
      {
        app: baseWithComp.app.name,
        environment: "prod",
        minCopies: 1,
        maxCopies: 2,
        statelessCopies: ["web2"],
        cooldownSeconds: 300,
        monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
        triggers: [
          {
            metric: "cpu_percent" as const,
            scaleOutAbove: 80,
            scaleInBelow: 20,
            sustainedSeconds: 60,
          },
        ],
      },
      baseWithComp,
    );
    expect(autoscaleCheck.ok).toBe(false);
    if (!autoscaleCheck.ok) {
      expect(autoscaleCheck.issues).toContain(
        "statelessCopies: cannot autoscale an app with companion containers (companions)",
      );
    }
  });

  it("validates DeclaredAppSchema with companions (volumes, cycles, and port collisions)", () => {
    const ok = DeclaredAppSchema.parse({
      schemaVersion: 1,
      storage: { volumes: [{ name: "vmail", dir: "vmail" }] },
      companions: [
        makeCompanion({
          name: "postfix",
          volumes: [{ volume: "vmail", target: "/var/vmail" }],
          publicPorts: [{ port: 25, protocol: "tcp" }],
        }),
      ],
    });
    expect(ok.companions).toHaveLength(1);

    const badVol = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      companions: [
        makeCompanion({
          name: "postfix",
          volumes: [{ volume: "missing", target: "/var/vmail" }],
        }),
      ],
    });
    expect(issuesOf(badVol)).toEqual([
      {
        path: "companions.0.volumes.0.volume",
        message: 'references unknown volume "missing"; declare it under storage.volumes first',
      },
    ]);
  });

  it("supports numeric user overrides, refuses CMD-SHELL healthchecks, and caps combined public ports at MAX_PUBLIC_PORTS", () => {
    const withUser = makePlan({
      companions: [makeCompanion({ name: "ml", user: "1000:1000" })],
    });
    expect(withUser.companions?.[0]?.user).toBe("1000:1000");

    const withUidOnly = makePlan({
      companions: [makeCompanion({ name: "ml", user: "1001" })],
    });
    expect(withUidOnly.companions?.[0]?.user).toBe("1001");

    const badUser = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      companions: [makeCompanion({ name: "ml", user: "root" })],
    });
    expect(issuesOf(badUser)).toContainEqual(
      expect.objectContaining({ path: "companions.0.user" }),
    );

    const badShellHc = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      companions: [
        makeCompanion({
          name: "ml",
          healthCheck: { command: ["CMD-SHELL", "curl -f http://localhost:3000"] },
        }),
      ],
    });
    expect(issuesOf(badShellHc)).toContainEqual(
      expect.objectContaining({ path: "companions.0.healthCheck.command.0" }),
    );

    const emptyCmdHc = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      companions: [
        makeCompanion({
          name: "ml",
          healthCheck: { command: ["CMD"] },
        }),
      ],
    });
    expect(issuesOf(emptyCmdHc)).toContainEqual(
      expect.objectContaining({ path: "companions.0.healthCheck.command" }),
    );

    const appPorts = Array.from({ length: 20 }, (_, i) => ({
      port: 20000 + i,
      protocol: "tcp" as const,
    }));
    const compPorts = Array.from({ length: 13 }, (_, i) => ({
      port: 21000 + i,
      protocol: "tcp" as const,
    }));
    const tooManyPorts = DeployPlanSchema.safeParse({
      ...BASE_PLAN,
      app: { ...(BASE_PLAN.app as Record<string, unknown>), publicPorts: appPorts },
      deploy: { ...(BASE_PLAN.deploy as Record<string, unknown>), strategy: "recreate" },
      companions: [makeCompanion({ name: "mail", publicPorts: compPorts })],
    });
    expect(issuesOf(tooManyPorts)).toContainEqual(
      expect.objectContaining({
        path: "companions",
        message: expect.stringContaining("exceeding the limit of 32"),
      }),
    );
  });
});
