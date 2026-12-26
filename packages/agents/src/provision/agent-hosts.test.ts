/**
 * OpsCrew's agent for the dashboard on another Git host than GitHub (#667): the token by its name
 * only, the address where the host can say it, and the committed files where the host can't.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitPlatformClient } from "@opscrew/contracts";
import { findExecutable, OpsCrewError, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { runtimeDir } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appPlan } from "../apps/__fixtures__/sites";
import { deploySecretsLeft, resolveGitHub } from "../destroy/common";
import { ED25519_FINGERPRINT, ownProject } from "../drift/__fixtures__/own-project";
import { createTestPhaseDeps, FakeGitPlatform, ownPlan, testPlan } from "../testing";
import {
  type AgentPlatform,
  agentPullRequestParagraph,
  reportServerAgent,
  requireOwnGameAgentToken,
  serverAgentOf,
} from "./agent";
import { runProvision } from "./run";

const URL_NAME = "OPSCREW_AGENT_URL";
const TOKEN_NAME = "OPSCREW_AGENT_TOKEN";
const CONNECTION_NAME = "OPSCREW_AGENT_CONNECTION";
const DASHBOARD = "wss://app.example.com/agent";

/** Each host's CI, its remote, and the scope its deploy's secrets are in. */
const HOSTS = [
  {
    cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
    origin: "https://gitlab.com/acme/shop.git",
    scope: "production",
  },
  {
    cicd: {
      provider: "azure-pipelines",
      registry: "acr",
      registryHost: "acmeshop.azurecr.io",
      branch: "main",
    },
    origin: "https://acme@dev.azure.com/acme/Shop/_git/shop",
    scope: "production",
  },
  {
    cicd: { provider: "forgejo-actions", registry: "forgejo-registry", branch: "main" },
    origin: "https://codeberg.org/acme/shop.git",
    scope: undefined,
  },
  {
    cicd: { provider: "gitea-actions", registry: "gitea-registry", branch: "main" },
    origin: "https://gitea.com/acme/shop.git",
    scope: undefined,
  },
  {
    cicd: { provider: "bitbucket-pipelines", registry: "bitbucket-packages", branch: "main" },
    origin: "https://bitbucket.org/acme/shop.git",
    scope: "opscrew-production",
  },
] as const;
type Host = (typeof HOSTS)[number];
const TWO = HOSTS.filter((host) => host.cicd.provider !== "bitbucket-pipelines");
const [GITLAB] = HOSTS;
const BITBUCKET = HOSTS[4];
const GITEA = HOSTS[3];

const at = (scope: string | undefined, name: string) => `${scope ?? "*"}/${name}`;

/** What a host stores, by scope and name, and every question it gets. */
function stored(host: Host, values: Record<string, string> = {}) {
  const variables = new Map(Object.entries(values));
  const calls: string[] = [];
  const client = {
    secretExists: async (
      _remote: unknown,
      name: string,
      options?: { environment?: string; sure?: boolean },
    ) => {
      calls.push(`exists ${at(options?.environment, name)}${options?.sure === true ? "" : "?"}`);
      return variables.has(at(options?.environment, name));
    },
    ...(host === BITBUCKET
      ? {}
      : {
          readVariable: async (
            _remote: unknown,
            name: string,
            options?: { environment?: string },
          ) => {
            calls.push(`read ${at(options?.environment, name)}`);
            return variables.get(at(options?.environment, name));
          },
        }),
  } as Pick<GitPlatformClient, "secretExists" | "readVariable">;
  const platform = gitPlatformByCicdProvider(host.cicd.provider);
  const remote = platform.parseRemote(host.origin, {});
  if (remote === undefined) throw new Error(`no remote for ${host.origin}`);
  const source: AgentPlatform = { platform, remote, client };
  return { variables, calls, client, source };
}

const planOn = (host: Host, base: DeployPlan = testPlan()): DeployPlan => {
  const { workflowPath: _path, ...rest } = base.cicd;
  return DeployPlanSchema.parse({
    ...base,
    cicd: { ...rest, registryHost: undefined, ...host.cicd },
  });
};

