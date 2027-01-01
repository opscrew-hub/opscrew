// Feature 122: what the Git host and the commands that write there say to `environment.secrets:
// server` (T12201, FR-12202).
import { OpsCrewError, tokenRefused } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DEPLOY_SECRETS, FORGE_REGISTRY_TOKEN_SECRET } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { setPlatformDeploySecrets } from "./git-platform";
import { deploySecretPlace, placeDeploySecrets, setDeploySecrets, setSecretAt } from "./secrets";
import { requireServerSecrets, type ServerSecretsSource } from "./server-secrets";

const plain = () => testPlan({ domain: "shop.example.com" });
const onServer = (): DeployPlan =>
  DeployPlanSchema.parse({
    ...plain(),
    environment: { deploySource: { from: "main" }, runner: "server", secrets: "server" },
  });

/** The environment of the deploy at both hosts below. */
const ENVIRONMENT = "production";

/**
 * The Git host with the secrets `names` in the repository and `inEnvironment` in the deploy's
 * environment, and every name it was asked for.
 */
function hosts(names: readonly string[], inEnvironment: readonly string[] = []) {
  const asked: string[] = [];
  const has = async (name: string) => {
    asked.push(name);
    return names.includes(name);
  };
  const github: ServerSecretsSource = {
    owner: "ana",
    repo: "shop",
    api: {
      actionsSecretExists: async (_owner, _repo, name) => has(name),
      environmentSecretExists: async (_owner, _repo, environment, name) =>
        environment === ENVIRONMENT && inEnvironment.includes(name),
    },
  };
  const gitlab = {
    platform: { displayName: "GitLab" },
    remote: { owner: "ana", repo: "shop", fullPath: "ana/shop", host: "gitlab.com" },
    client: {
      secretExists: async (
        _remote: unknown,
        name: string,
        options?: { sure?: boolean; environment?: string },
      ) => {
        // A host that can't say must not count as one without the key.
        expect(options?.sure).toBe(true);
        if (options?.environment === undefined) return has(name);
        return options.environment === ENVIRONMENT && inEnvironment.includes(name);
      },
    },
  } as unknown as ServerSecretsSource;
  return { asked, sources: [github, gitlab] };
}

async function failure(run: () => unknown): Promise<OpsCrewError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OpsCrewError);
    return error as OpsCrewError;
  }
  throw new Error("It should have been refused.");
}

