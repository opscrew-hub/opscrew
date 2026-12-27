// Feature 083 (T8304d): a PHP runtime on a server target. kamal-proxy forwards Caddy's
// X-Forwarded-* headers, checks the app's own health route, waits for the boot's cache warm-up and
// drains for the request timeout; Compose gives the app the same drain, a private /tmp and Octane's
// environment. Standard FrankenPHP (`phpRuntime` left out or `frankenphp`) renders byte for byte
// as before (SC-8301).
import { randomBytes } from "node:crypto";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderCompose, renderServerCompose, sqliteVolumeOwner } from "../runtime";
import { renderSwarmStack } from "../swarm";
import { localhostPlan } from "../workflow/__fixtures__/plans";
import {
  canaryRollbackCommands,
  copyServerSwitchCommands,
  pauseRequests,
  switchApp,
  switchCopyApp,
} from "../workflow/switch";
import {
  drainSecondsOf,
  PHP_DEPLOY_TIMEOUT_SECONDS,
  PHP_TMPFS,
  phpRuntimeEnvironment,
  phpRuntimeOf,
  stopGraceSecondsOf,
} from "./server";

/** A WireGuard public key, made now. */
const wgKey = () => randomBytes(32).toString("base64");

type Builder = "railpack" | "generated-dockerfile" | "own-dockerfile";

const PROBE: Record<Builder, string> = {
  railpack: "php",
  "generated-dockerfile": "php",
  "own-dockerfile": "none",
};

/** Where {@link phpPlan} deploys: a Hetzner server unless named. */
type Where = "server" | "portainer" | "swarm" | "localhost";

/** The base plan for `where`, on `shop.example.com` unless `domain` is false. */
function basePlan(where: Where, domain: boolean): DeployPlan {
  switch (where) {
    case "server":
      return testPlan(domain ? { domain: "shop.example.com" } : {});
    case "portainer":
      return portainerTestPlan(domain ? {} : { domain: false });
    case "swarm": {
      const base = testPlan({ provider: "own", ...(domain ? { domain: "shop.example.com" } : {}) });
      return DeployPlanSchema.parse({
        ...base,
        target: { ...base.target, swarm: true },
        // A Swarm stack takes no snapshots yet.
        deploy: { ...base.deploy, snapshots: false },
      });
    }
    case "localhost":
      return localhostPlan();
  }
}

/**
 * `shop` as a Laravel app (on a Hetzner server unless `o.where` names another target), built by
 * `builder`, with `build` added to its `app.build` and `o.deploy` to its `deploy`; on
 * `shop.example.com` unless `o.domain` is false; with its release command except on a Swarm,
 * which takes none yet.
 */
function phpPlan(
  builder: Builder,
  build: Record<string, unknown> = {},
  o: {
    domain?: boolean;
    deploy?: Record<string, unknown>;
    copies?: boolean;
    canary?: boolean;
    workers?: boolean;
    where?: Where;
  } = {},
): DeployPlan {
  const where = o.where ?? "server";
  const base = basePlan(where, o.domain !== false);
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: 8080,
      healthPath: "/up",
      ...(where === "swarm" ? {} : { releaseCommand: "php artisan migrate --force" }),
      build: {
        builder,
        chosen: "auto",
        reason: "The test chose it.",
        runtime: { language: "php", version: "8.4" },
        probe: PROBE[builder],
        ...build,
      },
      ...(o.copies ? { servers: ["web-2"] } : {}),
    },
    ...(o.deploy === undefined ? {} : { deploy: { ...base.deploy, ...o.deploy } }),
    ...(o.copies
      ? {
          servers: [
            { name: "web-2", target: { provider: "own", mode: "vps-compose", arch: "amd64" } },
          ],
          scaling: {
            loadBalancer: { kind: "edge", policy: "round_robin" },
            ...(o.canary ? { canary: { enabled: true } } : {}),
          },
          network: {
            range: "10.200.4.0/24",
            members: [
              { name: "app", address: "10.200.4.1", port: 51820, publicKey: wgKey() },
              { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: wgKey() },
            ],
          },
        }
      : o.canary
        ? { scaling: { canary: { enabled: true } } }
        : {}),
    ...(o.workers
      ? {
          processes: {
            workers: [{ name: "queue", command: "php artisan queue:work", source: "library" }],
            cron: [],
          },
        }
      : {}),
  });
}

