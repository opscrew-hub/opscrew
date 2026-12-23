import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { closedPlan } from "../shared/server-address";
import { recordOwnServer, recordServerAddress } from "../shared/server-record";
import {
  ED25519,
  ED25519_FINGERPRINT,
  hostTestPlan,
  ownPlan,
  previewTestPlan,
  SERVER_IPV4,
  type SharedServerProject,
  sharedPreviewTestPlan,
  sharedServerProject,
  testPlan,
  withLaptop,
} from "../testing";
import {
  exportFacts,
  readFacts,
  SHARED_SERVER_SECRET,
  type SharedServerFacts,
  SharedServerFactsSchema,
  sealFacts,
  writeFactsFile,
} from "./facts";
import { type FirstAppDeps, firstAppView } from "./first-app";
import { firstAppPaths } from "./reference";

type Refusal = { code: string; message: string; hint?: string };

/** The first app's own deps: its project's paths, this computer's OpsCrew home. */
function firstDeps(project: SharedServerProject, paths = project.first): FirstAppDeps {
  return { ...project.deps, paths };
}

/** Expects the export to refuse before any change with `message`, and no secret in the refusal. */
async function exportRefuses(
  project: SharedServerProject,
  message: RegExp,
  deps = firstDeps(project),
) {
  const error = await exportFacts(deps).then(
    () => undefined,
    (thrown: unknown) => thrown as Refusal,
  );
  expect(error).toMatchObject({ code: "PHASE_PRECONDITION", message });
  expect(error?.message).toMatch(/Nothing was changed\.$/);
  expect(JSON.stringify(error)).not.toContain(project.firstKey);
  return error;
}

/** A first app's facts, as the export builds them, for `plan` (default: `shop`, provisioned). */
function facts(plan: DeployPlan = testPlan({ deployed: true, domain: "shop.example.com" })) {
  return {
    schemaVersion: 1,
    kind: "opscrew-shared-server",
    environment: "prod",
    plan,
    address: { ipv4: SERVER_IPV4 },
    login: { host: SERVER_IPV4, port: 22 },
    hostKey: { type: "ssh-ed25519", key: ED25519 },
  } satisfies SharedServerFacts;
}

const SOURCE = "$OPSCREW_SHARED_SERVER";

/** Expects `readFacts` to refuse `text` before any change with `message`. */
function readRefuses(text: string, message: RegExp): Refusal | undefined {
  let error: Refusal | undefined;
  try {
    readFacts(text, SOURCE);
  } catch (thrown) {
    error = thrown as Refusal;
  }
  expect(error).toMatchObject({ code: "INVALID_INPUT", message });
  expect(error?.message).toMatch(/Nothing was changed\.$/);
  return error;
}

/** A repository's Actions secrets public key as GitHub gives it: a Curve25519 key in base64. */
function actionsPublicKey(): string {
  const { x = "" } = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" });
  return Buffer.from(x, "base64url").toString("base64");
}

