// `opscrew rotate` for previews behind the gate on a Docker Swarm in the user's Portainer (113, D7).
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalRequest } from "@opscrew/contracts";
import { findExecutable, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  failure,
  GATE_SECRET,
  type GateWorld,
  type GateWorldOptions,
  gateStack,
  gateToken,
  gateWorld,
  mergeSetup,
  PACKAGE_TOKEN,
  TUNNEL_TOKEN,
} from "../previews/__fixtures__/gate";
import { previewGateTokenFile } from "../previews/gate-tokens";
import { REGISTRY_TOKEN_VAR } from "../provision/portainer";
import { runProvision } from "../provision/run";
import { gatePreviewTestPlan, testPlan } from "../testing";
import { credentialInventory } from "./inventory";
import { rotateSshKey } from "./keys";
import { rotatePortainerServices } from "./portainer";
import { previewGateConnectors, rotatePreviewToken } from "./previews";
import { credentialsRecordFile, readCredentialsRecord } from "./record";
import { replaceToken } from "./tokens";

const NEW_PACKAGE_TOKEN = fakeSecret("github-token", "gate package token, rotated");

/** Previews that are set up, their pull request merged, and a rotation's deps and plan. */
async function provisioned(options: GateWorldOptions = {}) {
  const w = await gateWorld(options);
  await w.run();
  w.engine.scenario.changes = [];
  await mergeSetup(w);
  const rotating = async (answer?: (request: ApprovalRequest) => boolean) => {
    const { deps, handler } = await w.deps("preview", answer);
    const plan = await readArtifact("plan", deps.paths.files.plan);
    return { deps, plan, handler, services: w.services };
  };
  return { ...w, rotating };
}

const inGitHub = (w: GateWorld) => w.github.environments.get("preview")?.get(GATE_SECRET);
const valuesAtGate = (w: GateWorld) => (gateStack(w)?.Env ?? []).map(({ value }) => value);