const FPM = { phpRuntime: "php-fpm" };
const OCTANE = { phpRuntime: "frankenphp-octane" };

type Service = Record<string, unknown> & { environment?: Record<string, string> };

function services(content: string): Record<string, Service> {
  return (parse(content) as { services: Record<string, Service> }).services;
}

/** A Swarm node id as `docker info` reports it, and the stack's options. */
const SWARM = { configs: "file", dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a" } as const;

const CTX = testContext({ acmeEmail: "ops@example.com", cloudflare: testCloudflareAccount() });

/**
 * Every file OpsCrew writes for `plan`, path and content: a Swarm's stack and settings files, or
 * {@link renderDeployment}'s.
 */
function files(plan: DeployPlan): { path: string; content: string }[] {
  if (plan.target.provider === "own" && plan.target.swarm === true) {
    const { stack, configs } = renderSwarmStack(plan, CTX, SWARM);
    return [stack, ...configs].map((file) => ({ path: file.path, content: file.content }));
  }
  return renderDeployment(plan, CTX).map((file) => ({ path: file.path, content: file.content }));
}

/** All of {@link files}' contents, one after the other. */
function allContent(plan: DeployPlan): string {
  return files(plan)
    .map((file) => file.content)
    .join("\n");
}

/** Every `kamal-proxy deploy` and `pause` line of the switch's script. */
function kamalLines(lines: readonly string[]): string[] {
  return lines.filter((line) => / kamal-proxy (deploy|pause) /.test(line));
}

describe("phpRuntimeOf", () => {
  it("is undefined for standard FrankenPHP, named or left out, and for a non-PHP app", () => {
    expect(phpRuntimeOf(phpPlan("railpack"))).toBeUndefined();
    expect(phpRuntimeOf(phpPlan("railpack", { phpRuntime: "frankenphp" }))).toBeUndefined();
    expect(phpRuntimeOf(testPlan())).toBeUndefined();
  });

  it("names the other runtimes", () => {
    expect(phpRuntimeOf(phpPlan("generated-dockerfile", FPM))).toBe("php-fpm");
    expect(phpRuntimeOf(phpPlan("own-dockerfile", OCTANE))).toBe("frankenphp-octane");
  });
});

describe("the drain on a PHP runtime", () => {
  it("covers the request timeout: 60 seconds by default, longer than the plan's 30", () => {
    const plan = phpPlan("generated-dockerfile", FPM);
    expect(drainSecondsOf(plan)).toBe(60);
    expect(stopGraceSecondsOf(plan)).toBe(70);
  });

  it("follows phpRequestTimeoutSeconds, and keeps a longer deploy.drainSeconds", () => {
    expect(
      drainSecondsOf(phpPlan("generated-dockerfile", { ...FPM, phpRequestTimeoutSeconds: 600 })),
    ).toBe(600);
    const longer = phpPlan(
      "generated-dockerfile",
      { ...FPM, phpRequestTimeoutSeconds: 20 },
      { deploy: { drainSeconds: 90 } },
    );
    expect(drainSecondsOf(longer)).toBe(90);
    expect(stopGraceSecondsOf(longer)).toBe(100);
  });

  it("stays the plan's drainSeconds plus 5 for every other app", () => {
    const plan = phpPlan("railpack", {}, { deploy: { drainSeconds: 45 } });
    expect(drainSecondsOf(plan)).toBe(45);
    expect(stopGraceSecondsOf(plan)).toBe(50);
  });
});

/** Octane's names in {@link phpRuntimeEnvironment}, without the worker sizer's. */
const octaneNames = (env: Record<string, string>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("OCTANE_")));

/** The plan as a standalone RoadRunner app, or a Laravel one with Laravel's APP_KEY planned. */
function roadRunnerPlan(laravel: boolean, source: "generated" | "user" = "generated"): DeployPlan {
  // RoadRunner is behind the release gate, so the schema refuses it in a plan for now.
  const plan = phpPlan("generated-dockerfile", FPM);
  return {
    ...plan,
    app: {
      ...plan.app,
      build: { ...plan.app.build, phpRuntime: "roadrunner" } as unknown as NonNullable<
        DeployPlan["app"]["build"]
      >,
      env: laravel ? [{ name: "APP_KEY", secret: true, source }] : [],
    },
  };
}

