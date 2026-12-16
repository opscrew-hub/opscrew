// Feature 083 (T8304d): a PHP runtime on a server target. kamal-proxy forwards Caddy's
// X-Forwarded-* headers, checks the app's own health route, waits for the boot's cache warm-up and
// drains for the request timeout; Compose gives the app the same drain, a private /tmp and Octane's
// environment. Standard FrankenPHP (`phpRuntime` left out or `frankenphp`) renders byte for byte
// as before (SC-8301).
import { randomBytes } from "node:crypto";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflare, testContext, testPlan } from "../__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderCompose, renderServerCompose, sqliteVolumeOwner } from "../runtime";
import { pauseRequests, switchApp, switchCopyApp } from "../workflow/switch";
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

/**
 * `shop` as a Laravel app on a Hetzner server, built by `builder`, with `build` added to its
 * `app.build` and `o.deploy` to its `deploy`; on `shop.example.com` unless `o.domain` is false.
 */
function phpPlan(
  builder: Builder,
  build: Record<string, unknown> = {},
  o: {
    domain?: boolean;
    deploy?: Record<string, unknown>;
    copies?: boolean;
    workers?: boolean;
  } = {},
): DeployPlan {
  const base = testPlan(o.domain === false ? {} : { domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: 8080,
      healthPath: "/up",
      releaseCommand: "php artisan migrate --force",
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
          scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } },
          network: {
            range: "10.200.4.0/24",
            members: [
              { name: "app", address: "10.200.4.1", port: 51820, publicKey: wgKey() },
              { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: wgKey() },
            ],
          },
        }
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

describe("Octane's environment", () => {
  it("names Octane's server and HTTPS on a domain", () => {
    expect(phpRuntimeEnvironment(phpPlan("generated-dockerfile", OCTANE))).toEqual({
      OCTANE_SERVER: "frankenphp",
      OCTANE_HTTPS: "true",
    });
  });

  it("leaves OCTANE_HTTPS out without a domain, where the app is served over plain HTTP", () => {
    expect(
      phpRuntimeEnvironment(phpPlan("generated-dockerfile", OCTANE, { domain: false })),
    ).toEqual({ OCTANE_SERVER: "frankenphp" });
  });

  it("is empty for PHP-FPM, which runs no Octane, and for standard FrankenPHP", () => {
    expect(phpRuntimeEnvironment(phpPlan("generated-dockerfile", FPM))).toEqual({});
    expect(phpRuntimeEnvironment(phpPlan("railpack", { phpRuntime: "frankenphp" }))).toEqual({});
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

  it("keeps every other app's flags as they were", () => {
    const deploy = kamalLines(switchApp(phpPlan("railpack"), "", ["false"]))[0];
    expect(deploy).toContain(
      "--health-check-path '/up' --deploy-timeout 60s --drain-timeout 30s --target-timeout 300s",
    );
    expect(deploy).not.toContain("--forward-headers");
  });
});

describe("standard FrankenPHP renders byte for byte as before (SC-8301)", () => {
  const ctx = testContext({ acmeEmail: "ops@example.com", cloudflare: testCloudflare() });
  const files = (plan: DeployPlan) =>
    renderDeployment(plan, ctx).map((file) => ({ path: file.path, content: file.content }));

  it.each<Builder>(["railpack", "generated-dockerfile", "own-dockerfile"])(
    "with phpRuntime frankenphp or left out (%s)",
    (builder) => {
      const omitted = files(phpPlan(builder));
      expect(omitted.length).toBeGreaterThan(0);
      expect(files(phpPlan(builder, { phpRuntime: "frankenphp" }))).toEqual(omitted);
    },
  );

  it("while another runtime changes them, so the comparison covers the files it wires", () => {
    const before = files(phpPlan("generated-dockerfile"));
    const changed = files(phpPlan("generated-dockerfile", FPM))
      .filter((file, i) => file.content !== before[i]?.content)
      .map((file) => file.path);
    expect(changed).toEqual(
      expect.arrayContaining([
        "opscrew/runtime/compose.yaml",
        "opscrew/deploy-steps/deploy-start.sh",
      ]),
    );
  });
});