describe.skipIf(!findExecutable("git"))("opscrew rotate for the preview gate", () => {
  it("gives the gate the new token's hash and GitHub the token, each approved", async () => {
    const w = await provisioned();
    const old = await gateToken(w);
    const { deps, plan, handler, services } = await w.rotating();
    await rotatePreviewToken(deps, plan, { services });

    const token = await gateToken(w);
    expect(token).not.toBe(old);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(inGitHub(w)).toBe(token);
    expect(gateStack(w)?.file).toContain(sha256Hex(token));
    expect(gateStack(w)?.file).not.toContain(sha256Hex(old));
    // Another computer's drift reads the gate's file, so the deploy branch holds the new one.
    const gateFile = "opscrew/environments/preview/previews/gate/swarm-stack.yaml";
    expect(await w.git(w.root, "show", `opscrew/deploy-setup-2:${gateFile}`)).toContain(
      sha256Hex(token),
    );
    const asked = handler.requests.map(({ kind }) => kind);
    expect(asked.indexOf("stack-apply")).toBeLessThan(asked.indexOf("github-secrets"));
    expect(handler.requests.find(({ kind }) => kind === "stack-apply")).toMatchObject({
      allowDestroy: true,
      confirmPhrase: "shop-preview",
    });
    expect((await readCredentialsRecord(deps)).environments.preview).toMatchObject({
      "preview-token": { generation: 2, rotatedAt: expect.any(String) },
    });
    const said = [
      deps.reporter.text(),
      JSON.stringify([deps.audit.entries, handler.requests]),
      JSON.stringify(w.fake.bodies),
    ].join("\n");
    for (const value of [old, token]) expect(said).not.toContain(value);
  }, 180_000);

  it("changes nothing when it is refused, and goes on with the same token", async () => {
    const w = await provisioned();
    const old = await gateToken(w);
    const file = gateStack(w)?.file;
    const refused = await w.rotating(({ kind }) => kind !== "stack-apply");
    const error = await failure(
      rotatePreviewToken(refused.deps, refused.plan, { services: refused.services }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(await gateToken(w)).toBe(old);
    expect(inGitHub(w)).toBe(old);
    expect(gateStack(w)?.file).toBe(file);
    expect(existsSync(credentialsRecordFile(refused.deps.paths))).toBe(false);
    const hash = refused.handler.requests.find(({ kind }) => kind === "stack-apply")?.planHash;

    // A script approves by the hash an earlier run showed, so the next run's plan is that one.
    const again = await w.rotating();
    await rotatePreviewToken(again.deps, again.plan, { services: again.services });
    expect(again.handler.requests.find(({ kind }) => kind === "stack-apply")?.planHash).toBe(hash);
    expect(inGitHub(w)).toBe(await gateToken(w));
    expect(existsSync(`${previewGateTokenFile(again.deps.paths).file}.next`)).toBe(false);
  }, 180_000);

  it("leaves a token GitHub didn't get to the next provision", async () => {
    const w = await provisioned();
    const old = await gateToken(w);
    const refused = await w.rotating(({ kind }) => kind !== "github-secrets");
    await failure(rotatePreviewToken(refused.deps, refused.plan, { services: refused.services }));
    expect(gateStack(w)?.file).toContain(sha256Hex(await gateToken(w)));
    expect(inGitHub(w)).toBe(old);

    const { requests } = await w.run();
    expect(requests.map(({ kind }) => kind)).not.toContain("stack-apply");
    expect(inGitHub(w)).toBe(await gateToken(w));
    expect(inGitHub(w)).not.toBe(old);
  }, 180_000);

  it("goes on with the new token when it stopped between the gate's update and keeping it", async () => {
    const w = await provisioned();
    const old = await gateToken(w);
    const cut = await w.rotating();
    const append = cut.deps.audit.append.bind(cut.deps.audit);
    cut.deps.audit.append = async (entry) => {
      if (entry.action === "stack change preview-gate-stack") throw new Error("the power went out");
      await append(entry);
    };
    const stopped = rotatePreviewToken(cut.deps, cut.plan, { services: cut.services });
    await expect(stopped).rejects.toThrow("the power went out");
    expect(await gateToken(w)).toBe(old);
    expect(gateStack(w)?.file).not.toContain(sha256Hex(old));
    const { file } = previewGateTokenFile(cut.deps.paths);
    expect(existsSync(`${file}.next`)).toBe(true);

    const { requests } = await w.run();
    // The gate stays as it is, and never takes the old token back.
    expect(requests.map(({ kind }) => kind)).not.toContain("stack-apply");
    const token = await gateToken(w);
    expect(token).not.toBe(old);
    expect(gateStack(w)?.file).toContain(sha256Hex(token));
    expect(inGitHub(w)).toBe(token);
    expect(existsSync(`${file}.next`)).toBe(false);
  }, 180_000);

  it("stops where there is no gate, or none set up yet", async () => {
    const w = await gateWorld();
    const { deps } = await w.deps();
    const early = await failure(rotatePreviewToken(deps, w.plan, { services: w.services }));
    expect(early.code).toBe("PHASE_PRECONDITION");
    expect(early.hint).toContain("opscrew provision --env preview");
    const none = await failure(rotatePreviewToken(deps, testPlan(), { services: w.services }));
    expect(none.message).toContain("has no preview gate");
    expect(w.fake.mutations()).toEqual([]);
  }, 60_000);

  it("keeps an older token of another computer from coming back", async () => {
    const w = await provisioned();
    const { deps } = await w.deps();
    await writeArtifact("credentials", credentialsRecordFile(deps.paths), {
      schemaVersion: 1,
      environments: { preview: { "preview-token": { generation: 2 } } },
    });
    const before = w.fake.mutations().length;
    const error = await failure(runProvision(deps, { services: w.services }));
    expect(error.message).toContain("older values of preview-token");
    expect(error.hint).toContain("opscrew secrets restore --env preview");
    expect(w.fake.mutations()).toHaveLength(before);
  }, 120_000);

  it("replaces the package token at the gate alone, once GitHub says it only reads packages", async () => {
    const options: GateWorldOptions = {
      plan: gatePreviewTestPlan({ deployed: false, previews: { privateImage: true } }),
      publicImage: false,
      env: { [REGISTRY_TOKEN_VAR]: PACKAGE_TOKEN },
      scopes: "read:packages",
    };
    const w = await provisioned(options);
    const same = await w.rotating();
    const known = await failure(
      replaceToken(same.deps, same.plan, "ghcr", { server: same.services }),
    );
    expect(known.message).toContain("OpsCrew already knows");

    options.scopes = "read:packages, delete:packages";
    const wide = await w.rotating();
    wide.deps.env[REGISTRY_TOKEN_VAR] = NEW_PACKAGE_TOKEN;
    const refused = await failure(
      replaceToken(wide.deps, wide.plan, "ghcr", { server: wide.services }),
    );
    expect(refused.code).toBe("CREDENTIALS_INVALID");
    expect(valuesAtGate(w)).toContain(PACKAGE_TOKEN);
    expect(existsSync(credentialsRecordFile(wide.deps.paths))).toBe(false);

    options.scopes = "read:packages";
    const { deps, plan, handler, services } = await w.rotating();
    deps.env[REGISTRY_TOKEN_VAR] = NEW_PACKAGE_TOKEN;
    const result = await replaceToken(deps, plan, "ghcr", { server: services });
    expect(result).toMatchObject({
      copies: [{ kind: "preview-gate" }],
      deletePage: "https://github.com/settings/tokens",
    });
    expect(valuesAtGate(w)).toContain(NEW_PACKAGE_TOKEN);
    expect(valuesAtGate(w)).not.toContain(PACKAGE_TOKEN);
    expect(handler.requests.map(({ kind }) => kind)).not.toContain("github-secrets");
    // The previews that run now keep the old one, which only GitHub can end.
    expect(deps.reporter.text()).toContain("still keeps the old GitHub package token");
    const elsewhere = JSON.stringify([
      [...w.github.secrets],
      [...w.github.environments].map(([name, secrets]) => [name, [...secrets]]),
      deps.audit.entries,
      handler.requests,
      deps.reporter.text(),
    ]);
    for (const value of [PACKAGE_TOKEN, NEW_PACKAGE_TOKEN]) expect(elsewhere).not.toContain(value);
  }, 240_000);

  it("says where a package token stays that the gate no longer needs", async () => {
    const w = await provisioned({
      plan: gatePreviewTestPlan({ deployed: false, previews: { privateImage: true } }),
      publicImage: false,
      env: { [REGISTRY_TOKEN_VAR]: PACKAGE_TOKEN },
      scopes: "read:packages",
    });
    const { plan, deps } = await w.rotating();
    const { privateImage: _off, ...previews } = plan.environment?.previews ?? {};
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      environment: { ...plan.environment, previews },
    } as DeployPlan);
    const after = await w.run({ publicImage: true });
    expect(valuesAtGate(w)).not.toContain(PACKAGE_TOKEN);
    expect(after.deps.reporter.text()).toContain("still keeps the old GitHub package token");
    await mergeSetup(w, "opscrew/deploy-setup-2");
    const again = await w.run({ publicImage: true });
    expect(again.deps.reporter.text()).not.toContain("still keeps");
  }, 180_000);

  it("restarts the gate's connector with the tunnel's new token, once nothing else waits", async () => {
    const w = await provisioned();
    const connectors = async (answer?: (request: ApprovalRequest) => boolean) => {
      const { deps, handler, services } = await w.rotating(answer);
      const command = "opscrew rotate tunnel-token --env preview";
      return { ...previewGateConnectors(deps, { command, services }), handler };
    };
    const values = join(w.root, ".env.preview");
    await writeFile(values, `STRIPE_SECRET_KEY=${fakeSecret("stripe-live-key", "gate waits")}\n`);
    const waiting = await connectors();
    const error = await failure(waiting.check());
    expect(error.message).toContain("has changes besides the rotation's");
    expect(waiting.handler.requests).toEqual([]);
    await w.run();

    const ready = await connectors();
    await ready.check();
    const next = fakeSecret("generic-password", "gate tunnel token, rotated");
    w.engine.scenario.outputs = { tunnel_id: "tunnel-previews", tunnel_token: next };
    await ready.restart([{ module: "tunnel", tunnelId: "tunnel-previews", token: next }]);
    expect(valuesAtGate(w)).toContain(next);
    expect(valuesAtGate(w)).not.toContain(TUNNEL_TOKEN);
    expect(ready.handler.requests.map(({ kind }) => kind)).toContain("stack-apply");
  }, 240_000);

  it("lists the gate's token, and names it where a key or a service is asked for", async () => {
    const w = await provisioned();
    const { deps, plan, services } = await w.rotating();
    const names = (await credentialInventory(deps, plan)).map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["preview-token", "tunnel-token", "github"]));
    for (const none of ["preview-key", "deploy-key", "ghcr", "db", "app"]) {
      expect(names).not.toContain(none);
    }
    const before = w.fake.mutations().length;
    const github = { owner: "acme", repo: "shop", api: w.github };
    for (const attempt of [
      () => rotateSshKey(deps, plan, "preview-key", { github } as never),
      () => rotateSshKey(deps, plan, "deploy-key", { github } as never),
      () => rotatePortainerServices(deps, plan, ["db"], { services: { provision: services } }),
    ]) {
      const error = await failure(attempt());
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("opscrew rotate preview-token --env preview");
    }
    expect(w.fake.mutations()).toHaveLength(before);
  }, 120_000);
});
