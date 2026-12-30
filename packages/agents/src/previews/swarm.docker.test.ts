/**
 * Pull-request previews on a real, throwaway Swarm of two nodes (`swarmNodes`), installed by
 * `provisionOwnSwarmPreviews` and asked through their forced command as GitHub asks: each preview
 * gets a database of its own with its two logins, the release command runs before each version, the
 * seed runs once, a version that fails leaves the one that runs alone, and `down` leaves nothing.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { SWARM_PREVIEW_HELPER_PATH } from "@opscrew/connector-ssh-host";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COMPANION,
  COMPANIONS,
  MINUTES,
  RELEASE,
  type SwarmNodes,
  swarmNodes,
  until,
} from "../provision/__fixtures__/swarm-nodes";
import { recordOwnServer } from "../shared";
import {
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownSwarmPlan,
  PREVIEW_ZONE,
  previewTestPlan,
  projectRunner,
} from "../testing";
import { provisionOwnSwarmPreviews } from "./swarm";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping previews on a Swarm: ${SKIP}.`);

const APP = "shop-preview";
const stackOf = (pr: number) => `opscrew-${APP}-pr-${pr}`;
/** Fails for the version `bad-seed`; otherwise writes itself to the app's table. */
const SEED = `test "$VERSION" != bad-seed && psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qc "insert into starts(kind, version, login) values ('seed', '$VERSION', current_user)"`;

/** The preview environment's plan: a PostgreSQL with two logins, a release command and a seed. */
function previewPlan(): DeployPlan {
  const preview = previewTestPlan();
  const own = ownSwarmPlan();
  return DeployPlanSchema.parse({
    ...preview,
    target: own.target,
    deploy: own.deploy,
    app: { ...own.app, name: APP, releaseCommand: RELEASE, dependsOn: [COMPANION] },
    companions: COMPANIONS,
    services: own.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { logins: "separate", extensions: ["pgcrypto"] } }
        : service,
    ),
    environment: {
      ...preview.environment,
      previews: { ...preview.environment?.previews, cap: 2, seed: SEED },
    },
  });
}

