// 059 (T5913, #763): the registry's login in the deploy pipeline's secrets, off GitHub.
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { AZURE_CICD, FakePipelines, FakeRegistry, RUN_PAGE } from "./__fixtures__/pipelines";
import { credentialInventory } from "./inventory";
import { readCredentialsRecord } from "./record";
import { tokenSeenAt } from "./record-tokens";
import { replaceToken } from "./tokens";

const TOKEN = fakeSecret("generic-password", "registry-new");
const SESSION = fakeSecret("generic-password", "registry-new-session");
const USER = "OPSCREW_REGISTRY_USER";
const SECRET = "OPSCREW_REGISTRY_TOKEN";

async function world(approve: boolean | (() => boolean) = true) {
  const plan = DeployPlanSchema.parse({ ...testPlan({ deployed: true }), cicd: AZURE_CICD });
  const registry = new FakeRegistry();
  registry.login = `acme:${TOKEN}`;
  registry.session = SESSION;
  const handler = new ScriptedApprovalHandler(() =>
    typeof approve === "boolean" ? approve : approve(),
  );
  const deps = await createTestPhaseDeps({
    approvalHandler: handler,
    env: { [USER]: "acme", [SECRET]: TOKEN },
    fetch: registry.fetch,
  });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  const host = new FakePipelines();
  const run = () =>
    replaceToken(deps, plan, "registry-token", {
      platform: host.setup(),
      server: { sleep: async () => {} },
    });
  const shown = () =>
    [
      deps.reporter.text(),
      JSON.stringify(deps.audit.entries),
      JSON.stringify(handler.requests),
    ].join("\n");
  return { plan, registry, handler, deps, host, run, shown };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("replaceToken: the registry's login off GitHub", () => {
  it("asks the registry, stores both secrets, proves them with a deploy and records it", async () => {
    const { registry, handler, deps, host, run, shown } = await world();
    await run();
    expect(registry.asked.at(-1)).toBe("HEAD acmeshop.azurecr.io/v2/web/manifests/latest");
    expect(host.calls).toEqual([
      "restrict",
      "pipeline .azure-pipelines/opscrew-deploy.yml production main",
      `secret production/${USER}`,
      `secret production/${SECRET}`,
      "run .azure-pipelines/opscrew-deploy.yml main",
    ]);
    expect(host.secrets.get(SECRET)).toBe(TOKEN);
    expect(handler.requests.map((r) => r.kind)).toEqual(["remote-exec"]);
    const details = handler.requests[0]?.details ?? "";
    expect(details).toContain("acmeshop.azurecr.io/web");
    expect(details).toContain(`Azure DevOps's secrets ${USER} and ${SECRET}`);
    expect(details).toContain(`Rotation hash: ${handler.requests[0]?.planHash}`);
    expect((await readCredentialsRecord(deps)).environments.prod).toHaveProperty("registry-token");
    expect(await tokenSeenAt(deps, "registry-token", `acme\n${TOKEN}`)).toBeDefined();
    expect(shown()).toContain("Delete the old registry credentials");
    expect(shown()).not.toContain(TOKEN);
    expect(shown()).not.toContain(SESSION);

    // The same login again is no new one.
    const again = await failure(run());
    expect(again.code).toBe("INVALID_INPUT");
    expect(again.hint).toContain("a deploy that passes, then deleting the old ones");
    expect(host.calls).toHaveLength(5);
  });

  it("changes nothing when it isn't approved, and asks the registry nothing", async () => {
    const { registry, host, run } = await world(false);
    const error = await failure(run());
    expect(error.message).toContain("Nothing in Azure DevOps was changed.");
    expect(registry.asked).toEqual([]);
    expect(host.calls).toEqual([]);
  });

  it("keeps the old login when the registry refuses the new one or can't be asked", async () => {
    for (const change of [{ push: 403 }, { down: true }]) {
      const { registry, deps, host, run } = await world();
      Object.assign(registry, change);
      const error = await failure(run());
      expect(error.message).toContain("This run changed nothing in Azure DevOps.");
      expect(error.hint).toContain("`opscrew rotate registry-token`");
      expect(error.hint).toContain("`opscrew provision`");
      expect(host.calls).toEqual([]);
      expect((await readCredentialsRecord(deps)).environments).toEqual({});
    }
  });

  it("refuses before anything while a deploy is queued or runs", async () => {
    const { handler, host, run } = await world();
    host.listed = ["queued"];
    const error = await failure(run());
    expect(error.message).toContain("Nothing was changed.");
    expect(handler.requests).toEqual([]);
    expect(host.calls).toEqual([]);
  });

  it("stores nothing when a deploy was queued since the approval", async () => {
    const late = await world(() => {
      late.host.listed = ["queued"];
      return true;
    });
    const error = await failure(late.run());
    expect(error.message).toContain("is queued or runs");
    expect(error.message).toContain("This run changed nothing in Azure DevOps.");
    expect(late.host.calls).toEqual([]);
  });

  it("says what a deploy may find when the user name can't be stored", async () => {
    const { host, run } = await world();
    host.failing = [USER];
    const error = await failure(run());
    expect(error.message).toContain("may have the new user name with the old token");
    expect(error.hint).toContain("`opscrew rotate registry-token` again now");
    expect(host.secrets.size).toBe(0);
  });

  it("binds the approval to the branch the proof deploys", async () => {
    const { deps, plan, host, handler, run } = await world(false);
    await failure(run());
    await failure(run());
    const moved = { ...plan, cicd: { ...plan.cicd, branch: "release" } };
    await failure(replaceToken(deps, moved, "registry-token", { platform: host.setup() }));
    const [first, same, other] = handler.requests.map((r) => r.planHash);
    expect(same).toBe(first);
    expect(other).not.toBe(first);
  });

  it("stores the token again when that fails once, and says what a deploy finds when it fails twice", async () => {
    const once = await world();
    once.host.failing = [SECRET];
    await once.run();
    expect(once.host.secrets.get(SECRET)).toBe(TOKEN);

    const twice = await world();
    twice.host.failing = [SECRET, SECRET];
    const error = await failure(twice.run());
    expect(error.message).toContain("has the new user name, but maybe still the old token");
    expect(twice.host.calls.join()).not.toContain("run ");
    await twice.run();
    expect(twice.host.secrets.get(SECRET)).toBe(TOKEN);
  });

  it("says to keep the old token when the deploy fails, and goes on when it is run again", async () => {
    const { deps, host, run, shown } = await world();
    host.reads = ["running", "failed"];
    const error = await failure(run());
    expect(error.message).toContain(RUN_PAGE);
    expect(error.message).toContain("don't delete it yet");
    expect((await readCredentialsRecord(deps)).environments).toEqual({});
    expect(shown()).not.toContain("Delete the old");
    host.reads = ["success"];
    await run();
    expect((await readCredentialsRecord(deps)).environments.prod).toHaveProperty("registry-token");
  });
});

// #775: Forgejo's and Gitea's own registry takes a token alone, of the host token's user.
describe("replaceToken: the token of a Git host's own registry", () => {
  const HOSTS = [
    ["forgejo", "Forgejo"],
    ["gitea", "Gitea"],
  ] as const;

  async function forge(id: "forgejo" | "gitea") {
    const plan = DeployPlanSchema.parse({
      ...testPlan({ deployed: true }),
      cicd: {
        provider: `${id}-actions`,
        registry: `${id}-registry`,
        branch: "main",
        workflowPath: `.${id}/workflows/opscrew-deploy.yml`,
        deployTags: { enabled: false },
      },
      supplyChain: { ...testPlan({ deployed: true }).supplyChain, sign: false },
    });
    const registry = new FakeRegistry();
    registry.login = `dana:${TOKEN}`;
    registry.session = SESSION;
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      approvalHandler: handler,
      env: { [SECRET]: TOKEN },
      fetch: registry.fetch,
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const host = new FakePipelines(id);
    const run = () =>
      replaceToken(deps, plan, "registry-token", {
        platform: host.setup(),
        server: { sleep: async () => {} },
      });
    return { plan, registry, handler, deps, host, run };
  }

  it.each(HOSTS)("replaces it on %s and proves it by the deploy job", async (id, name) => {
    const { registry, handler, deps, host, run } = await forge(id);
    await run();
    expect(registry.asked.at(-1)).toContain("git.example.com/v2/acme/shop/");
    expect(host.calls).toEqual([
      `secret ${SECRET}`,
      `run .${id}/workflows/opscrew-deploy.yml main`,
    ]);
    const details = handler.requests[0]?.details ?? "";
    expect(details).toContain(`${name}'s secret ${SECRET} of acme/shop is replaced.`);
    expect(details).not.toContain(USER);
    expect(details).not.toContain(TOKEN);
    expect(deps.reporter.text()).not.toContain(TOKEN);
    expect((await readCredentialsRecord(deps)).environments.prod).toHaveProperty("registry-token");
  });

  it("says to keep the old one when the deploy job didn't run or the host didn't take it", async () => {
    const skipped = await forge("forgejo");
    skipped.host.jobs = [{ name: "Deploy to the server", status: "skipped" }];
    const error = await failure(skipped.run());
    expect(error.message).toContain('without running its job "Deploy to the server"');
    expect(error.message).toContain("don't delete it yet");
    expect((await readCredentialsRecord(skipped.deps)).environments).toEqual({});

    const refused = await forge("forgejo");
    refused.host.failing = [SECRET, SECRET];
    const kept = await failure(refused.run());
    expect(kept.message).toContain("Forgejo may still have the old token");
    expect(kept.message).not.toContain("user name");
    expect(refused.host.calls).toEqual([]);
  });

  it("stops before the approval on a version that can't say how a job ended", async () => {
    const { registry, handler, host, run } = await forge("gitea");
    host.version = "1.25.5";
    const error = await failure(run());
    expect(error.hint).toContain("to 1.26.0 or newer");
    expect(handler.requests).toEqual([]);
    expect(registry.asked).toEqual([]);
    expect(host.calls).toEqual([]);
  });

  it("is listed only while it is set", async () => {
    const { deps, plan } = await forge("forgejo");
    const names = async (env: Record<string, string>) =>
      (await credentialInventory({ ...deps, env }, plan)).map((c) => c.name);
    expect(await names({ [SECRET]: TOKEN })).toContain("registry-token");
    expect(await names({})).not.toContain("registry-token");
  });
});

describe("credentialInventory", () => {
  it("lists the registry's login only where the pipeline needs one and OpsCrew can prove it", async () => {
    const { deps, plan } = await world();
    const names = async (p: typeof plan) => (await credentialInventory(deps, p)).map((c) => c.name);
    expect(await names(plan)).toContain("registry-token");
    expect(await names(testPlan({ deployed: true }))).not.toContain("registry-token");
  });
});
