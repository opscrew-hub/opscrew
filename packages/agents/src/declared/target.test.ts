import {
  type DeclaredApp,
  DeclaredAppSchema,
  DeployPlanSchema,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { makeFacts, sitePlan, testPlan } from "../testing";
import { applyDeclared } from "./apply";
import { declaredForTarget } from "./target";

const FULL: DeclaredApp = {
  schemaVersion: 1,
  app: {
    port: 8080,
    healthPath: "/healthz",
    healthTimeoutSeconds: 300,
    releaseTimeoutMinutes: 90,
    buildContext: "apps/web",
    dockerfile: "Dockerfile.prod",
    releaseCommand: "npm run migrate",
    memoryMb: 1024,
    maxBodyMb: 50,
    env: [{ name: "APP_MODE", optional: true }],
    build: { builder: "railpack", runtime: { language: "node", version: "22" }, probe: "bash" },
  },
  processes: {
    workers: [{ name: "worker", command: "node worker.js" }],
    cron: [{ name: "nightly", schedule: "@daily", command: "node cleanup.js" }],
  },
  services: [{ kind: "postgres" }],
  storage: { sqlite: { dir: "data" }, files: { dir: "uploads" } },
};

describe("declaredForTarget (066 T6604)", () => {
  it("returns undefined and no lines when no fragment exists", () => {
    expect(declaredForTarget(undefined, "managed-cloud", "AWS", "opscrew/declared.yaml")).toEqual({
      declared: undefined,
      notUsed: [],
    });
  });

  it("keeps only port, healthPath, releaseCommand and env on managed clouds and reports the rest as not used", () => {
    const result = declaredForTarget(FULL, "managed-cloud", "AWS", "opscrew/declared.yaml");
    expect(result.declared).toEqual({
      schemaVersion: 1,
      app: {
        port: 8080,
        healthPath: "/healthz",
        releaseCommand: FULL.app?.releaseCommand,
        env: [{ name: "APP_MODE", optional: true }],
      },
    });
    expect(result.notUsed).toEqual([
      "app.healthTimeoutSeconds from opscrew/declared.yaml is not used on AWS.",
      "app.releaseTimeoutMinutes from opscrew/declared.yaml is not used on AWS.",
      "app.buildContext from opscrew/declared.yaml is not used on AWS.",
      "app.dockerfile from opscrew/declared.yaml is not used on AWS.",
      "app.memoryMb from opscrew/declared.yaml is not used on AWS.",
      "app.maxBodyMb from opscrew/declared.yaml is not used on AWS.",
      "app.build from opscrew/declared.yaml is not used on AWS.",
      "processes from opscrew/declared.yaml is not used on AWS.",
      "services from opscrew/declared.yaml is not used on AWS.",
      "storage from opscrew/declared.yaml is not used on AWS.",
    ]);
  });

  it("keeps app.build's PHP fields on managed clouds and reports its other fields (083 T8311)", () => {
    const declared: DeclaredApp = {
      schemaVersion: 1,
      app: {
        build: {
          builder: "railpack",
          phpRuntime: "php-fpm",
          phpRequestTimeoutSeconds: 25,
        },
      },
    };
    const result = declaredForTarget(declared, "managed-cloud", "Azure", "opscrew/declared.yaml");
    expect(result.declared).toEqual({
      schemaVersion: 1,
      app: { build: { phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 25 } },
    });
    expect(result.notUsed).toEqual([
      "app.build.builder from opscrew/declared.yaml is not used on Azure.",
    ]);
    // Elsewhere app.build goes whole, as before.
    expect(
      declaredForTarget(declared, "serverless", "Cloudflare", "opscrew/declared.yaml").notUsed,
    ).toEqual(["app.build from opscrew/declared.yaml is not used on Cloudflare."]);
  });

  it("returns undefined declared when managed cloud strips every declared field", () => {
    const onlyServices: DeclaredApp = { schemaVersion: 1, services: [{ kind: "postgres" }] };
    const result = declaredForTarget(
      onlyServices,
      "managed-cloud",
      "Google Cloud",
      "opscrew/declared.yaml",
    );
    expect(result.declared).toBeUndefined();
    expect(result.notUsed).toEqual([
      "services from opscrew/declared.yaml is not used on Google Cloud.",
    ]);
  });

  it("keeps the jobs on a route where OpsCrew calls those, and names the others (110)", () => {
    const call = { name: "call", schedule: "@daily", route: "/api/call" };
    const report = { name: "report", schedule: "@daily", command: "node r.js" };
    const of = (cron: unknown[]) =>
      declaredForTarget(
        DeclaredAppSchema.parse({ schemaVersion: 1, processes: { cron } }),
        "managed-cloud",
        "AWS",
        "d.yaml",
        { workers: false, cron: false, routes: true },
      );
    const both = of([call, report]);
    expect(both.declared?.processes?.cron).toMatchObject([call]);
    expect(both.notUsed).toEqual([
      "processes.cron (report, a command) from d.yaml is not used on AWS.",
    ]);
    expect(of([call]).notUsed).toEqual([]);
    expect(of([report]).declared).toBeUndefined();
    expect(of([report]).notUsed).toHaveLength(1);
  });

  it("keeps the declared workers where the cloud runs them, and reports the cron jobs (#540)", () => {
    const worker = { name: "mailer", command: "node m.js" };
    const cron = { name: "report", schedule: "@daily", command: "node r.js" };
    const of = (processes: DeclaredApp["processes"]) =>
      declaredForTarget({ schemaVersion: 1, processes }, "managed-cloud", "AWS", "d.yaml", {
        workers: true,
      });
    expect(of({ workers: [worker], cron: [cron] })).toEqual({
      declared: { schemaVersion: 1, processes: { workers: [worker] } },
      notUsed: ["processes.cron from d.yaml is not used on AWS."],
    });
    expect(of({ workers: [worker] }).notUsed).toEqual([]);
    expect(of({ cron: [cron] }).declared).toBeUndefined();
    const server = declaredForTarget(
      { schemaVersion: 1, processes: { workers: [worker], cron: [cron] } },
      "managed-cloud",
      "AWS",
      "d.yaml",
      { workers: true, cron: true },
    );
    expect(server.declared?.processes).toEqual({ workers: [worker], cron: [cron] });
    expect(server.notUsed).toEqual([]);
  });

  it("strips processes, services, storage and image-only fields on serverless targets", () => {
    const result = declaredForTarget(
      FULL,
      "serverless",
      "Cloudflare's hosting",
      "opscrew/declared.yaml",
    );
    expect(result.declared).toEqual({
      schemaVersion: 1,
      app: {
        port: 8080,
        healthPath: "/healthz",
        buildContext: "apps/web",
        env: [{ name: "APP_MODE", optional: true }],
      },
    });
    expect(result.notUsed).toContain(
      "processes from opscrew/declared.yaml is not used on Cloudflare's hosting.",
    );
    expect(result.notUsed).toContain(
      "services from opscrew/declared.yaml is not used on Cloudflare's hosting.",
    );
    expect(result.notUsed).toContain(
      "storage from opscrew/declared.yaml is not used on Cloudflare's hosting.",
    );
    expect(result.notUsed).toContain(
      "app.releaseCommand from opscrew/declared.yaml is not used on Cloudflare's hosting.",
    );
  });

  it("also strips app.port and app.healthPath on static serverless targets", () => {
    const result = declaredForTarget(
      FULL,
      "serverless-static",
      "GitHub Pages",
      "opscrew/declared.yaml",
    );
    expect(result.declared).toEqual({
      schemaVersion: 1,
      app: {
        buildContext: "apps/web",
        env: [{ name: "APP_MODE", optional: true }],
      },
    });
    expect(result.notUsed).toContain(
      "app.port from opscrew/declared.yaml is not used on GitHub Pages.",
    );
    expect(result.notUsed).toContain(
      "app.healthPath from opscrew/declared.yaml is not used on GitHub Pages.",
    );
  });

  it("strips processes, services and image-only fields on hosting accounts while keeping storage", () => {
    const result = declaredForTarget(FULL, "hosting", "a hosting account", "opscrew/declared.yaml");
    expect(result.declared?.storage).toEqual(FULL.storage);
    expect(result.declared?.app?.releaseCommand).toBe("npm run migrate");
    expect(result.declared?.processes).toBeUndefined();
    expect(result.declared?.services).toBeUndefined();
    expect(result.notUsed).toContain(
      "processes from opscrew/declared.yaml is not used on a hosting account.",
    );
    expect(result.notUsed).toContain(
      "services from opscrew/declared.yaml is not used on a hosting account.",
    );
  });

  it("strips storage.volumes on hosting accounts while keeping sqlite and files (069, FR-6905)", () => {
    const withVolumes: DeclaredApp = {
      schemaVersion: 1,
      storage: {
        files: { dir: "uploads" },
        volumes: [{ name: "media", dir: "media" }],
      },
    };
    const result = declaredForTarget(
      withVolumes,
      "hosting",
      "a hosting account",
      "opscrew/declared.yaml",
    );
    expect(result.declared?.storage).toEqual({ files: { dir: "uploads" } });
    expect(result.notUsed).toEqual([
      "storage.volumes from opscrew/declared.yaml is not used on a hosting account.",
    ]);

    const onlyVolumes = declaredForTarget(
      { schemaVersion: 1, storage: { volumes: [{ name: "media", dir: "media" }] } },
      "hosting",
      "a hosting account",
      "opscrew/declared.yaml",
    );
    expect(onlyVolumes.declared).toBeUndefined();
    expect(onlyVolumes.notUsed).toEqual([
      "storage.volumes from opscrew/declared.yaml is not used on a hosting account.",
    ]);
  });

  it("strips app.capAdd on serverless, hosting and managed-cloud targets, which run no container of the app", () => {
    const withCaps: DeclaredApp = {
      schemaVersion: 1,
      app: { port: 8080, capAdd: ["CHOWN", "SETUID"] },
    };
    for (const [kind, label] of [
      ["hosting", "a hosting account"],
      ["serverless", "Cloudflare hosting"],
      ["serverless-static", "GitHub Pages"],
      ["managed-cloud", "AWS"],
    ] as const) {
      const result = declaredForTarget(withCaps, kind, label, "opscrew/declared.yaml");
      expect(result.declared?.app?.capAdd).toBeUndefined();
      expect(result.notUsed).toContain(
        `app.capAdd from opscrew/declared.yaml is not used on ${label}.`,
      );
    }
  });

  it("keeps app.streaming where a server runs the app, and says a site host doesn't use it", () => {
    const streams: DeclaredApp = { schemaVersion: 1, app: { port: 8000, streaming: true } };
    const on = (kind: Parameters<typeof declaredForTarget>[1]) =>
      declaredForTarget(streams, kind, "the target", "opscrew/declared.yaml");
    for (const kind of ["hosting", "managed-cloud"] as const) {
      expect(on(kind).declared?.app?.streaming).toBe(true);
      expect(on(kind).notUsed).toEqual([]);
    }
    for (const kind of ["serverless", "serverless-static"] as const) {
      expect(on(kind).declared?.app?.streaming).toBeUndefined();
      expect(on(kind).notUsed).toContain(
        "app.streaming from opscrew/declared.yaml is not used on the target.",
      );
    }
  });

  it("strips companions on serverless, hosting, and managed-cloud targets with a clear note (070, FR-7006)", () => {
    const withCompanions: DeclaredApp = {
      schemaVersion: 1,
      app: { dependsOn: ["ml"] },
      companions: [
        {
          name: "ml",
          image: {
            repository: "ghcr.io/immich-app/immich-machine-learning",
            tag: "v1.118.0",
            digest: `sha256:${"a".repeat(64)}`,
          },
          memoryMb: 512,
          enabled: true,
          readOnlyRoot: false,
        },
      ],
    };
    for (const [kind, label] of [
      ["hosting", "a hosting account"],
      ["serverless", "Cloudflare hosting"],
      ["managed-cloud", "AWS"],
    ] as const) {
      const result = declaredForTarget(withCompanions, kind, label, "opscrew/declared.yaml");
      expect(result.declared).toBeUndefined();
      expect(result.notUsed).toEqual([
        `app.dependsOn from opscrew/declared.yaml is not used on ${label}.`,
        `companions from opscrew/declared.yaml is not used on ${label}.`,
      ]);
    }
  });

  it("strips the game's console where the game-server agent cannot run, with a clear note (162)", () => {
    const withGame: DeclaredApp = { schemaVersion: 1, game: { console: "linuxgsm" } };
    for (const [kind, label] of [
      ["hosting", "a hosting account"],
      ["serverless", "Cloudflare hosting"],
      ["managed-cloud", "AWS"],
    ] as const) {
      const result = declaredForTarget(withGame, kind, label, "opscrew/declared.yaml");
      expect(result.declared).toBeUndefined();
      expect(result.notUsed).toEqual([`game from opscrew/declared.yaml is not used on ${label}.`]);
    }
  });

  it("never strips app.single on any target so design refuses unsupported targets plainly (#623)", () => {
    const withSingle: DeclaredApp = { schemaVersion: 1, app: { single: true } };
    for (const [kind, label] of [
      ["hosting", "a hosting account"],
      ["serverless", "Cloudflare hosting"],
      ["serverless-static", "GitHub Pages"],
      ["managed-cloud", "AWS"],
    ] as const) {
      const result = declaredForTarget(withSingle, kind, label, "opscrew/declared.yaml");
      expect(result.declared?.app?.single).toBe(true);
      expect(result.notUsed).toEqual([]);
    }
  });
});

describe("applyDeclared app.migrations following declared releaseCommand (066 T6604)", () => {
  const knexMigrations = {
    tool: "knex" as const,
    status: "npx knex migrate:list",
    down: "npx knex migrate:down",
  };

  function knexFacts(): ProjectFacts {
    return makeFacts({
      build: {
        releaseCommand: "npx knex migrate:latest",
        migrations: knexMigrations,
      },
    });
  }

  function knexPlan() {
    const base = testPlan();
    return DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        releaseCommand: "npx knex migrate:latest",
        migrations: knexMigrations,
      },
    });
  }

  it("drops detected app.migrations when declared.yaml overrides releaseCommand to a different command", () => {
    const { plan } = applyDeclared(
      knexPlan(),
      { schemaVersion: 1, app: { releaseCommand: "./scripts/custom-migrate.sh" } },
      knexFacts(),
    );
    expect(plan.app.releaseCommand).toBe("./scripts/custom-migrate.sh");
    expect(plan.app.migrations).toBeUndefined();
  });

  it("keeps app.migrations when declared.yaml declares the same releaseCommand detection found", () => {
    const { plan } = applyDeclared(
      knexPlan(),
      { schemaVersion: 1, app: { releaseCommand: "npx knex migrate:latest" } },
      knexFacts(),
    );
    expect(plan.app.releaseCommand).toBe("npx knex migrate:latest");
    expect(plan.app.migrations).toEqual(knexMigrations);
  });

  it("preserves hand-written app.migrations from previousApp when declared releaseCommand matches, even when equal to detection", () => {
    const base = testPlan();
    const planWithPrevious = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        releaseCommand: "./scripts/custom-migrate.sh",
        migrations: knexMigrations,
      },
    });
    const { plan } = applyDeclared(
      knexPlan(),
      { schemaVersion: 1, app: { releaseCommand: "./scripts/custom-migrate.sh" } },
      knexFacts(),
      planWithPrevious.app,
    );
    expect(plan.app.releaseCommand).toBe("./scripts/custom-migrate.sh");
    expect(plan.app.migrations).toEqual(knexMigrations);
  });
});