describe("exportFacts", () => {
  it("exports the first app's plan, address, deploy login and pinned host key, with no secret", async () => {
    const project = await sharedServerProject();
    const exported = await exportFacts(firstDeps(project));
    expect(exported).toEqual({
      schemaVersion: 1,
      kind: "opscrew-shared-server",
      environment: "prod",
      plan: await readArtifact("plan", project.first.files.plan),
      address: { ipv4: SERVER_IPV4 },
      login: { host: SERVER_IPV4, port: 22 },
      hostKey: { type: "ssh-ed25519", key: ED25519 },
    });
    expect(exported).not.toHaveProperty("app");
    expect(SharedServerFactsSchema.parse(exported)).toEqual(exported);

    const out = await mkdtemp(join(tmpdir(), "opscrew-facts-out-"));
    const file = await writeFactsFile(project.first, join(out, "shop.facts.json"), exported);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain(project.firstKey);
    expect(text).not.toContain(project.first.files.deployKey);
    expect(readFacts(text, file)).toEqual({ facts: exported, fingerprint: ED25519_FINGERPRINT });
  });

  it("refuses an app with no plan", async () => {
    const project = await sharedServerProject();
    await rm(project.first.files.plan);
    await exportRefuses(project, /has no OpsCrew plan on this computer\./);
  });

  it("refuses an app that is itself a second app", async () => {
    const base = ownPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "inventory" },
      target: { ...base.target, shares: { app: "blog", provider: "hetzner" } },
    });
    const project = await sharedServerProject({ plan });
    await recordOwnServer(project.first, {
      host: SERVER_IPV4,
      user: "deploy",
      agent: false,
      keyPath: project.first.files.deployKey,
      shares: { root: join(project.deps.paths.root, "elsewhere", "blog") },
    });
    await exportRefuses(
      project,
      /^"inventory" itself runs on the server of "blog", which OpsCrew created for that app\./,
    );
  });

  it("refuses an app that is not on a server OpsCrew created", async () => {
    const project = await sharedServerProject({ plan: ownPlan({ deployed: true }) });
    await exportRefuses(project, /^"shop" does not run on a server OpsCrew created/);
  });

  it("refuses a preview environment", async () => {
    const project = await sharedServerProject();
    const preview = firstAppPaths(project.deps.paths, { ...project.ref, environment: "preview" });
    await writeArtifact("plan", preview.files.plan, previewTestPlan());
    await exportRefuses(
      project,
      /^"shop-preview" is a preview environment/,
      firstDeps(project, preview),
    );
  });

  it("refuses a server previews of its repository run on", async () => {
    const project = await sharedServerProject();
    const dev = firstAppPaths(project.deps.paths, { ...project.ref, environment: "dev" });
    await writeArtifact("plan", dev.files.plan, hostTestPlan());
    await writeArtifact(
      "plan",
      firstAppPaths(project.deps.paths, { ...project.ref, environment: "preview" }).files.plan,
      sharedPreviewTestPlan(),
    );
    await exportRefuses(
      project,
      /^The previews of the preview environment run on "shop-dev"'s server/,
      firstDeps(project, dev),
    );
  });

  it("refuses a server whose public SSH is closed", async () => {
    const plan = closedPlan(withLaptop(testPlan({ deployed: true, domain: "shop.example.com" })));
    const project = await sharedServerProject({ plan });
    await exportRefuses(project, /^"shop"'s server takes no public SSH/);
  });

  it("refuses a server on a private network or a VPN", async () => {
    const plan = withLaptop(testPlan({ deployed: true, domain: "shop.example.com" }));
    const project = await sharedServerProject({ plan });
    await exportRefuses(project, /^"shop"'s server is on a private network/);
  });

  it("refuses an app in the middle of a move to another server", async () => {
    const base = testPlan({ deployed: true, domain: "shop.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      retarget: {
        from: { target: base.target },
        step: "created",
        startedAt: "2026-11-05T12:00:00.000Z",
      },
    });
    const project = await sharedServerProject({ plan });
    await exportRefuses(project, /^"shop" is in the middle of a move to another server/);
  });

  it("exports a native LinuxGSM game's server, for a second app without web only (094)", async () => {
    const base = testPlan({ deployed: true });
    const { port: _port, healthPath: _healthPath, ...app } = base.app;
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...app, name: "game", healthCheck: { kind: "process" } },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false, www: false },
      security: { ...base.security, httpAllowedFrom: "any" },
      processes: { workers: [], cron: [] },
      services: [],
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    });
    const project = await sharedServerProject({ plan });
    const facts = await exportFacts(firstDeps(project));
    expect(facts.plan.gameServer).toEqual(plan.gameServer);
    const web = testPlan({ domain: "landing.example.com" });
    await expect(firstAppView(firstDeps(project), { facts }, web)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/^"game" serves no web \(it is a native game\)/),
    });
    const { login } = await firstAppView(firstDeps(project), { facts }, plan);
    expect(login).toEqual(facts.login);
  });

  it("refuses an app that is not provisioned", async () => {
    const project = await sharedServerProject({ plan: testPlan({ domain: "shop.example.com" }) });
    await exportRefuses(project, /^"shop" is not provisioned on this computer/);
  });

  it("refuses when this computer lacks the server's address", async () => {
    const project = await sharedServerProject();
    await recordServerAddress(project.first, undefined);
    await exportRefuses(project, /^This computer does not have the address of "shop"'s server\./);
  });

  it("refuses when this computer lacks the app's deploy key", async () => {
    const project = await sharedServerProject();
    await rm(project.first.files.deployKey);
    await exportRefuses(project, /^This computer does not have the deploy key of "shop"\./);
  });

  it("refuses when this computer lacks the server's pinned host key", async () => {
    const project = await sharedServerProject();
    await rm(project.first.files.knownHosts);
    await exportRefuses(
      project,
      /^This computer does not have the pinned SSH host key of "shop"'s server\./,
    );
  });
});

