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
import { deploySecretsLeft, removeDeploySecrets, resolveGitHub } from "../destroy/common";
import { keepSecretDate } from "../shared/secret-dates";
import { createTestPhaseDeps, FakeGitHub, ScriptedApprovalHandler, testPlan } from "../testing";
import { FakeDestroyGitHub } from "../testing/destroy";
import { nativeServersPlan } from "./__fixtures__/native-servers";
import { requireOwnGameAgentToken, serverAgentOf } from "./agent";
import { setPlatformDeploySecrets } from "./git-platform";
import { setDeploySecrets } from "./secrets";
import { requireOwnSecretNames } from "./shared-secrets";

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

const MESSAGE = `The app server-data's prod and the first app's prod both need a value of their own in the secret ${NAME}, in the same place, so one would get the other's. No deploy secret was stored. The server is running.`;
const STORED_NONE = "No deploy secret was stored. The server is running.";
const HINT =
  "Take a snapshot of the data first, then rename the server data everywhere in the plan.yaml of the first app's prod, run `opscrew design --app .`, then `opscrew provision --app .`, and only after it `opscrew provision --app server-data`. The renamed server starts empty, and provision takes the one with the old name out of the app: a server OpsCrew created is deleted with its data. Or give the app server-data another key: run `opscrew destroy --app server-data` if it was ever provisioned, then `opscrew app remove server-data` and `opscrew app add <new key> --dir <folder>`, set it up again, and run `opscrew provision --app .`. That deletes what runs there.";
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
      hint: HINT,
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
    // Its plan reads it in its own environment, so its next provision gives this place up.
    await recordIn("server-data-production");
    await expect(store()).rejects.toThrow("which still holds a value of the first app's prod");
    expect(stored).toEqual([]);
    await recordIn("production");
    await store();
    expect(stored).toEqual([`${NAME}@server-data-production`]);
  });
});

describe("the same clash, by the names alone before the first change", () => {
  it("stops on GitHub unless this computer knows what the other app's secret holds", async () => {
    const { deps, paths, own } = await world();
    const check = (plan: DeployPlan) => requireOwnSecretNames(deps, REPO, plan);
    await expect(check(own)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: MESSAGE.replace(STORED_NONE, "Nothing was changed."),
      hint: HINT,
    });
    // One in a GitHub environment of its own, or before GitHub said whether it gets one.
    const environment = { deploySource: { from: "main" } };
    await check({ ...own, environment: { ...environment, secrets: "environment" } } as DeployPlan);
    await check({ ...own, environment: { ...environment, name: "qa" } } as DeployPlan);
    const kept = (at: typeof paths, digit: string) =>
      keepSecretDate(at, REPO, { name: NAME }, { updatedAt: "2026", sha256: digit.repeat(64) });
    // The address of a server this run creates is never the other one's.
    await kept(paths, "a");
    await expect(check(own)).rejects.toThrow(NAME);
    // Once it is there, the values may be the same, which only they show.
    const there = { ...own, deployment: { lastApplyAt: "2026-10-12T11:00:00.000Z" } } as DeployPlan;
    await check(there);
    await kept(deps.paths, "a");
    await check(there);
    // Or this computer knows that they aren't.
    await kept(deps.paths, "b");
    await expect(check(there)).rejects.toThrow(NAME);
  });

  it("says to provision the other app first when only its record still has the name", async () => {
    const { deps, paths, first, own } = await world();
    await mkdir(dirname(paths.files.deploySecrets), { recursive: true });
    const names = [NAME, "OPSCREW_HOST"];
    await writeFile(paths.files.deploySecrets, JSON.stringify({ repo: "acme/shop", names }));
    const services = first.services.filter(({ server }) => server === undefined);
    const { servers: _servers, network: _network, ...rest } = first;
    await writeArtifact("plan", paths.files.plan, DeployPlanSchema.parse({ ...rest, services }));
    await expect(requireOwnSecretNames(deps, REPO, own)).rejects.toMatchObject({
      message: `The app server-data's prod needs the secret ${NAME}, which still holds a value of the first app's prod. That one's plan no longer reads it there, but it wasn't provisioned since. Nothing was changed.`,
      hint: "Run `opscrew provision --app .` first, then `opscrew provision --app server-data`. If the first plan deletes a server, take a snapshot of its data before you approve it.",
    });
  });

  it("stops on Forgejo always, and beside no app that isn't deployed", async () => {
    const cicd = { provider: "forgejo-actions", registry: "forgejo-registry" };
    const { deps, paths, own } = await world({ cicd });
    await keepSecretDate(
      paths,
      REPO,
      { name: NAME },
      { updatedAt: "2026", sha256: "a".repeat(64) },
    );
    await expect(requireOwnSecretNames(deps, "acme/shop", own)).rejects.toThrow(NAME);
    const undeployed = await world({ cicd, deployed: false });
    await requireOwnSecretNames(undeployed.deps, "acme/shop", undeployed.own);
  });
});