describe("Octane's environment", () => {
  it("names Octane's server and HTTPS on a domain", () => {
    expect(octaneNames(phpRuntimeEnvironment(phpPlan("generated-dockerfile", OCTANE)))).toEqual({
      OCTANE_SERVER: "frankenphp",
      OCTANE_HTTPS: "true",
    });
  });

  it("leaves OCTANE_HTTPS out without a domain, where the app is served over plain HTTP", () => {
    expect(
      octaneNames(
        phpRuntimeEnvironment(phpPlan("generated-dockerfile", OCTANE, { domain: false })),
      ),
    ).toEqual({ OCTANE_SERVER: "frankenphp" });
  });

  it("names HTTPS on this computer, which serves the app at https://<app>.localhost", () => {
    expect(
      octaneNames(
        phpRuntimeEnvironment(phpPlan("generated-dockerfile", OCTANE, { where: "localhost" })),
      ),
    ).toEqual({
      OCTANE_SERVER: "frankenphp",
      OCTANE_HTTPS: "true",
    });
  });

  it("is empty for PHP-FPM, which runs no Octane, and for standard FrankenPHP", () => {
    expect(octaneNames(phpRuntimeEnvironment(phpPlan("generated-dockerfile", FPM)))).toEqual({});
    expect(phpRuntimeEnvironment(phpPlan("railpack", { phpRuntime: "frankenphp" }))).toEqual({});
  });

  it("names Octane only for a Laravel app on RoadRunner, never for a standalone one", () => {
    expect(octaneNames(phpRuntimeEnvironment(roadRunnerPlan(true)))).toEqual({
      OCTANE_SERVER: "roadrunner",
      OCTANE_HTTPS: "true",
    });
    expect(octaneNames(phpRuntimeEnvironment(roadRunnerPlan(false)))).toEqual({});
    // A key the user gives is still Laravel's (T8309 review N4).
    expect(octaneNames(phpRuntimeEnvironment(roadRunnerPlan(true, "user")))).toEqual({
      OCTANE_SERVER: "roadrunner",
      OCTANE_HTTPS: "true",
    });
  });
});

describe("the worker sizer's environment", () => {
  it("gives every container of OpsCrew's image the sizer's settings, from the plan's fields", () => {
    const env = phpRuntimeEnvironment(
      phpPlan("generated-dockerfile", { ...FPM, phpWorkers: 6, phpMemoryLimitMb: 512 }),
    );
    expect(env).toEqual({
      OPSCREW_PHP_CPU_MULTIPLIER: "4",
      OPSCREW_PHP_RESERVE_MB: "224",
      OPSCREW_PHP_PER_WORKER_MB: "80",
      OPSCREW_PHP_MEMORY_LIMIT: "512M",
      OPSCREW_PHP_FIXED_WORKERS: "6",
    });
    expect(
      phpRuntimeEnvironment(phpPlan("generated-dockerfile", { ...OCTANE, phpWorkerMemoryMb: 128 })),
    ).toMatchObject({ OPSCREW_PHP_PER_WORKER_MB: "128", OPSCREW_PHP_MEMORY_LIMIT: "256M" });
  });

  it("leaves the user's own Dockerfile, which runs no sizer of OpsCrew's, without them", () => {
    expect(phpRuntimeEnvironment(phpPlan("own-dockerfile", OCTANE))).toEqual({
      OCTANE_SERVER: "frankenphp",
      OCTANE_HTTPS: "true",
    });
  });
});

describe("the server's Compose file for a PHP runtime", () => {
  it("gives the app the aligned stop grace, a private /tmp for user 10001 and Octane's environment", () => {
    const all = services(renderCompose(phpPlan("generated-dockerfile", OCTANE)).content);
    const app = all.app as Service;
    expect(app.stop_grace_period).toBe("70s");
    expect(app.tmpfs).toEqual(["/tmp:mode=0700,uid=10001,gid=10001"]);
    expect(PHP_TMPFS).toBe("/tmp:mode=0700,uid=10001,gid=10001");
    expect(app.environment).toMatchObject({
      PORT: "8080",
      OCTANE_SERVER: "frankenphp",
      OCTANE_HTTPS: "true",
    });
    expect(all.release?.environment).toMatchObject({ OCTANE_SERVER: "frankenphp" });
  });

  it("gives the workers Octane's environment too, as every container of the image", () => {
    const all = services(
      renderCompose(phpPlan("generated-dockerfile", OCTANE, { workers: true })).content,
    );
    expect(all.queue?.environment).toMatchObject({ OCTANE_SERVER: "frankenphp" });
  });

  it("leaves /tmp to the user's own Dockerfile, whose user OpsCrew does not know", () => {
    const app = services(renderCompose(phpPlan("own-dockerfile", OCTANE)).content).app as Service;
    expect(app.tmpfs).toBeUndefined();
    expect(app.stop_grace_period).toBe("70s");
    expect(app.environment).toMatchObject({ OCTANE_SERVER: "frankenphp" });
  });

  it("does the same for a web copy on an extra server", () => {
    const plan = phpPlan("generated-dockerfile", FPM, { copies: true });
    const app = services(renderServerCompose(plan, "web-2").content).app as Service;
    expect(app.stop_grace_period).toBe("70s");
    expect(app.tmpfs).toEqual([PHP_TMPFS]);
  });

  it("makes a volume user 10001's, the user the runtime's image runs as", () => {
    expect(sqliteVolumeOwner(phpPlan("generated-dockerfile", FPM))).toBe("10001:10001");
    expect(sqliteVolumeOwner(phpPlan("own-dockerfile", FPM))).toBeUndefined();
  });
});