async function commit(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

describe.each(TWO)("the agent on $cicd.provider (#667)", (host) => {
  const plan = planOn(host);
  const token = at(host.scope, TOKEN_NAME);
  const url = at(host.scope, URL_NAME);

  it("is on with the token and the address, and reads the token's name alone", async () => {
    const deps = await createTestPhaseDeps();
    const s = stored(host, { [token]: fakeSecret("generic-password"), [url]: DASHBOARD });
    expect(await serverAgentOf(deps, plan, s.source)).toEqual({
      serverAgent: "on",
      token: true,
      committed: false,
    });
    expect(s.calls).toEqual([`exists ${token}`, `read ${url}`]);
  });

  it("is off without the token, without the address and with a bad one, which it never repeats", async () => {
    const deps = await createTestPhaseDeps();
    const s = stored(host, { [url]: DASHBOARD });
    expect(await serverAgentOf(deps, plan, s.source)).toMatchObject({
      serverAgent: undefined,
      token: false,
    });
    // On GitLab also whether it is there for every environment, which the owner is told.
    expect(s.calls).toEqual([
      `exists ${token}`,
      ...(host === GITLAB ? [`exists ${at(undefined, TOKEN_NAME)}`] : []),
    ]);

    s.variables.set(token, "x");
    s.variables.delete(url);
    const missing = await serverAgentOf(deps, plan, s.source);
    expect(missing).toMatchObject({ serverAgent: undefined, token: true });
    expect(missing.reason).toContain(`Set ${URL_NAME} there to the dashboard's wss:// address`);
    expect(missing.reason).toContain(TOKEN_NAME);
    expect(missing.reason).not.toContain("GitHub");

    const password = fakeSecret("generic-password");
    for (const bad of [
      "https://app.example.com/agent",
      `wss://agent:${password}@app.example.com/agent`,
      "",
    ]) {
      s.variables.set(url, bad);
      const agent = await serverAgentOf(deps, plan, s.source);
      expect(agent).toMatchObject({ serverAgent: undefined, token: true });
      expect(agent.reason).toContain(`The variable ${URL_NAME} is not a wss:// address`);
      expect(agent.reason).not.toContain("app.example.com");
    }
  });
});

describe("a GitLab variable left at the default environment, All (#667)", () => {
  const plan = planOn(GITLAB);
  const said = async (values: Record<string, string>) => {
    const deps = await createTestPhaseDeps();
    const s = stored(GITLAB, values);
    const agent = await serverAgentOf(deps, plan, s.source);
    reportServerAgent(deps, agent);
    return { agent, text: deps.reporter.text() };
  };

  it("is named with the environment to set, for the token and for the address", async () => {
    const token = await said({ [at(undefined, TOKEN_NAME)]: "x", [at(undefined, URL_NAME)]: "x" });
    expect(token.agent).toMatchObject({ serverAgent: undefined, token: false, misplaced: true });
    expect(token.text).toContain(`GitLab has the variable ${TOKEN_NAME} for the environment All`);
    expect(token.text).toContain("set the variable's environment to production");

    const url = await said({
      [at(GITLAB.scope, TOKEN_NAME)]: "x",
      [at(undefined, URL_NAME)]: DASHBOARD,
    });
    expect(url.agent).toMatchObject({ serverAgent: undefined, token: true });
    expect(url.text).toContain("on GitLab, for the environment production.");
    expect(url.text).toContain(
      `${URL_NAME} is there for the environment All (default) only: set its environment to production`,
    );
    expect(url.text).not.toContain("app.example.com");
  });

  it("isn't mentioned when nothing is there, and an error about it changes nothing", async () => {
    expect((await said({ [at(undefined, URL_NAME)]: DASHBOARD })).text).toBe("");
    expect((await said({ [at(GITLAB.scope, TOKEN_NAME)]: "x" })).text).toContain(
      `Set ${URL_NAME} there to the dashboard's wss:// address`,
    );
    const deps = await createTestPhaseDeps();
    const s = stored(GITLAB);
    const client = {
      ...s.client,
      secretExists: async (_remote: unknown, _name: string, options?: { environment?: string }) => {
        if (options?.environment !== undefined) return false;
        throw new OpsCrewError("PROVIDER_ERROR", "GitLab is down.");
      },
    };
    const agent = await serverAgentOf(deps, plan, { ...s.source, client });
    expect(agent).toMatchObject({ serverAgent: undefined, token: false });
    expect(agent.misplaced).toBeUndefined();
  });
});

describe("the agent on Bitbucket (#667)", () => {
  it("is on with its one variable, whose form only the pipeline can check", async () => {
    const deps = await createTestPhaseDeps();
    const plan = planOn(BITBUCKET);
    const name = at(BITBUCKET.scope, CONNECTION_NAME);
    const s = stored(BITBUCKET, { [name]: "x" });
    expect(await serverAgentOf(deps, plan, s.source)).toMatchObject({ serverAgent: "on" });
    expect(s.calls).toEqual([`exists ${name}`]);
    s.variables.clear();
    const off = await serverAgentOf(deps, plan, s.source);
    expect(off).toMatchObject({ serverAgent: undefined, token: false });
    expect(off.reason).toContain(CONNECTION_NAME);
  });
});

describe.each(HOSTS)("what $cicd.provider doesn't say about the agent (#667)", (host) => {
  it("leaves it as the committed files have it, with a warning; only a token that isn't there removes it", async () => {
    const deps = await createTestPhaseDeps();
    const plan = planOn(host);
    const s = stored(host);
    const compose = `${runtimeDir(plan)}/compose.yaml`;
    const refused = {
      ...s.source,
      client: {
        ...s.client,
        secretExists: async () => {
          throw new OpsCrewError("CREDENTIALS_INVALID", "The host refused: 403 Forbidden.");
        },
      },
    };
    expect(await serverAgentOf(deps, plan, refused)).toMatchObject({ serverAgent: undefined });

    await commit(deps.paths.root, compose, "services:\n  app: {}\n  opscrew-agent: {}\n");
    const kept = await serverAgentOf(deps, plan, refused);
    expect(kept).toMatchObject({ serverAgent: "on", committed: true });
    expect(kept.warning).toContain(`could not read from ${s.source.platform.displayName}`);
    expect(kept.warning).toContain("so the agent stays as the committed files have it");

    expect(await serverAgentOf(deps, plan, s.source)).toMatchObject({
      serverAgent: "removed",
      committed: true,
    });
    // An outage of the program's own is no answer of the host's.
    const broken = {
      ...s.source,
      client: { secretExists: () => Promise.reject(new TypeError("a bug")) },
    };
    await expect(serverAgentOf(deps, plan, broken)).rejects.toThrow("a bug");
  });
});

describe("the app game's agent and the first app's game agent (#642, #667)", () => {
  /** The first app, a game with an agent, and the app `game`, both deployed from `host`. */
  async function apps(host: Host) {
    const deployed = { lastApplyAt: "2026-10-11T11:00:00.000Z" };
    const game = planOn(host, {
      ...appPlan("game", undefined, testPlan()),
      deployment: deployed,
    } as DeployPlan);
    const base = testPlan();
    const first = planOn(host, {
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      deployment: deployed,
      gameServer: {
        agent: {
          enabled: true,
          dataDir: "d",
          allowedActions: ["status"],
          appDataPath: "/game-data",
        },
      },
    } as unknown as DeployPlan);
    const gameDeps = await createTestPhaseDeps({ app: "game" });
    const { root } = gameDeps.paths;
    const paths = resolveProjectPaths(root, { env: gameDeps.env });
    await writeArtifact("app", join(root, "opscrew/apps/game/app.yaml"), {
      schemaVersion: 1,
      dir: "sites/game",
    });
    await writeArtifact("plan", paths.files.plan, first);
    await writeArtifact("plan", gameDeps.paths.files.plan, game);
    await commit(root, `${runtimeDir(game)}/compose.yaml`, "services:\n  opscrew-agent: {}\n");
    return { game, first, gameDeps, firstDeps: { ...gameDeps, paths } };
  }
  const NAME = "OPSCREW_GAME_AGENT_TOKEN";

  it("never share the repository's one secret on Gitea", async () => {
    const { game, first, gameDeps, firstDeps } = await apps(GITEA);
    const s = stored(GITEA, { [at(undefined, NAME)]: "x", [at(undefined, URL_NAME)]: DASHBOARD });
    const off = await serverAgentOf(gameDeps, game, s.source);
    expect(off).toMatchObject({ serverAgent: "removed", token: true });
    expect(off.reason).toContain("Gitea has no environments here");
    await expect(requireOwnGameAgentToken(firstDeps, first, s.source)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`from the secret ${NAME}, in the same place`),
      hint: expect.not.stringContaining("GitHub environment"),
    });
  });

  it("each have their own where the host keeps them per environment", async () => {
    for (const [host, name, scopes] of [
      [GITLAB, NAME, ["game-production", "production"]],
      [
        BITBUCKET,
        "OPSCREW_GAME_AGENT_CONNECTION",
        ["opscrew-game-production", "opscrew-production"],
      ],
    ] as const) {
      const { game, first, gameDeps, firstDeps } = await apps(host);
      const s = stored(host, {
        [at(scopes[0], name)]: "x",
        [at(scopes[1], name)]: "y",
        [at(scopes[0], URL_NAME)]: DASHBOARD,
      });
      expect(await serverAgentOf(gameDeps, game, s.source)).toMatchObject({ serverAgent: "on" });
      await requireOwnGameAgentToken(firstDeps, first, s.source);
      expect(s.calls).toContain(`exists ${at(scopes[0], name)}`);
    }
  });
});

