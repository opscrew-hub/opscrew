import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { portainerImageVersion } from "../portainer-target";
import { portainerTestPlan, TEST_ENV } from "../portainer-target/__fixtures__/plans";
import { withOwnDatabase } from "../workflow/__fixtures__/own-database";
import { withBuild, withProcesses, withSqlite } from "../workflow/__fixtures__/plans";
import { type RenderedSwarmStack, renderSwarmStack, swarmStackEnvKeys } from "./index";

/*
 * Checks every rendered Swarm stack with `docker stack config`, which parses, validates and
 * interpolates it as `docker stack deploy` does (no Swarm needed). Runs only with
 * OPSCREW_DOCKER_TESTS=1; it writes only to its own temporary folder, which it removes.
 */

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const IMAGE = `ghcr.io/acme/shop@sha256:${"ab".repeat(32)}`;

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const help = spawnSync("docker", ["stack", "config", "--help"], { encoding: "utf8" });
  if (help.status !== 0) return "docker stack config is not available";
  return undefined;
}

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping docker stack config: ${reason}`);

/** Runs `docker stack config` on the stack, its config files beside it, every variable set. */
function stackConfig(rendered: RenderedSwarmStack) {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-swarm-stack-"));
  try {
    const stackFile = join(dir, "swarm-stack.yaml");
    writeFileSync(stackFile, rendered.stack.content);
    for (const config of rendered.configs) {
      const file = join(dir, config.path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, config.content);
    }
    const values = Object.fromEntries(
      swarmStackEnvKeys(rendered.stack.content).map((key) => [
        key,
        `value-of-${key.toLowerCase()}`,
      ]),
    );
    const result = spawnSync("docker", ["stack", "config", "-c", stackFile], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ...values },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function noSnapshots(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, deploy: { ...plan.deploy, snapshots: false } });
}

function nonWebPlan(healthCheck: DeployPlan["app"]["healthCheck"] = { kind: "process" }) {
  const base = testPlan();
  const { port: _port, healthPath: _hp, ...restApp } = base.app;
  return noSnapshots(
    DeployPlanSchema.parse({
      ...base,
      app: { ...restApp, healthCheck },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
    }),
  );
}

describe.skipIf(reason !== undefined)("docker stack config (OPSCREW_DOCKER_TESTS=1)", () => {
  const ctx = testContext({ acmeEmail: "ops@example.com" });
  const full = (web: Parameters<typeof portainerTestPlan>[0]) => {
    const base = noSnapshots(portainerTestPlan({ ...web, postgres: true, redis: true }));
    return withProcesses(DeployPlanSchema.parse({ ...base, app: { ...base.app, env: TEST_ENV } }), {
      workers: [{ name: "worker", command: "bin/jobs", count: 2 }],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
    });
  };
  const cases: [string, DeployPlan, { web?: { mode: "none" } }][] = [
    ["caddy, Postgres, Redis, a worker and cron", full({ web: { mode: "caddy" } }), {}],
    ["a tunnel", full({ web: { mode: "tunnel" } }), {}],
    ["the user's proxy", full({ web: { mode: "proxy", port: 8080 } }), {}],
    ...(["nginx", "openlitespeed"] as const).map((edge): [string, DeployPlan, object] => {
      const plan = full({ web: { mode: "caddy" } });
      const target = { ...plan.target, swarm: true, edge };
      return [`${edge} in front of the app`, DeployPlanSchema.parse({ ...plan, target }), {}];
    }),
    [
      "SQLite",
      withSqlite(withBuild(noSnapshots(portainerTestPlan({ web: { mode: "caddy" } })), "railpack")),
      {},
    ],
    ["a non-web app", nonWebPlan(), { web: { mode: "none" } }],
    [
      "a non-web app with a health check of its own",
      nonWebPlan({ kind: "command", command: 'test "$READY" = 1', startPeriodSeconds: 300 }),
      { web: { mode: "none" } },
    ],
    [
      "an app that brings its own database",
      withOwnDatabase(
        withBuild(portainerTestPlan({ postgres: false, web: { mode: "caddy" } }), "railpack"),
        {
          deploy: { snapshots: false },
          volumes: [
            { name: "pgdata", dir: "pgdata" },
            { name: "scratch", dir: "scratch", snapshot: "none" },
          ],
        },
      ),
      {},
    ],
  ];

  it("gives an app variable named OPSCREW_… its own value under its own name (#670)", () => {
    const base = full({ web: { mode: "tunnel" } });
    const names = ["OPSCREW_DB_PASSWORD", "COMPOSE_PROJECT_NAME"];
    const env = names.map((name) => ({ name, secret: true, source: "user" as const }));
    const plan = DeployPlanSchema.parse({ ...base, app: { ...base.app, env } });
    const result = stackConfig(
      renderSwarmStack(plan, ctx, { configs: "file", dataNodeId: NODE, image: IMAGE }),
    );
    expect(result.stderr).toBe("");
    for (const name of names) {
      expect(result.stdout).toContain(`${name}: value-of-opscrew_appenv_${name.toLowerCase()}`);
    }
    expect(result.stdout).toContain("POSTGRES_PASSWORD: value-of-opscrew_db_password");
  });

  for (const configs of ["file", "external"] as const) {
    for (const [name, plan, options] of cases) {
      it(`accepts the stack for ${name} with ${configs} configs`, () => {
        const rendered = renderSwarmStack(plan, ctx, {
          configs,
          dataNodeId: NODE,
          image: IMAGE,
          ...options,
        });
        const result = stackConfig(rendered);
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`node.id == ${NODE}`);
        if (plan.app.healthCheck?.kind === "process") {
          expect(result.stdout).toMatch(/healthcheck:\n\s+disable: true/);
        }
        if (options.web?.mode === "none") {
          expect(result.stdout).not.toContain("docker.sock");
          return;
        }
        // The stamp's version, and Caddy reading it from the stamp's volume.
        expect(result.stdout).toContain(`OPSCREW_APP_VERSION: ${portainerImageVersion(IMAGE)}`);
        expect(result.stdout).toContain(`OPSCREW_APP_IMAGE: ${IMAGE}`);
        expect(result.stdout).toContain("target: /srv/opscrew-version");
        // swarm-status, the one service with Docker's socket, on a manager.
        expect(result.stdout.match(/source: \/var\/run\/docker\.sock/g)).toHaveLength(1);
        expect(result.stdout).toContain("node.role == manager");
      });
    }
  }
});
