/**
 * Pull-request previews on a real, throwaway Swarm of two nodes (`swarmNodes`), installed by
 * `provisionOwnSwarmPreviews` and asked through their forced command as GitHub asks: each preview
 * gets a database of its own with its two logins, the release command runs before each version, the
 * seed runs once, a version that fails leaves the one that runs alone, and `down` leaves nothing.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { SWARM_PREVIEW_HELPER_PATH } from "@opscrew/connector-ssh-host";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINUTES, type SwarmNodes, swarmNodes, until } from "../provision/__fixtures__/swarm-nodes";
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

/**
 * The preview environment's plan with a PostgreSQL and a seed: with `steps` one with two logins and
 * a release command too.
 */
function previewPlan(steps: boolean): DeployPlan {
  const preview = previewTestPlan();
  const own = ownSwarmPlan();
  const environment = {
    ...preview.environment,
    previews: { ...preview.environment?.previews, cap: 2, seed: SEED },
  };
  if (!steps) {
    return DeployPlanSchema.parse({
      ...preview,
      target: own.target,
      deploy: own.deploy,
      app: { ...own.app, name: APP },
      services: own.services,
      environment,
    });
  }
  return DeployPlanSchema.parse({
    ...preview,
    target: own.target,
    deploy: own.deploy,
    app: { ...own.app, name: APP, releaseCommand: "sh /app/migrate.sh" },
    services: own.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { logins: "separate", extensions: ["pgcrypto"] } }
        : service,
    ),
    environment,
  });
}

const digestOf = (image: string) => image.slice(image.indexOf("@") + 1);

/** Makes the login `ops` on the manager, which isn't root and may use its Docker, signed in to it. */
const MAKE_OPS = [
  "set -e",
  // Docker's image has the group already.
  "grep -q '^docker:' /etc/group || addgroup -S docker",
  "chgrp docker /var/run/docker.sock",
  "adduser -D ops",
  "addgroup ops docker",
  "cp -r /root/.docker /home/ops/.docker",
  "chown -R ops:ops /home/ops/.docker",
].join("\n");

/**
 * A throwaway Swarm with the previews of `plan` installed for the login `user`, and what a test asks
 * of them.
 */
async function previewSwarm(plan: DeployPlan, user: "root" | "ops") {
  const nodes = await swarmNodes();
  /** Runs the preview command as `user`. */
  const command = async (text: string) =>
    nodes.manager.run(user === "root" ? text : `su ${user} -c "${text}"`, {
      timeoutMs: 20 * MINUTES,
    });
  /** Asks it as GitHub's key does; its last line and its exit code. */
  const ask = async (request: string): Promise<{ exitCode: number; answer: string }> => {
    const { exitCode, stdout } = await command(
      `SSH_ORIGINAL_COMMAND='${request}' ${SWARM_PREVIEW_HELPER_PATH} ${APP}`,
    );
    return { exitCode, answer: stdout.trim().split("\n").pop() ?? "" };
  };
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

  nodes.login();
  if (user === "ops") expect((await nodes.manager.run(MAKE_OPS)).exitCode).toBe(0);
  const deps = await createTestPhaseDeps({
    environment: "preview",
    runner: projectRunner(`ssh-ed25519 ${ED25519}`),
  });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await recordOwnServer(deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user,
    agent: true,
    reachable: true,
    serve: "dns-only",
    hostKey: ED25519_FINGERPRINT,
    swarm: true,
  });
  // The node has no systemd, only the folder its units go to.
  await nodes.manager.run("mkdir -p /etc/systemd/system");
  const install = async () =>
    expect(
      await provisionOwnSwarmPreviews(
        deps,
        plan,
        { services: { own: { remote: () => nodes.manager } } },
        { repository: { owner: "acme", repo: "shop" } },
      ),
    ).toMatchObject({ applied: true });
  await install().catch(async (error) => {
    await nodes.remove();
    throw error;
  });
  return { nodes, ask, command, starts, started };
}
type PreviewSwarm = Awaited<ReturnType<typeof previewSwarm>>;

