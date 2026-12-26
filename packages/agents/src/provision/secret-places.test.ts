/** Two apps' secrets of one name in one place stop provision before it stores any (#642). */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitPlatformClient } from "@opscrew/contracts";
import { resolveProjectPaths, sha256Hex } from "@opscrew/core";
import { gitPlatform } from "@opscrew/git-platforms";
import { gitlabEnvironmentName, runtimeDir } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appPlan } from "../apps/__fixtures__/sites";
import { keepSecretDate } from "../shared/secret-dates";
import { createTestPhaseDeps, FakeGitHub, ScriptedApprovalHandler, testPlan } from "../testing";
import { nativeServersPlan } from "./__fixtures__/native-servers";
import { requireOwnAgentToken } from "./agent";
import { setPlatformDeploySecrets } from "./git-platform";
import { setDeploySecrets } from "./secrets";

const REPO = { owner: "acme", repo: "shop" };
const NAME = "OPSCREW_SERVER_DATA_HOST";

/** The first app with an extra server `data`, on disk, and the app `server-data` that provisions. */
async function world(options: { deployed?: boolean; cicd?: object } = {}) {
  const handler = new ScriptedApprovalHandler();
  const deps = await createTestPhaseDeps({ app: "server-data", approvalHandler: handler });
  const { plan } = nativeServersPlan({ host: "hetzner", game: "mcserver" });
  const { workflowPath: _path, ...cicd } = { ...plan.cicd, ...options.cicd };
  const first = DeployPlanSchema.parse({
    ...plan,
    cicd,
    deployment: options.deployed === false ? {} : { lastApplyAt: "2026-10-11T11:00:00.000Z" },
  });
  const paths = resolveProjectPaths(deps.paths.root, { env: deps.env });
  await writeArtifact("plan", paths.files.plan, first);
  await writeArtifact("app", join(deps.paths.root, "opscrew/apps/server-data/app.yaml"), {
    schemaVersion: 1,
    dir: "sites/data",
  });
  const base = testPlan();
  const own = appPlan("server-data", undefined, {
    ...base,
    cicd: { ...base.cicd, ...options.cicd },
  } as DeployPlan);
  return { deps, handler, paths, first, own };
}

const MESSAGE = `The app server-data's prod and the first app's prod both need a value of their own in the secret ${NAME}, in the same place, so one would get the other's. No deploy secret was stored.`;
const SECRETS = { OPSCREW_HOST: "203.0.113.10" };