describe("what destroy leaves on another host (#667)", () => {
  it("names the agent's token with the deploy secrets once the app runs it", async () => {
    const deps = await createTestPhaseDeps();
    const plan = planOn(BITBUCKET, testPlan({ deployed: true }));
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const left = async () =>
      deploySecretsLeft(
        await resolveGitHub(deps, plan, {} as Parameters<typeof resolveGitHub>[2]),
        { plan, removed: [] },
      ).join("\n");
    expect(await left()).not.toContain(CONNECTION_NAME);
    await commit(
      deps.paths.root,
      `${runtimeDir(plan)}/compose.yaml`,
      "services:\n  opscrew-agent: {}\n",
    );
    expect(await left()).toContain(CONNECTION_NAME);
  });
});

describe("agentPullRequestParagraph on another host", () => {
  it("names the variables the deploy reads", () => {
    const added = agentPullRequestParagraph({ serverAgent: "on", committed: false }, [
      CONNECTION_NAME,
    ]);
    expect(added).toContain(`has the dashboard's address and token (\`${CONNECTION_NAME}\`), so`);
    const gone = agentPullRequestParagraph({ serverAgent: "removed", committed: true }, [
      URL_NAME,
      TOKEN_NAME,
    ]);
    expect(gone).toContain(
      `no longer has the dashboard's address and token (\`${URL_NAME}\` and \`${TOKEN_NAME}\`), so`,
    );
  });
});