describe.skipIf(SKIP !== undefined)("a pull-request preview with a database on a Swarm", () => {
  let swarm: PreviewSwarm;
  beforeAll(async () => {
    swarm = await previewSwarm(previewPlan(false), "ops");
    // The `flock` of a server's Linux, where the other tests have BusyBox's.
    await swarm.nodes.manager.run("apk add --no-cache flock");
  }, 20 * MINUTES);
  afterAll(async () => swarm?.nodes.remove(), 5 * MINUTES);

  it("starts with a password of its own and is seeded, for a login that isn't root", {
    timeout: 25 * MINUTES,
  }, async () => {
    const { nodes, ask, command, started } = swarm;
    expect(await ask(`up 7 ${digestOf(nodes.build("v1"))}`)).toMatchObject({ exitCode: 0 });
    await started(7, "web|v1|app");
    await started(7, "seed|v1|app");
    // The hourly cleanup, which has nothing to do yet, runs as the same login.
    expect((await command(`${SWARM_PREVIEW_HELPER_PATH} ${APP} gc`)).exitCode).toBe(0);
    expect(await ask("down 7")).toEqual({
      exitCode: 0,
      answer: "opscrew-swarm-preview: removed 7",
    });
  });
});

describe.skipIf(SKIP !== undefined)("a pull-request preview's steps on a Swarm", () => {
  let swarm: PreviewSwarm;
  let nodes: SwarmNodes;
  let ask: PreviewSwarm["ask"];
  let starts: PreviewSwarm["starts"];
  let started: PreviewSwarm["started"];
  let v1: string;
  beforeAll(async () => {
    swarm = await previewSwarm(previewPlan(true), "root");
    ({ nodes, ask, starts, started } = swarm);
  }, 20 * MINUTES);
  afterAll(async () => swarm?.nodes.remove(), 5 * MINUTES);

  it("starts a preview with its own database, releases before its first start and seeds it", {
    timeout: 25 * MINUTES,
  }, async () => {
    v1 = digestOf(nodes.build("v1"));
    const { exitCode, answer } = await ask(`up 7 ${v1}`);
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
    // Swarm keeps a running preview's stopped tasks, and their images with them, until it goes: the
    // first version's image can't be built anew here.
    expect(nodes.containersOf(stackOf(8))).not.toEqual([]);
    // Someone else's stack under a preview's name stays, whatever GitHub asks.
    const foreign = stackOf(5);
    await nodes.manager.run(
      `printf 'services:\\n  web:\\n    image: ${IMAGES.alpine.ref}\\n    command: ["sleep", "600"]\\n' > /tmp/foreign.yaml && docker stack deploy -c /tmp/foreign.yaml ${foreign}`,
    );
    for (const request of ["down 5", `up 5 ${v1}`]) {
      expect(await ask(request)).toEqual({
        exitCode: 2,
        answer: "opscrew-swarm-preview: refused label",
      });
    }
    expect(nodes.onManager("stack", "services", "--quiet", foreign)).not.toBe("");
    nodes.onManager("stack", "rm", foreign);

    expect(await ask("down 8")).toMatchObject({ exitCode: 0 });
    const label = `label=com.docker.stack.namespace=${stackOf(8)}`;
    expect(nodes.onManager("service", "ls", "--quiet", "--filter", label)).toBe("");
    expect(nodes.onManager("volume", "ls", "--quiet", "--filter", label)).toBe("");
    // The other node removes its containers on its own, a moment later.
    await until(`nothing left of preview 8: ${nodes.containersOf(stackOf(8)).join(", ")}`, () =>
      nodes.containersOf(stackOf(8)).length === 0 ? true : undefined,
    );
    expect((await ask("list")).answer).toBe("opscrew-swarm-preview: listed 1/2");
    expect(starts(7)).toContain("web|v2|app_runtime");
  });
});