describe("a PHP runtime in a Portainer or Swarm stack", () => {
  it("gives the Portainer stack's app the aligned stop grace and a private /tmp", () => {
    const plan = phpPlan("generated-dockerfile", OCTANE, { where: "portainer" });
    const all = services(renderPortainerStack(plan, testContext()).content);
    expect(all.app?.stop_grace_period).toBe("70s");
    expect(all.app?.tmpfs).toEqual([PHP_TMPFS]);
    expect(all.app?.environment).toMatchObject({ OCTANE_SERVER: "frankenphp" });
  });

  it("gives the Swarm stack's app the aligned stop grace and a health check that waits for the warm-up", () => {
    const plan = phpPlan("generated-dockerfile", OCTANE, { where: "swarm" });
    const app = services(renderSwarmStack(plan, testContext(), SWARM).stack.content).app;
    expect(app?.stop_grace_period).toBe("70s");
    expect(app?.healthcheck).toMatchObject({ start_period: `${PHP_DEPLOY_TIMEOUT_SECONDS}s` });
    // docker stack deploy can't give a tmpfs the mode, uid and gid a PHP runtime's /tmp needs.
    expect(app?.tmpfs).toBeUndefined();
    expect(app?.environment).toMatchObject({ OCTANE_SERVER: "frankenphp" });
  });

  it("gives every other app's stacks only the plan's own stop grace", () => {
    const portainer = services(
      renderPortainerStack(phpPlan("railpack", {}, { where: "portainer" }), testContext()).content,
    ).app;
    expect(portainer?.stop_grace_period).toBe("35s");
    const swarm = services(
      renderSwarmStack(phpPlan("railpack", {}, { where: "swarm" }), testContext(), SWARM).stack
        .content,
    ).app;
    expect(swarm?.stop_grace_period).toBe("35s");
    expect(swarm?.healthcheck).toMatchObject({ start_period: "30s" });
  });
});