/** Paths inside the repository folder `root`, given another folder `out` beside it. */
const INSIDE: readonly [string, (root: string, out: string) => string][] = [
  ["a relative path", () => "shop.facts.json"],
  ["a relative path in a subfolder", () => join("opscrew", "shop.facts.json")],
  ["a relative path back in through ..", (root) => `..${sep}${basename(root)}${sep}f.json`],
  ["an absolute path", (root) => join(root, "shop.facts.json")],
  [
    "an absolute path back in through ..",
    (root, out) => `${out}${sep}..${sep}${basename(root)}${sep}f.json`,
  ],
];

describe("writeFactsFile", () => {
  it("writes the facts outside the repository folder, mode 0600, as readFacts reads them", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-facts-repo-"));
    const out = await mkdtemp(join(tmpdir(), "opscrew-facts-out-"));
    const file = join(out, "shop.facts.json");
    expect(await writeFactsFile({ root }, file, facts())).toBe(file);
    expect(readFacts(await readFile(file, "utf8"), file).facts).toEqual(facts());
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    // A relative path is taken from the repository folder, and may leave it.
    const relative = join("..", basename(out), "relative.facts.json");
    expect(await writeFactsFile({ root }, relative, facts())).toBe(
      join(out, "relative.facts.json"),
    );
    expect(await readdir(root)).toEqual([]);
  });

  it.each(INSIDE)("refuses %s inside the repository folder, writing nothing", async (_, path) => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-facts-repo-"));
    const out = await mkdtemp(join(tmpdir(), "opscrew-facts-out-"));
    const error = await writeFactsFile({ root }, path(root, out), facts()).then(
      () => undefined,
      (thrown: unknown) => thrown as Refusal,
    );
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("inside the repository folder"),
    });
    expect(error?.message).toMatch(/Nothing was changed\.$/);
    expect(error?.hint).toMatch(/outside the repository folder/);
    expect(await readdir(root)).toEqual([]);
    expect(await readdir(out)).toEqual([]);
  });
});

describe("sealFacts", () => {
  it("seals the facts for the second app's repository as OPSCREW_SHARED_SERVER", async () => {
    const shop = facts();
    const key = actionsPublicKey();
    const target = { repository: "example/inventory", keyId: "inventory-key-1", key };
    const entry = await sealFacts(shop, target);
    expect(SHARED_SERVER_SECRET).toBe("OPSCREW_SHARED_SERVER");
    expect(entry).toEqual({
      name: "OPSCREW_SHARED_SERVER",
      keyId: "inventory-key-1",
      encryptedValue: expect.stringMatching(/^[A-Za-z0-9+/]+={0,2}$/),
      place: { kind: "repository", repository: "example/inventory" },
    });
    const planText = JSON.stringify(shop.plan);
    for (const plain of [SERVER_IPV4, "shop.example.com", ED25519, planText]) {
      expect(entry.encryptedValue).not.toContain(plain);
      expect(entry.encryptedValue).not.toContain(Buffer.from(plain).toString("base64"));
      expect(Buffer.from(entry.encryptedValue, "base64").toString("latin1")).not.toContain(plain);
    }
    // A sealed box is new each time: the same facts never seal to the same text.
    expect((await sealFacts(shop, target)).encryptedValue).not.toBe(entry.encryptedValue);
  });
});

