/**
 * One-time setups and the release command on a real, throwaway Swarm of two nodes (`swarmNodes`,
 * #619): the database gets its two logins, the release command runs to its end with the owner's
 * before the new version starts, and a failed one leaves the version that runs alone.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import type { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordOwnServer } from "../shared";
import {
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownSwarmPlan,
  projectRunner,
  type TestPhaseDeps,
} from "../testing";
import { verifyOwnSwarmStack } from "../verify/own-swarm";
import { MINUTES, type SwarmNodes, swarmNodes, until } from "./__fixtures__/swarm-nodes";
import { provisionOwnSwarm } from "./own-swarm";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping a Swarm's release command: ${SKIP}.`);

const STACK = "opscrew-shop";

describe.skipIf(SKIP !== undefined)("one-time setups and the release command on a Swarm", () => {
  let nodes: SwarmNodes;
  let deps: TestPhaseDeps;
  const base = ownSwarmPlan();
  const plan = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, releaseCommand: "sh /app/migrate.sh" },
    services: base.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { logins: "separate", extensions: ["pgcrypto"] } }
        : service,
    ),
  });
  const own = { remote: () => nodes.manager };
  const provision = (image: string) =>
    provisionOwnSwarm(
      deps,
      plan,
      { services: { own } },
      {
        image,
        build: undefined,
        private: true,
        write: async () => undefined,
        publish: async () => ({
          branch: "main",
          base: "main",
          published: false,
          pushed: false,
          storedNow: false,
        }),
      },
    );
  /** What started, in order: `<kind>|<version>|<login>`. */
  const starts = () => nodes.query(STACK, "select kind, version, login from starts order by at");
  const failed = async () => {
    const checks = await verifyOwnSwarmStack(deps, plan, { own });
    return checks.filter(({ status }) => status !== "pass").map(({ message }) => message);
  };
  const appTasks = () => nodes.onManager("service", "ps", "--quiet", `${STACK}_app`);
  const environment = (service: string) =>
    nodes.onManager(
      "service",
      "inspect",
      "--format",
      "{{json .Spec.TaskTemplate.ContainerSpec.Env}}",
      `${STACK}_${service}`,
    );

  beforeAll(async () => {
    nodes = await swarmNodes();
    nodes.login();
    deps = await createTestPhaseDeps({ runner: projectRunner(`ssh-ed25519 ${ED25519}`) });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await recordOwnServer(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      hostKey: ED25519_FINGERPRINT,
      swarm: true,
    });
  }, 15 * MINUTES);
  afterAll(async () => nodes?.remove(), 5 * MINUTES);

  it("makes the two logins and the extension, and releases before the app's first start", {
    timeout: 25 * MINUTES,
  }, async () => {
    expect(await provision(nodes.build("v1"))).toMatchObject({ stackApplied: true });
    await until("the first start", () => (starts().includes("web|v1") ? true : undefined));
    expect(starts().split("\n").slice(0, 2)).toEqual([
      "release|v1|app_owner",
      "web|v1|app_runtime",
    ]);
    expect(nodes.query(STACK, "select extname from pg_extension order by 1")).toContain("pgcrypto");
    expect(environment("app")).not.toContain("app_owner");
    // At rest the service holds no login, and its output is still there.
    expect(environment("release")).not.toContain("app_owner");
    expect(nodes.onManager("service", "logs", "--raw", `${STACK}_release`)).toContain(
      "migrating to v1",
    );
    expect(await failed()).toEqual([]);
  });

  it("runs the next version's release command before that version, and the setup again", {
    timeout: 25 * MINUTES,
  }, async () => {
    expect(await provision(nodes.build("v2"))).toMatchObject({ stackApplied: true });
    await until("v2's start", () => (starts().includes("web|v2") ? true : undefined));
    const lines = starts().split("\n");
    expect(lines.indexOf("release|v2|app_owner")).toBeGreaterThan(0);
    expect(lines.indexOf("release|v2|app_owner")).toBeLessThan(lines.indexOf("web|v2|app_runtime"));
    expect(await failed()).toEqual([]);
  });

  it("leaves the version that runs alone when the release command fails, then takes the fix", {
    timeout: 25 * MINUTES,
  }, async () => {
    const before = appTasks();
    const error = (await provision(nodes.build("bad-release")).then(
      () => new Error(`it went on: ${deps.reporter.text()}`),
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(error.message).toContain("failed with exit code 3");
    expect(error.message).toContain("column exists");
    expect(error.message).not.toContain("migrating to v2");
    expect(nodes.site()).toBe("v2");
    expect(appTasks()).toBe(before);
    expect(environment("release")).toContain("OPSCREW_RELEASE=skip");
    expect((await failed()).join(" ")).toContain("stopped before the app's new version");

    expect(await provision(nodes.build("v3"))).toMatchObject({ stackApplied: true });
    await until("v3's site", () => (nodes.site() === "v3" ? true : undefined));
    expect(starts()).not.toContain("web|bad-release");
    expect(await failed()).toEqual([]);
  });
});