describe("kamal-proxy for a PHP runtime", () => {
  for (const strategy of ["rolling", "recreate"] as const) {
    it(`forwards Caddy's headers, checks /up and waits for the warm-up (${strategy})`, () => {
      const plan = phpPlan("generated-dockerfile", FPM, { deploy: { strategy } });
      const lines = kamalLines(switchApp(plan, " --host shop.example.com", ["false"]));
      const deploy = lines.find((line) => line.includes("kamal-proxy deploy"));
      expect(deploy).toContain(
        `--health-check-path '/up' --deploy-timeout ${PHP_DEPLOY_TIMEOUT_SECONDS}s --drain-timeout 60s --target-timeout 300s --forward-headers`,
      );
      if (strategy === "recreate") {
        expect(lines.some((line) => line.includes("pause shop --drain-timeout 60s"))).toBe(true);
      }
    });
  }

  it("lets a request run as long as phpRequestTimeoutSeconds allows", () => {
    const plan = phpPlan("generated-dockerfile", { ...FPM, phpRequestTimeoutSeconds: 600 });
    const deploy = kamalLines(switchApp(plan, "", ["false"]))[0];
    expect(deploy).toContain("--drain-timeout 600s --target-timeout 600s --forward-headers");
    expect(pauseRequests(plan)).toContain("pause shop --drain-timeout 600s");
  });

  it("does the same on a web copy's own kamal-proxy", () => {
    const plan = phpPlan("generated-dockerfile", FPM, { copies: true });
    const deploy = kamalLines(switchCopyApp(plan, "web-2", "", ["false"]))[0];
    expect(deploy).toContain(
      `--health-check-path '/up' --deploy-timeout ${PHP_DEPLOY_TIMEOUT_SECONDS}s --drain-timeout 60s --target-timeout 300s --forward-headers`,
    );
  });

  it("waits for the warm-up and drains for the request timeout on the canary", () => {
    const plan = phpPlan("generated-dockerfile", FPM, { canary: true });
    const start = allContent(plan);
    expect(start).toContain(
      `rollout deploy shop --target "\${_canary_name#/}:8080" --drain-timeout 60s --deploy-timeout ${PHP_DEPLOY_TIMEOUT_SECONDS}s`,
    );
    expect(start).toContain("rollout remove shop --drain-timeout 60s");
    expect(canaryRollbackCommands(plan).join("\n")).toContain(
      "rollout remove shop --drain-timeout 60s",
    );
  });

  it("re-deploys the old copy with the same flags when the edge's change is rolled back", () => {
    expect(allContent(phpPlan("generated-dockerfile", FPM))).toContain(
      `deploy shop --target "\${_old_name#/}:8080" --host shop.example.com --health-check-path '/up' --deploy-timeout ${PHP_DEPLOY_TIMEOUT_SECONDS}s --drain-timeout 60s --target-timeout 300s --forward-headers`,
    );
  });

  it("names the 120 seconds when a web copy fails its health check", () => {
    const plan = phpPlan("generated-dockerfile", FPM, { copies: true });
    expect(copyServerSwitchCommands(plan, "web-2").join("\n")).toContain(
      `did not pass its health check (GET /up on port 8080) within ${PHP_DEPLOY_TIMEOUT_SECONDS} seconds`,
    );
  });

  it("keeps every other app's flags as they were", () => {
    const deploy = kamalLines(switchApp(phpPlan("railpack"), "", ["false"]))[0];
    expect(deploy).toContain(
      "--health-check-path '/up' --deploy-timeout 60s --drain-timeout 30s --target-timeout 300s",
    );
    expect(deploy).not.toContain("--forward-headers");
    expect(allContent(phpPlan("railpack", {}, { canary: true }))).toContain(
      `rollout deploy shop --target "\${_canary_name#/}:8080" --drain-timeout 30s < /dev/null; then`,
    );
  });
});

describe("standard FrankenPHP renders byte for byte as before (SC-8301)", () => {
  const PLANS: [string, Builder, Parameters<typeof phpPlan>[2]][] = [
    ["railpack", "railpack", {}],
    ["railpack, rolling", "railpack", { deploy: { strategy: "rolling" } }],
    ["railpack, recreate", "railpack", { deploy: { strategy: "recreate" } }],
    ["railpack, web copies and canary", "railpack", { copies: true, canary: true }],
    ["railpack, Portainer", "railpack", { where: "portainer" }],
    ["railpack, own Swarm", "railpack", { where: "swarm" }],
    ["generated Dockerfile", "generated-dockerfile", {}],
    [
      "generated Dockerfile, web copies and canary",
      "generated-dockerfile",
      { copies: true, canary: true },
    ],
    ["generated Dockerfile, own Swarm", "generated-dockerfile", { where: "swarm" }],
    ["own Dockerfile", "own-dockerfile", {}],
    ["own Dockerfile, Portainer", "own-dockerfile", { where: "portainer" }],
  ];

  it.each(PLANS)("with phpRuntime frankenphp or left out (%s)", (_, builder, o) => {
    const omitted = files(phpPlan(builder, {}, o));
    expect(omitted.length).toBeGreaterThan(0);
    expect(files(phpPlan(builder, { phpRuntime: "frankenphp" }, o))).toEqual(omitted);
  });

  it("while another runtime changes them, so the comparison covers the files it wires", () => {
    const before = new Map(
      files(phpPlan("generated-dockerfile")).map((file) => [file.path, file.content]),
    );
    const changed = files(phpPlan("generated-dockerfile", FPM))
      .filter((file) => file.content !== before.get(file.path))
      .map((file) => file.path);
    expect(changed).toEqual(
      expect.arrayContaining([
        "opscrew/runtime/compose.yaml",
        "opscrew/deploy-steps/deploy-start.sh",
      ]),
    );
  });
});