describe("a deploy secret two apps would both store", () => {
  it("stops before anything is asked or stored on GitHub, unless both hold one value", async () => {
    const { deps, handler, paths, own } = await world();
    const github = new FakeGitHub();
    const setup = { api: github, ...REPO, defaultBranch: "main" };
    const store = (plan: DeployPlan) => setDeploySecrets(deps, setup, plan, SECRETS, []);
    await expect(store(own)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: MESSAGE,
      hint: expect.stringContaining("opscrew app add <new key> --dir <folder>"),
    });
    expect(handler.requests).toEqual([]);
    expect(github.secrets.size).toBe(0);

    // GitHub got the same value from this computer for the first app: nothing would change.
    const kept = (value: string) =>
      keepSecretDate(paths, REPO, { name: NAME }, { updatedAt: "2026", sha256: sha256Hex(value) });
    await kept("203.0.113.99");
    await expect(store(own)).rejects.toThrow(MESSAGE);
    await kept(SECRETS.OPSCREW_HOST);
    await store(own);
    expect(github.secrets.get(NAME)).toBe(SECRETS.OPSCREW_HOST);
  });

  it("passes in a GitHub environment of its own, and beside an app that isn't deployed", async () => {
    const apart = await world();
    const github = new FakeGitHub();
    github.environments.set("server-data-production", new Map());
    await setDeploySecrets(
      apart.deps,
      { api: github, ...REPO, defaultBranch: "main" },
      {
        ...apart.own,
        environment: { deploySource: { from: "main" }, secrets: "environment" },
      } as DeployPlan,
      SECRETS,
      [],
    );
    expect(github.environments.get("server-data-production")?.has(NAME)).toBe(true);

    const undeployed = await world({ deployed: false });
    const other = new FakeGitHub();
    await setDeploySecrets(
      undeployed.deps,
      { api: other, ...REPO, defaultBranch: "main" },
      undeployed.own,
      SECRETS,
      [],
    );
    expect(other.secrets.has(NAME)).toBe(true);
  });

  it("reads what the other app stored from its record, of this repository only", async () => {
    const { deps, paths, own } = await world({ deployed: false });
    const setup = { api: new FakeGitHub(), ...REPO, defaultBranch: "main" };
    const store = () => setDeploySecrets(deps, setup, own, SECRETS, []);
    await mkdir(dirname(paths.files.deploySecrets), { recursive: true });
    const record = (repo: string) =>
      writeFile(paths.files.deploySecrets, JSON.stringify({ repo, names: [NAME] }));
    await record("acme/shop");
    await expect(store()).rejects.toThrow(MESSAGE);
    await record("acme/other");
    await store();
  });

  /** A platform whose secrets go into `stored`, in an environment of their own where it has them. */
  function platform(id: "forgejo" | "gitlab", stored: string[]) {
    const client = {
      environmentCapability: async () => ({
        available: id === "gitlab",
        protectedAvailable: false,
      }),
      ensureEnvironment: async () => {},
      secretExists: async () => false,
      setSecret: async (_r: unknown, name: string, _v: string, o?: { environment?: string }) => {
        stored.push(`${name}@${o?.environment}`);
      },
    } as unknown as GitPlatformClient;
    return {
      platform: gitPlatform(id),
      remote: { host: `${id}.test`, ...REPO, fullPath: "acme/shop" },
      client,
    } as Parameters<typeof setPlatformDeploySecrets>[1];
  }

  it("stops on Forgejo, whose secrets are the repository's, and not on GitLab", async () => {
    const cicd = { provider: "forgejo-actions", registry: "forgejo-registry" };
    const forgejo = await world({ cicd });
    const stored: string[] = [];
    await expect(
      setPlatformDeploySecrets(forgejo.deps, platform("forgejo", stored), forgejo.own, {
        environment: gitlabEnvironmentName(forgejo.own),
        secrets: SECRETS,
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION", message: MESSAGE });
    expect(stored).toEqual([]);
    expect(forgejo.handler.requests).toEqual([]);

    // GitLab's pipeline deploys to no extra server yet, so the first app's record says it all.
    const { deps, paths, own } = await world({ cicd });
    const store = () =>
      setPlatformDeploySecrets(deps, platform("gitlab", stored), own, {
        environment: gitlabEnvironmentName(own),
        secrets: SECRETS,
      });
    await mkdir(dirname(paths.files.deploySecrets), { recursive: true });
    const recordIn = (environment: string) =>
      writeFile(
        paths.files.deploySecrets,
        JSON.stringify({ repo: "acme/shop", names: [NAME], environment }),
      );
    await recordIn("server-data-production");
    await expect(store()).rejects.toThrow(MESSAGE);
    expect(stored).toEqual([]);
    await recordIn("production");
    await store();
    expect(stored).toEqual([`${NAME}@server-data-production`]);
  });
});

describe("the dashboard's token of the app game and the first app's game agent's", () => {
  const TOKEN = "OPSCREW_GAME_AGENT_TOKEN";

  /** Both apps deployed, with the app game's committed Compose file running the agent. */
  async function agents() {
    const deployed = testPlan({ deployed: true });
    const first = DeployPlanSchema.parse({
      ...deployed,
      deploy: { ...deployed.deploy, strategy: "recreate" },
      gameServer: { agent: { enabled: true, allowedActions: ["status"] } },
    });
    const game = appPlan("game", undefined, deployed);
    const firstDeps = await createTestPhaseDeps();
    const { root } = firstDeps.paths;
    const gameDeps = await createTestPhaseDeps({ root, app: "game" });
    await writeArtifact("app", join(root, "opscrew/apps/game/app.yaml"), {
      schemaVersion: 1,
      dir: "sites/game",
    });
    await writeArtifact("plan", firstDeps.paths.files.plan, first);
    await writeArtifact("plan", gameDeps.paths.files.plan, game);
    const compose = join(root, runtimeDir(game), "compose.yaml");
    await mkdir(dirname(compose), { recursive: true });
    await writeFile(compose, "services:\n  opscrew-agent: {}\n");
    const github = new FakeGitHub();
    const setup = { api: github, ...REPO };
    return {
      github,
      ofGame: (on = true) => requireOwnAgentToken(gameDeps, game, setup, on),
      ofFirst: () => requireOwnAgentToken(firstDeps, first, setup, false),
    };
  }

  it("stop either app while both deploys read one secret, and go on once each has its own", async () => {
    const s = await agents();
    await s.ofGame();
    await s.ofFirst();
    s.github.secrets.set(TOKEN, "one");
    await expect(s.ofGame()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        `The app game's prod and the first app's prod both need a value of their own in the secret ${TOKEN}`,
      ),
    });
    await expect(s.ofFirst()).rejects.toThrow(TOKEN);
    // Without the dashboard's agent, the app game reads no token.
    await s.ofGame(false);
    s.github.environments.set("game-production", new Map([[TOKEN, "own"]]));
    await s.ofGame();
    await s.ofFirst();
  });
});