// #629: the one security setting an app declares.
describe("security.probeRule", () => {
  const declared: DeclaredApp = { schemaVersion: 1, security: { probeRule: "root" } };

  it("is kept on every target, and design puts it in the plan", () => {
    for (const kind of ["managed-cloud", "serverless", "serverless-static", "hosting"] as const) {
      expect(declaredForTarget(declared, kind, "AWS", "opscrew/declared.yaml")).toEqual({
        declared,
        notUsed: [],
      });
    }
    const proxied = testPlan({ domain: "cloud.example.com" });
    const { plan, lines } = applyDeclared(proxied, declared, makeFacts());
    expect(plan.security.probeRule).toBe("root");
    expect(lines).toEqual([]);
    expect(applyDeclared(testPlan(), { schemaVersion: 1 }, makeFacts()).plan.security).toEqual(
      testPlan().security,
    );
  });

  it("waits in the plan while no edge is in front of the app, and design says so", () => {
    const proxied = testPlan({ domain: "cloud.example.com" });
    for (const base of [{ ...proxied, dns: { ...proxied.dns, proxied: false } }, testPlan()]) {
      const { plan, lines } = applyDeclared(base, declared, makeFacts());
      expect(plan.security.probeRule).toBe("root");
      expect(lines).toEqual([
        "security.probeRule from opscrew/declared.yaml changes nothing yet: no edge with OpsCrew's probe rule is in front of this app. It counts once Cloudflare's proxy, another edge or, on AWS, CloudFront is.",
      ]);
    }
  });

  it("is said to be unused where OpsCrew has no probe rule", () => {
    const pages = sitePlan({ provider: "github-pages" });
    const { plan, lines } = applyDeclared(pages, declared, makeFacts());
    expect(plan.security).toEqual(pages.security);
    expect(lines).toEqual([
      "security.probeRule from opscrew/declared.yaml is not used: OpsCrew puts no probe rule in front of this app.",
    ]);
  });

  it("is refused, with the file's name, when plan.yaml turned the probe rule off", () => {
    const base = testPlan();
    const off = { ...base, security: { ...base.security, wafCustomRules: false } };
    expect(() => applyDeclared(off, declared, makeFacts())).toThrow(
      /opscrew\/declared\.yaml[\s\S]*security\.probeRule: can't go with security\.wafCustomRules: false/,
    );
  });
});