describe.skipIf(!findExecutable("git"))("provision with the agent from GitLab (#667)", () => {
  it("renders the agent into the pipeline and the Compose file, and takes it out once the token goes", async () => {
    const s = await ownProject({ plan: planOn(GITLAB, ownPlan()) });
    await s.git(s.root, "remote", "set-url", "origin", GITLAB.origin);
    await s.git(s.root, "remote", "set-url", "--push", "origin", s.bare);
    const host = stored(GITLAB, {
      [at(GITLAB.scope, TOKEN_NAME)]: "x",
      [at(GITLAB.scope, URL_NAME)]: DASHBOARD,
    });
    const bodies: string[] = [];
    const fake = new FakeGitPlatform();
    const create = fake.createChangeRequest.bind(fake);
    const platform = Object.assign(fake, {
      ...host.client,
      restrictPipelineVariables: async () => undefined,
      createChangeRequest: async (
        remote: Parameters<typeof create>[0],
        input: Parameters<typeof create>[1] & { body?: string },
      ) => {
        bodies.push(input.body ?? "");
        return create(remote, input);
      },
    });
    const services = { ...s.services, github: null, gitPlatform: platform.client };
    const plan = planOn(GITLAB, ownPlan());
    const file = (path: string) => readFile(join(s.root, path), "utf8");
    await runProvision(s.deps, { services, hostKey: ED25519_FINGERPRINT });
    expect(await file(`${runtimeDir(plan)}/compose.yaml`)).toContain("  opscrew-agent:");
    expect(await file(plan.cicd.workflowPath)).toContain(`\${${TOKEN_NAME}}`);
    expect(bodies.at(-1)).toContain("**OpsCrew's agent for the dashboard:**");

    host.variables.delete(at(GITLAB.scope, TOKEN_NAME));
    await runProvision(s.deps, { services, hostKey: ED25519_FINGERPRINT });
    expect(await file(`${runtimeDir(plan)}/compose.yaml`)).not.toContain("  opscrew-agent:");
    expect(await file(plan.cicd.workflowPath)).toContain("rm -f agent.env");
    expect(await file(plan.cicd.workflowPath)).not.toContain(TOKEN_NAME);
  });
});