describe("readFacts", () => {
  it("reads the facts and computes the host key's fingerprint from its key", () => {
    const shop = facts();
    expect(readFacts(`\uFEFF${JSON.stringify(shop, null, 2)}\n`, SOURCE)).toEqual({
      facts: shop,
      fingerprint: ED25519_FINGERPRINT,
    });
  });

  it("reads the app key of a further app in the first app's repository", () => {
    const shop = { ...facts(), app: "admin", environment: "staging" };
    expect(readFacts(JSON.stringify(shop), SOURCE).facts).toEqual(shop);
  });

  it("refuses text that is not JSON", () => {
    const error = readRefuses(
      "{ not json",
      /^The server's facts in \$OPSCREW_SHARED_SERVER are not valid JSON\./,
    );
    expect(error?.hint).toMatch(/opscrew shares export/);
  });

  it("refuses JSON of another kind", () => {
    readRefuses(
      JSON.stringify({ ...facts(), kind: "opscrew-join-request" }),
      /^\$OPSCREW_SHARED_SERVER does not hold a shared server's facts/,
    );
    readRefuses(JSON.stringify(["opscrew-shared-server"]), /does not hold a shared server's facts/);
  });

  it("refuses facts of another version, saying to update OpsCrew in both repositories", () => {
    const error = readRefuses(
      JSON.stringify({ ...facts(), schemaVersion: 2 }),
      /were written by another release of OpsCrew/,
    );
    expect(error?.hint).toMatch(/^Update OpsCrew in both repositories to the same release/);
  });

  it("refuses a plan this release can't parse, saying to update OpsCrew in both repositories", () => {
    const shop = facts();
    const later = {
      ...shop,
      plan: { ...shop.plan, target: { ...shop.plan.target, provider: "a-later-cloud" } },
    };
    const error = readRefuses(JSON.stringify(later), /can't be read by this release of OpsCrew/);
    expect(error?.hint).toMatch(/^Update OpsCrew in both repositories to the same release/);
  });

  it("refuses an unknown field, a fingerprint from the file and a damaged address", () => {
    const shop = facts();
    readRefuses(JSON.stringify({ ...shop, keyFile: "/home/user/.ssh/id_ed25519" }), /are damaged/);
    readRefuses(
      JSON.stringify({
        ...shop,
        hostKey: { ...shop.hostKey, fingerprint: ED25519_FINGERPRINT },
      }),
      /are damaged \(hostKey/,
    );
    readRefuses(JSON.stringify({ ...shop, address: { ipv4: "not an address" } }), /address\.ipv4/);
    readRefuses(
      JSON.stringify({ ...shop, hostKey: { type: "ssh-ed25519", key: "AAAA\nevil" } }),
      /hostKey\.key/,
    );
  });

  it("refuses the facts of an app that is itself a second app", () => {
    const base = ownPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "inventory" },
      target: { ...base.target, shares: { app: "blog", provider: "hetzner" } },
    });
    const error = readRefuses(
      JSON.stringify(facts(plan)),
      /describe "inventory", which itself runs on the server of "blog"/,
    );
    expect(error?.hint).toContain('"blog"');
  });

  it("refuses the facts of an app that is not on a server OpsCrew created", () => {
    readRefuses(
      JSON.stringify(facts(ownPlan({ deployed: true }))),
      /describe "shop", which does not run on a server OpsCrew created/,
    );
  });

  it("refuses the facts of a preview environment", () => {
    readRefuses(
      JSON.stringify(facts(previewTestPlan())),
      /describe "shop-preview", a preview environment/,
    );
  });

  it("refuses the facts of an app in the middle of a move to another server", () => {
    const base = testPlan({ deployed: true, domain: "shop.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      retarget: {
        from: { target: base.target },
        step: "created",
        startedAt: "2026-11-05T12:00:00.000Z",
      },
    });
    readRefuses(JSON.stringify(facts(plan)), /in the middle of a move to another server/);
  });
});