describe("destroying one of two apps with a secret of the same name", () => {
  const DONE = { done: "The app is deleted.", reach: "a server" };

  it("keeps on GitHub what the other one reads, in either order, and says for whom", async () => {
    const { deps, handler, paths, first, own } = await world();
    await writeArtifact("plan", deps.paths.files.plan, own);
    const github = new FakeDestroyGitHub();
    github.secrets.set(NAME, "203.0.113.10");
    const target = { api: github, ...REPO };

    const removed = await removeDeploySecrets(deps, target, { plan: own, ...DONE });
    expect(removed).toContain("OPSCREW_SERVER_DATA_SSH_PRIVATE_KEY");
    expect(removed).not.toContain(NAME);
    expect(handler.requests.at(-1)?.details).toContain(
      `Kept, since another app or environment of the repository reads them too (names only):\n  ${NAME}: the first app's prod`,
    );
    expect(deps.reporter.text()).toContain(
      `${NAME} stays, since the first app's prod also reads it`,
    );

    // The first app's teardown, with the app server-data still there.
    const kept = await removeDeploySecrets({ ...deps, paths }, target, { plan: first, ...DONE });
    expect(kept).toContain("OPSCREW_HOST");
    expect(kept).not.toContain(NAME);
    expect(handler.requests.at(-1)?.details).toContain(`  ${NAME}: the app server-data's prod`);
    expect(github.secrets.has(NAME)).toBe(true);

    // Its plan stays and says that it was destroyed: nothing reads it but the app server-data.
    await writeArtifact("plan", paths.files.plan, {
      ...first,
      deployment: { ...first.deployment, destroyedAt: "2026-10-13T11:00:00.000Z" },
    });
    expect(await removeDeploySecrets(deps, target, { plan: own, ...DONE })).toContain(NAME);
    expect(github.secrets.has(NAME)).toBe(false);
  });

  it("names on Forgejo, where the user deletes them, which one to keep, in either order", async () => {
    const cicd = { provider: "forgejo-actions", registry: "forgejo-registry" };
    const { deps, paths, first, own } = await world({ cicd });
    await writeArtifact("plan", deps.paths.files.plan, own);
    const services = {} as Parameters<typeof resolveGitHub>[2];
    const left = async (at: typeof deps, plan: DeployPlan) =>
      deploySecretsLeft(await resolveGitHub(at, plan, services), { plan, removed: [] }).join("\n");
    const listed = (text: string) =>
      /\(([^)]*)\): OpsCrew removes nothing/.exec(text)?.[1]?.split(", ");

    const ofOwn = await left(deps, own);
    expect(listed(ofOwn)).toContain("OPSCREW_SERVER_DATA_SSH_PRIVATE_KEY");
    expect(listed(ofOwn)).not.toContain(NAME);
    expect(ofOwn).toContain(`${NAME} stays, since the first app's prod also reads it`);

    const ofFirst = await left({ ...deps, paths }, first);
    expect(listed(ofFirst)).toContain("OPSCREW_HOST");
    expect(listed(ofFirst)).not.toContain(NAME);
    expect(ofFirst).toContain(`${NAME} stays, since the app server-data's prod also reads it`);
  });
});