describe("what the Git host has beside the deploy secrets (122, FR-12202)", () => {
  it("refuses a repository that stores the recovery copy's key", async () => {
    const { sources } = hosts(["OPSCREW_RECOVERY_KEY"]);
    for (const source of sources) {
      const deps = await createTestPhaseDeps();
      const error = await failure(() => requireServerSecrets(deps, source, onServer()));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("OPSCREW_RECOVERY_KEY");
      expect(error.hint).toContain("delete OPSCREW_RECOVERY_KEY");
      expect(error.hint).toContain("remove environment.secrets");
    }
  });

  it("warns of a stored provider token by its name, and goes on", async () => {
    const plan = onServer();
    const { asked, sources } = hosts(["CLOUDFLARE_API_TOKEN"]);
    for (const source of sources) {
      const deps = await createTestPhaseDeps();
      const warn = vi.spyOn(deps.reporter, "warn");
      await requireServerSecrets(deps, source, plan);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain("CLOUDFLARE_API_TOKEN");
    }
    // The cloud's own token too, by the name its provider's definition gives.
    expect(asked).toContain("HCLOUD_TOKEN");
  });

  it("finds both in the deploy's own environment too", async () => {
    const { registry: _registry, ...cicd } = plain().cicd;
    const gitlabPlan = DeployPlanSchema.parse({
      ...onServer(),
      cicd: {
        ...cicd,
        workflowPath: undefined,
        provider: "gitlab-ci",
        registry: "gitlab-registry",
      },
    });
    const [github, gitlab] = hosts([], ["OPSCREW_RECOVERY_KEY"]).sources;
    const [github2, gitlab2] = hosts([], ["CLOUDFLARE_API_TOKEN"]).sources;
    for (const [plan, key, token] of [
      [onServer(), github, github2],
      [gitlabPlan, gitlab, gitlab2],
    ] as const) {
      const deps = await createTestPhaseDeps();
      const error = await failure(() =>
        requireServerSecrets(deps, key as ServerSecretsSource, plan),
      );
      expect(error.message).toContain(`OPSCREW_RECOVERY_KEY in the environment ${ENVIRONMENT}`);
      const warn = vi.spyOn(deps.reporter, "warn");
      await requireServerSecrets(deps, token as ServerSecretsSource, plan);
      expect(warn.mock.calls.map(([text]) => text).join()).toContain(
        `CLOUDFLARE_API_TOKEN in the environment ${ENVIRONMENT}`,
      );
    }
  });

  it("says so when GitHub's token can't look into the environment, and stops on another failure", async () => {
    const failing = (error: OpsCrewError) => ({
      ...{ owner: "ana", repo: "shop" },
      api: {
        actionsSecretExists: async () => false,
        environmentSecretExists: async () => {
          throw error;
        },
      },
    });
    const source = failing(tokenRefused(403, "GitHub refused."));
    const deps = await createTestPhaseDeps();
    const warn = vi.spyOn(deps.reporter, "warn");
    await requireServerSecrets(deps, source, onServer());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(`GitHub environment ${ENVIRONMENT}`);
    expect(warn.mock.calls[0]?.[0]).toContain("OPSCREW_RECOVERY_KEY");

    const down = failing(new OpsCrewError("PROVIDER_ERROR", "GitHub did not answer."));
    const error = await failure(() => requireServerSecrets(deps, down, onServer()));
    expect(error.message).toBe("GitHub did not answer.");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("asks nothing for a plan that keeps its secrets at the Git host", async () => {
    const { asked, sources } = hosts(["OPSCREW_RECOVERY_KEY"]);
    const deps = await createTestPhaseDeps();
    for (const source of sources) await requireServerSecrets(deps, source, plain());
    expect(asked).toEqual([]);
  });
});

describe("no value goes to the Git host for a plan that keeps them on the server (122)", () => {
  it("has the place of each secret: the server, and the Git host for what its own jobs need", () => {
    const plan = onServer();
    expect(deploySecretPlace(plan, DEPLOY_SECRETS.appEnv)).toEqual({
      name: "OPSCREW_APP_ENV",
      on: "server",
    });
    for (const name of [DEPLOY_SECRETS.buildEnv, FORGE_REGISTRY_TOKEN_SECRET]) {
      expect(deploySecretPlace(plan, name)).toEqual({ name });
    }
    expect(deploySecretPlace(plain(), DEPLOY_SECRETS.appEnv)).toEqual({ name: "OPSCREW_APP_ENV" });
  });

  it("refuses each writer before it calls the Git host or asks for an approval", async () => {
    const plan = onServer();
    const deps = await createTestPhaseDeps();
    const request = vi.spyOn(deps.approvals, "request");
    const untouched = new Proxy(
      {},
      {
        get: (_target, name) => {
          throw new Error(`The Git host was asked: ${String(name)}`);
        },
      },
    );
    const github = { api: untouched, owner: "ana", repo: "shop", defaultBranch: "main" } as never;
    const value = fakeSecret("stripe-live-key");
    const writes = [
      () => setSecretAt(deps, github, deploySecretPlace(plan, DEPLOY_SECRETS.appEnv), value),
      () => setDeploySecrets(deps, github, plan, { [DEPLOY_SECRETS.appEnv]: value }, []),
      () =>
        setPlatformDeploySecrets(
          deps,
          { platform: untouched, remote: untouched, client: untouched } as never,
          plan,
          { secrets: { [DEPLOY_SECRETS.appEnv]: value } },
        ),
    ];
    for (const write of writes) {
      const error = await failure(write);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("can't write them there");
      expect(`${error.message} ${error.hint}`).not.toContain(value);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the user's choice where provision otherwise decides the place", async () => {
    const plan = onServer();
    const deps = await createTestPhaseDeps();
    const run = { command: "opscrew provision", phase: "provision" as const, planOnly: false };
    expect(await placeDeploySecrets(deps, {} as never, plan, run)).toEqual({ plan });
  });
});
