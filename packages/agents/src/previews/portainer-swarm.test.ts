import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { portainerClient } from "@opscrew/connector-portainer";
import type { ApprovalRequest } from "@opscrew/contracts";
import { findExecutable, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { NODE_ID, swarmPlan, swarmPortainer } from "../portainer/__fixtures__/swarm";
import { pendingPlans } from "../provision/pending-plans";
import { REGISTRY_TOKEN_VAR } from "../provision/portainer";
import { runProvision } from "../provision/run";
import type { ProvisionServices } from "../provision/types";
import { readPortainerConnection, recordPortainerConnection } from "../shared";
import {
  FakeEngine,
  gatePreviewTestPlan,
  PORTAINER_HOST,
  PORTAINER_URL,
  PREVIEW_ZONE,
  portainerPlanJson,
} from "../testing";
import {
  AGAIN,
  CERT,
  failure,
  GATE,
  GATE_SECRET,
  type GateWorld,
  type GateWorldOptions,
  gateStack,
  gateToken,
  gateWorld,
  mergeSetup,
  PACKAGE_TOKEN,
  PORTAINER_TOKEN,
  PROD_STRIPE,
  RECIPE,
  STRIPE,
  TUNNEL_TOKEN,
  WORKFLOW,
} from "./__fixtures__/gate";

/** Every file under `dir`, with its text. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
  );
}

describe.skipIf(!findExecutable("git"))("previews on a Docker Swarm in Portainer (113, D7)", () => {
  it("sets the gate up as a standing approval: a static stack in Portainer, one token in GitHub", async () => {
    const w = await gateWorld();
    const { result, deps, requests } = await w.run();
    expect(requests.map(({ kind }) => kind)).toEqual([
      "github-settings",
      "cloudflare-apply",
      "repo-write",
      "iac-apply",
      "stack-apply",
      "github-secrets",
      "git-push",
      "pull-request",
    ]);
    expect(result).toMatchObject({ applied: true, stackApplied: true });

    // The approval: allowDestroy, the typed name, what a break-in means, and every bound.
    const asked = requests.find(({ kind }) => kind === "stack-apply");
    expect(asked).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-preview" });
    expect(asked?.planHash).toBe(result.stackPlanHash);
    for (const line of [
      "whoever breaks into it controls the whole Swarm, every other stack included",
      "never a Portainer key or access to Docker",
      "Nothing else runs on this Swarm now.",
      "without asking again; each preview's data is deleted when it ends.",
      "At most 3 previews at once; a preview with no push for 7 days is removed.",
      "Image: only ghcr.io/acme/shop, pinned by digest.",
      "Preview values from .env.preview (names only): STRIPE_SECRET_KEY.",
      "Only runs of pull requests from branches of acme/shop get the gate's token",
    ]) {
      expect(asked?.details).toContain(line);
    }

    // The stack: created from text, from no repository and without a webhook, on the Swarm read.
    const stack = gateStack(w);
    expect(stack).toBeDefined();
    expect(stack?.GitConfig).toBeUndefined();
    expect(stack?.AutoUpdate).toBeUndefined();
    expect(w.fake.swarmIds.get(GATE)).toBe("swarmcluster0000000000001");
    expect(w.fake.stacks).toHaveLength(1);
    expect(stack?.file).toContain(`node.id == ${NODE_ID}`);
    // Its values are the stack's own variables; the token is nowhere but in GitHub and here.
    const token = await gateToken(w);
    expect(stack?.Env.map(({ name }) => name).sort()).toHaveLength(2);
    expect(JSON.stringify(stack?.Env)).toContain(TUNNEL_TOKEN);
    const inPortainer = JSON.stringify([w.fake.bodies, [...w.fake.configs]]);
    expect(inPortainer).not.toContain(token);
    expect([...w.fake.configs.values()].join("\n") + stack?.file).toContain(sha256Hex(token));
    expect(inPortainer).not.toContain(PROD_STRIPE);

    // GitHub: the gate's token in the previews' own environment, and the build values (none here)
    // where the build job, which has no environment, reads them.
    expect([...w.github.secrets].map(([name, value]) => [name, value.trim()])).toEqual([
      ["OPSCREW_PREVIEW_BUILD_ENV", ""],
      ["OPSCREW_PREVIEW_BUILD_SECRETS", ""],
    ]);
    const secrets = w.github.environments.get("preview");
    expect([...(secrets ?? [])].map(([name]) => name)).toEqual([GATE_SECRET]);
    expect(secrets?.get(GATE_SECRET)).toBe(token);

    // What is committed and said holds no value, no token and no address of Portainer's.
    const workflow = await readFile(join(w.root, WORKFLOW), "utf8");
    expect(workflow).toContain(`https://gate.${PREVIEW_ZONE}`);
    expect(existsSync(join(w.root, RECIPE, "gate/swarm-stack.yaml"))).toBe(true);
    const said = [
      ...(await filesUnder(join(w.root, "opscrew"))),
      ...(await filesUnder(join(w.root, ".github"))),
      deps.reporter.text(),
      JSON.stringify(deps.audit.entries),
      JSON.stringify(requests),
      ...w.github.pulls.map(({ body }) => body),
      await w.git(w.root, "log", "-p", "--all", "--format=%B"),
    ].join("\n");
    for (const secret of [token, STRIPE, PROD_STRIPE, TUNNEL_TOKEN, PORTAINER_TOKEN]) {
      expect(said).not.toContain(secret);
    }
    expect(said).not.toContain(PORTAINER_HOST);
    const [pull] = w.github.pulls;
    expect(pull?.body).toContain(`its token is stored in`);
    expect(pull?.body).toContain("which gets no key of Portainer or Docker");
    expect((await readArtifact("plan", deps.paths.files.plan)).deployment).toBeDefined();
    expect(await readPortainerConnection(deps.paths)).toMatchObject({ publicImage: true });
  }, 120_000);

  it("asks for nothing in Portainer again while the gate is as approved, and again for a new value", async () => {
    const w = await gateWorld();
    await w.run();
    const before = w.fake.mutations().length;
    w.engine.scenario.changes = [];
    await mergeSetup(w);
    const second = await w.run();
    expect(second.requests.map(({ kind }) => kind)).not.toContain("stack-apply");
    expect(second.deps.reporter.text()).toContain("The preview gate in your Portainer is as you");
    expect(w.fake.mutations()).toHaveLength(before);

    const value = fakeSecret("stripe-live-key", "gate preview, changed");
    await writeFile(join(w.root, ".env.preview"), `STRIPE_SECRET_KEY=${value}\n`);
    const third = await w.run();
    const asked = third.requests.find(({ kind }) => kind === "stack-apply");
    expect(asked).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-preview" });
    expect(asked?.details).not.toContain(value);
    expect(third.result.stackApplied).toBe(true);
  }, 180_000);

  it("sends GitHub no token when the gate is refused", async () => {
    const w = await gateWorld();
    const error = await failure(w.run({}, ({ kind }) => kind !== "stack-apply"));
    expect(error.message).toContain("Nothing in Portainer was changed.");
    expect(gateStack(w)).toBeUndefined();
    expect(w.fake.configs.size).toBe(0);
    expect(w.github.environments.get("preview") ?? new Map()).toEqual(new Map());
    expect(w.github.pulls).toEqual([]);
  }, 120_000);

  it("only plans with --plan-only: first the tunnel, then the gate with what to type", async () => {
    const w = await gateWorld();
    const first = await w.run({ planOnly: true });
    expect(first.result).toMatchObject({ applied: false });
    expect(first.result.stackPlanHash).toBeUndefined();
    expect(first.result.later?.map(({ why }) => why).join("\n")).toContain(
      "because the preview gate needs the Cloudflare Tunnel's token",
    );
    expect(first.requests.map(({ kind }) => kind)).toEqual(["repo-write"]);
    expect(w.fake.mutations()).toEqual([]);
    expect(w.github.environments.size).toBe(0);

    await w.run({}, ({ kind }) => kind !== "stack-apply").catch(() => undefined);
    w.engine.scenario.changes = [];
    const second = await w.run({ planOnly: true });
    const { stackPlanHash, typedNames } = second.result;
    expect(stackPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typedNames).toEqual({
      [stackPlanHash as string]: { phrase: "shop-preview", deletes: true },
    });
    expect(second.deps.reporter.text()).toContain(
      `${AGAIN} --approve ${stackPlanHash} --confirm shop-preview`,
    );
    expect(gateStack(w)).toBeUndefined();
    // What the CLI and the MCP server list: that plan, with the name its approval needs.
    const { paths } = second.deps;
    const plan = await readArtifact("plan", paths.files.plan);
    const hints = { host: "again", stack: "again", local: "again" };
    expect(await pendingPlans(paths, plan, second.result, hints)).toEqual([
      expect.objectContaining({
        field: "stackPlanHash",
        hash: stackPlanHash,
        confirm: ["shop-preview"],
      }),
    ]);

    // Once the gate runs nothing waits, and no stack plan is said to follow.
    await w.run();
    await mergeSetup(w);
    const third = await w.run({ planOnly: true });
    expect(third.result.stackPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(third.result.typedNames).toBeUndefined();
    expect(await pendingPlans(paths, plan, third.result, hints)).toEqual([]);
  }, 180_000);

  describe("stops before any change", () => {
    const untouched = (w: GateWorld, requests: readonly ApprovalRequest[] = []) => {
      expect(requests).toEqual([]);
      expect(w.fake.mutations()).toEqual([]);
      expect(w.engine.calls).toEqual([]);
      expect(w.github.environments.size).toBe(0);
      expect(w.github.probes).toEqual([]);
      expect(existsSync(join(w.root, WORKFLOW))).toBe(false);
    };

    it.each<[string, GateWorldOptions["portainer"], string]>([
      [
        "beside another stack",
        { services: [{ name: "shop_db", stack: "shop", image: "postgres:17" }] },
        '"shop"',
      ],
      [
        "beside a service outside any stack",
        { services: [{ name: "registry", image: "registry:3" }] },
        '"registry"',
      ],
      [
        "beside a stack that only has a preview's name",
        {
          services: [{ name: "opscrew-shop-preview-pr-7_app", stack: "opscrew-shop-preview-pr-7" }],
        },
        "opscrew-shop-preview-pr-7",
      ],
      ["with a token that doesn't see every stack", { admin: false }, "doesn't see every stack"],
    ])("%s", async (_, portainer, says) => {
      const w = await gateWorld({ portainer });
      const { deps, handler } = await w.deps();
      const error = await failure(runProvision(deps, { services: w.services }));
      expect(`${error.message} ${error.hint}`).toContain(says);
      expect(error.message).toContain("Nothing was changed.");
      untouched(w, handler.requests);
    });

    it("on the Swarm prod is set up on", async () => {
      const w = await gateWorld();
      const prod = environmentPaths(w.first.deps.paths, "prod");
      await writeArtifact("plan", prod.files.plan, swarmPlan({ deployed: true }));
      await recordPortainerConnection(prod, {
        url: PORTAINER_URL,
        environmentId: 3,
        environmentName: "local",
        arch: "amd64",
      });
      const { deps, handler } = await w.deps();
      const error = await failure(runProvision(deps, { services: w.services }));
      expect(error.message).toContain("never run beside production");
      untouched(w, handler.requests);
    });

    it("without the previews' own values, or with a file git would take", async () => {
      const w = await gateWorld();
      await writeFile(join(w.root, ".env.preview"), "# none\n");
      const { deps, handler } = await w.deps();
      const error = await failure(runProvision(deps, { services: w.services }));
      expect(error.message).toContain(".env.preview has no value for STRIPE_SECRET_KEY");
      await writeFile(join(w.root, ".gitignore"), ".opscrew/\n.env\n");
      const kept = await failure(runProvision(deps, { services: w.services }));
      expect(kept.message).toContain("git doesn't ignore it");
      untouched(w, handler.requests);
    });

    it("for a private image without the opt-in, naming both ways out", async () => {
      const w = await gateWorld({
        publicImage: false,
        env: { [REGISTRY_TOKEN_VAR]: PACKAGE_TOKEN },
      });
      const { deps, handler } = await w.deps();
      const error = await failure(runProvision(deps, { services: w.services }));
      expect(error.hint).toContain(`${AGAIN} --public-image`);
      expect(error.hint).toContain("environment.previews.privateImage: true");
      // The token that happens to be set is read by nobody.
      expect(w.asked).toEqual([]);
      untouched(w, handler.requests);
    });

    it("for a package token that may do more than read packages", async () => {
      const w = await gateWorld({
        plan: gatePreviewTestPlan({ deployed: false, previews: { privateImage: true } }),
        publicImage: false,
        env: { [REGISTRY_TOKEN_VAR]: PACKAGE_TOKEN },
        scopes: "repo, read:packages",
      });
      const { deps, handler } = await w.deps();
      const error = await failure(runProvision(deps, { services: w.services }));
      expect(error.code).toBe("CREDENTIALS_INVALID");
      expect(`${error.message} ${error.hint}`).not.toContain(PACKAGE_TOKEN);
      untouched(w, handler.requests);
    });
  });

  it("gives the gate the package token the user opted in to, and nobody else", async () => {
    const w = await gateWorld({
      plan: gatePreviewTestPlan({ deployed: false, previews: { privateImage: true } }),
      publicImage: false,
      env: { [REGISTRY_TOKEN_VAR]: PACKAGE_TOKEN },
      scopes: "read:packages",
    });
    const { deps, requests } = await w.run();
    expect(deps.reporter.text()).toContain("every package");
    expect(requests.find(({ kind }) => kind === "stack-apply")?.details).toContain(
      "whoever breaks into it can read every package that token's account can read",
    );
    const env = gateStack(w)?.Env ?? [];
    expect(env.filter(({ value }) => value === PACKAGE_TOKEN)).toHaveLength(1);
    const github = JSON.stringify([
      [...w.github.secrets],
      [...w.github.environments].map(([name, secrets]) => [name, [...secrets]]),
      w.github.pulls,
    ]);
    expect(github).not.toContain(PACKAGE_TOKEN);
    const said = [
      ...(await filesUnder(join(w.root, "opscrew"))),
      deps.reporter.text(),
      JSON.stringify(deps.audit.entries),
      JSON.stringify(requests),
      await w.git(w.root, "log", "-p", "--all", "--format=%B"),
    ].join("\n");
    expect(said).not.toContain(PACKAGE_TOKEN);
  }, 120_000);

  const CONNECTION = {
    url: PORTAINER_URL,
    certFingerprint: CERT.fingerprint,
    environmentId: 3,
    environmentName: "local",
    arch: "amd64" as const,
    publicImage: true,
  };

  /** Previews that are set up, and prod's plan for the same Swarm. */
  const withProd = async () => {
    const w = await gateWorld();
    await w.run();
    const prod = environmentPaths(w.first.deps.paths, "prod");
    const plan = swarmPlan();
    await writeArtifact("plan", prod.files.plan, plan);
    await recordPortainerConnection(prod, CONNECTION);
    await mergeSetup(w);
    const { deps } = await w.deps("prod");
    return { w, plan, deps };
  };

  it("keeps production off the Swarm also when Portainer doesn't show the gate to the token", async () => {
    const { w, plan, deps } = await withProd();
    // What a user who is no administrator sees: neither the gate's stack nor its services.
    const limited = swarmPortainer({ token: PORTAINER_TOKEN, admin: false });
    const engine = new FakeEngine({ planJson: portainerPlanJson(plan) });
    const services: ProvisionServices = {
      ...w.services,
      engine: async () => engine,
      portainer: {
        ...w.services.portainer,
        client: (endpoint, token, clientDeps) =>
          portainerClient(endpoint, token, { ...clientDeps, request: limited.request }),
      },
    };
    const error = await failure(runProvision(deps, { services }));
    expect(error.message).toContain("runs pull requests' previews on this Docker Swarm");
    expect(error.hint).toContain("opscrew destroy --env preview");
    expect(limited.mutations()).toEqual([]);
    expect(engine.calls).toEqual([]);

    // With the previews on another Swarm it goes on, and says what the token can't tell.
    await recordPortainerConnection(w.first.deps.paths, { ...CONNECTION, environmentId: 4 });
    const { deps: next } = await w.deps("prod");
    const further = await failure(runProvision(next, { services, planOnly: true }));
    expect(further.message).toContain("OPSCREW_REPO_READ_TOKEN is not set");
    expect(next.reporter.text()).toContain("Your Portainer token isn't an administrator's");
    expect(next.reporter.text()).toContain("If another repository's previews run there");
  }, 120_000);

  it("keeps production off the Swarm afterwards", async () => {
    const { w, plan, deps } = await withProd();
    const before = w.fake.mutations().length;
    const engine = new FakeEngine({ planJson: portainerPlanJson(plan) });
    const error = await failure(
      runProvision(deps, { services: { ...w.services, engine: async () => engine } }),
    );
    expect(error.message).toContain('runs the previews of "shop-preview"');
    expect(w.fake.mutations()).toHaveLength(before);
    expect(engine.calls).toEqual([]);
  }, 120_000);
});