describe("the dashboard's token of the app game and the first app's game agent's", () => {
  const TOKEN = "OPSCREW_GAME_AGENT_TOKEN";

  /** Both apps deployed; with `running`, the app game's committed Compose file runs the agent. */
  async function agents(options: { running?: boolean } = {}) {
    const deployed = testPlan({ deployed: true });
    const first = DeployPlanSchema.parse({
      ...deployed,
      deploy: { ...deployed.deploy, strategy: "recreate" },
      gameServer: { agent: { enabled: true, allowedActions: ["status"] } },
    });
    const game = appPlan("game", undefined, deployed);
    const firstDeps = await createTestPhaseDeps();
    const { root } = firstDeps.paths;
    const handler = new ScriptedApprovalHandler();
    const gameDeps = await createTestPhaseDeps({ root, app: "game", approvalHandler: handler });
    await writeArtifact("app", join(root, "opscrew/apps/game/app.yaml"), {
      schemaVersion: 1,
      dir: "sites/game",
    });
    await writeArtifact("plan", firstDeps.paths.files.plan, first);
    await writeArtifact("plan", gameDeps.paths.files.plan, game);
    if (options.running === true) {
      const compose = join(root, runtimeDir(game), "compose.yaml");
      await mkdir(dirname(compose), { recursive: true });
      await writeFile(compose, "services:\n  opscrew-agent: {}\n");
    }
    const github = new FakeDestroyGitHub();
    github.variables.set("OPSCREW_AGENT_URL", "wss://app.example.com/agent");
    const setup = { api: github, ...REPO };
    return {
      github,
      handler,
      ofGame: () => serverAgentOf(gameDeps, game, setup),
      ofFirst: () => requireOwnGameAgentToken(firstDeps, first, setup),
      destroyGame: () =>
        removeDeploySecrets(gameDeps, setup, { plan: game, done: "Gone.", reach: "a server" }),
    };
  }

  it("leaves the dashboard's agent off while the only token is the other app's", async () => {
    const s = await agents();
    s.github.secrets.set(TOKEN, "one");
    const off = await s.ofGame();
    expect(off).toMatchObject({ serverAgent: undefined, committed: false });
    expect(off.reason).toBe(
      `The repository secret ${TOKEN} is also read by the game agent of the first app's prod, so OpsCrew installs no agent for the dashboard with it for the app game's prod. If this app is connected to the dashboard, store its own token apart, that of the app game's prod as ${TOKEN} in the GitHub environment game-production, then run \`opscrew provision\` again.`,
    );
    await s.ofFirst();

    // Its own token, or the game agent's, in a GitHub environment: the two are apart.
    s.github.environments.set("game-production", new Map([[TOKEN, "own"]]));
    expect((await s.ofGame()).serverAgent).toBe("on");
    s.github.environments.clear();
    s.github.environments.set("production", new Map([[TOKEN, "own"]]));
    expect((await s.ofGame()).serverAgent).toBe("on");
  });

  it("stops the game agent's app while the other's agent runs with its token, until it goes", async () => {
    const s = await agents({ running: true });
    await s.ofFirst();
    s.github.secrets.set(TOKEN, "one");
    await expect(s.ofFirst()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `The game agent of the first app's prod and the dashboard's agent of the app game's prod both read their token from the secret ${TOKEN}, in the same place, so one would get the other's. Nothing was changed.`,
      hint: `Store each agent's own token apart: that of the first app's prod as ${TOKEN} in the GitHub environment production, and that of the app game's prod as ${TOKEN} in the GitHub environment game-production. Delete the repository secret ${TOKEN} once both are there. Then run \`opscrew provision --app .\`. Or: to go on without the dashboard's agent of the app game's prod, run \`opscrew provision --app game\`, which leaves it out while the secret is this game agent's, merge its pull request, then run \`opscrew provision --app .\`.`,
    });
    expect(await s.ofGame()).toMatchObject({
      serverAgent: "removed",
      gone: `the only token for it is the repository secret \`${TOKEN}\`, which the game agent of the first app's prod also reads`,
    });
    s.github.environments.set("game-production", new Map([[TOKEN, "own"]]));
    await s.ofFirst();
  });

  it("stays with the game agent when the app game is destroyed", async () => {
    const s = await agents();
    s.github.secrets.set(TOKEN, "one");
    expect(await s.destroyGame()).not.toContain(TOKEN);
    expect(s.github.secrets.has(TOKEN)).toBe(true);
    expect(s.handler.requests.at(-1)?.details).toContain(`  ${TOKEN}: the first app's prod`);
    // With the game agent's in its own GitHub environment, the repository's is the app game's.
    s.github.environments.set("production", new Map([[TOKEN, "own"]]));
    expect(await s.destroyGame()).toContain(TOKEN);
  });
});