describe.skipIf(SKIP !== undefined)("pull-request previews on a Swarm", () => {
  let nodes: SwarmNodes;

  /** Asks the preview command as GitHub's key does; its last line and its exit code. */
  const ask = async (request: string): Promise<{ exitCode: number; answer: string }> => {
    const { exitCode, stdout } = await nodes.manager.run(
      `SSH_ORIGINAL_COMMAND='${request}' ${SWARM_PREVIEW_HELPER_PATH} ${APP}`,
      { timeoutMs: 20 * MINUTES },
    );
    return { exitCode, answer: stdout.trim().split("\n").pop() ?? "" };
  };
  const digestOf = (image: string) => image.slice(image.indexOf("@") + 1);
  /** What started in the preview `pr`, in order: `<kind>|<version>|<login>`. */
  const starts = (pr: number) =>
    nodes
      .query(stackOf(pr), "select kind, version, login from starts order by at")
      .split("\n")
      .filter((line) => line !== "");
  /** The tasks of the preview `pr` with their state and error, for a failure's message. */
  const tasks = (pr: number) =>
    nodes.onManager(
      ...["stack", "ps", "--no-trunc", "--format", "{{.Name}} {{.CurrentState}} {{.Error}}"],
      stackOf(pr),
    );
  const databaseSays = (pr: number) => {
    try {
      return nodes.onManager("service", "logs", "--raw", "--tail", "20", `${stackOf(pr)}_db`);
    } catch (error) {
      return String(error);
    }
  };
  const started = async (pr: number, line: string) =>
    until(line, () => (starts(pr).includes(line) ? true : undefined), 3).catch((error: Error) => {
      throw new Error(`${error.message}\n${tasks(pr)}\nThe database says: ${databaseSays(pr)}`);
    });

  beforeAll(async () => {
    nodes = await swarmNodes();
    nodes.login();
    const deps = await createTestPhaseDeps({
      environment: "preview",
      runner: projectRunner(`ssh-ed25519 ${ED25519}`),
    });
    const plan = previewPlan();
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
    // The node has no systemd, only the folder its units go to.
    await nodes.manager.run("mkdir -p /etc/systemd/system");
    const provisioned = await provisionOwnSwarmPreviews(
      deps,
      plan,
      { services: { own: { remote: () => nodes.manager } } },
      { repository: { owner: "acme", repo: "shop" } },
    );
    expect(provisioned).toMatchObject({ applied: true });
  }, 20 * MINUTES);
  afterAll(async () => nodes?.remove(), 5 * MINUTES);

  it("starts a preview with its own database, releases before its first start and seeds it", {
    timeout: 25 * MINUTES,
  }, async () => {
    const { exitCode, answer } = await ask(`up 7 ${digestOf(nodes.build("v1"))}`);
    expect(answer).toMatch(
      new RegExp(`^opscrew-swarm-preview: running pr-7-[a-z0-9]{10}\\.${PREVIEW_ZONE}$`),
    );
    expect(exitCode).toBe(0);
    await started(7, "web|v1|app_runtime");
    expect(starts(7).slice(0, 2)).toEqual(["release|v1|app_owner", "web|v1|app_runtime"]);
    expect(starts(7).filter((line) => line.startsWith("seed|"))).toEqual(["seed|v1|app_runtime"]);
    expect(nodes.query(stackOf(7), "select extname from pg_extension")).toContain("pgcrypto");
  });

  it("releases before the next version and doesn't seed again", {
    timeout: 25 * MINUTES,
  }, async () => {
    expect(await ask(`up 7 ${digestOf(nodes.build("v2"))}`)).toMatchObject({ exitCode: 0 });
    await started(7, "web|v2|app_runtime");
    const lines = starts(7);
    expect(lines.indexOf("release|v2|app_owner")).toBeGreaterThan(0);
    expect(lines.indexOf("release|v2|app_owner")).toBeLessThan(lines.indexOf("web|v2|app_runtime"));
    expect(lines.filter((line) => line.startsWith("seed|"))).toEqual(["seed|v1|app_runtime"]);
  });

  it("leaves the version that runs alone when the release command fails", {
    timeout: 25 * MINUTES,
  }, async () => {
    const before = nodes.onManager("service", "ps", "--quiet", `${stackOf(7)}_app`);
    expect(await ask(`up 7 ${digestOf(nodes.build("bad-release"))}`)).toEqual({
      exitCode: 4,
      answer: "opscrew-swarm-preview: failed release",
    });
    expect(nodes.onManager("service", "ps", "--quiet", `${stackOf(7)}_app`)).toBe(before);
    expect(starts(7).some((line) => line.startsWith("web|bad-release"))).toBe(false);
  });

  it("says that a version doesn't start, and that a seed failed", {
    timeout: 25 * MINUTES,
  }, async () => {
    const seed = nodes.build("bad-seed");
    const { exitCode, answer } = await ask(`up 8 ${digestOf(seed)}`);
    expect(answer).toMatch(/^opscrew-swarm-preview: seed-failed pr-8-[a-z0-9]{10}\./);
    expect(exitCode).toBe(5);
    // Its database is its own: nothing of the other preview is in it.
    expect(starts(8).every((line) => line.split("|")[1] === "bad-seed")).toBe(true);
    expect(await ask(`up 8 ${digestOf(nodes.build("broken"))}`)).toEqual({
      exitCode: 4,
      answer: "opscrew-swarm-preview: failed start",
    });
    // The third preview is one too many.
    expect(await ask(`up 9 ${digestOf(seed)}`)).toEqual({
      exitCode: 3,
      answer: "opscrew-swarm-preview: cap 2/2",
    });
  });

  it("removes a preview with its data", { timeout: 10 * MINUTES }, async () => {
    expect(await ask("down 8")).toMatchObject({ exitCode: 0 });
    const label = `label=com.docker.stack.namespace=${stackOf(8)}`;
    expect(nodes.onManager("service", "ls", "--quiet", "--filter", label)).toBe("");
    expect(nodes.onManager("volume", "ls", "--quiet", "--filter", label)).toBe("");
    expect((await ask("list")).answer).toBe("opscrew-swarm-preview: listed 1/2");
    expect(starts(7)).toContain("web|v2|app_runtime");
  });
});
