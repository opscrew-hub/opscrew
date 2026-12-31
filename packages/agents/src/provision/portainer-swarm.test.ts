import {
  inspectPortainer,
  opscrewStackNames,
  type PortainerFacts,
  portainerClient,
} from "@opscrew/connector-portainer";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { portainerSecretVariables } from "@opscrew/iac-templates";
import {
  type Architecture,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
  serviceOf,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "../design/run";
import {
  approveStacksBeside,
  planAddonStacks,
  removeStackBeside,
  showStacksBeside,
} from "../destroy/portainer-beside";
import { portainerSwarmAddonDifferences } from "../drift/swarm-addons";
import {
  NODE_ID,
  SWARM_ID,
  type SwarmPortainer,
  swarmPlan,
  swarmPortainer,
} from "../portainer/__fixtures__/swarm";
import { portainerSwarmStack, readSwarmDataNode, swarmEnvKeys } from "../portainer/swarm";
import { readPortainerConnection, recordPortainerConnection } from "../shared";
import {
  createTestPhaseDeps,
  fakeCertificate,
  makeRequirements,
  nextPostgresFacts,
  PORTAINER_URL,
  portainerPlan,
  ScriptedApprovalHandler,
} from "../testing";
import {
  preparePortainerStacks,
  preResolvePortainerSwarmAddonEnvs,
  reconcilePortainerSwarmAddons as reconcileForReal,
  reconcilePortainerSwarmScheduleStack,
  refuseForeignSwarmStacks,
  stagedDeployWords,
  swarmConfigsInUseText,
  syncPortainerSwarmScalerStack,
} from "./portainer-flow";

/** The add-ons' reconciliation, which looks at a deployed stack again at once. */
const reconcilePortainerSwarmAddons: typeof reconcileForReal = (deps, input) =>
  reconcileForReal(deps, { sleep: async () => undefined, ...input });

const TOKEN = fakeSecret("generic-password", "portainer-token");
const STRIPE = fakeSecret("stripe-live-key");
const TUNNEL_TOKEN = fakeSecret("generic-password", "app tunnel token");
const CERT = fakeCertificate();

/** The app's stacks prepared for `plan` in a Swarm (or standalone) Portainer, auto-approved. */
async function prepared(
  plan: DeployPlan,
  swarm?: { dataNodeId: string },
  options: Pick<Parameters<typeof swarmPortainer>[0], "inUse" | "containers"> & {
    appNames?: string[];
  } = {},
) {
  const { appNames = ["STRIPE_SECRET_KEY"], ...portainer } = options;
  const deps = await createTestPhaseDeps({
    env: { PORTAINER_API_KEY: TOKEN },
    approvalHandler: new ScriptedApprovalHandler(() => true),
  });
  const fake = swarmPortainer({ token: TOKEN, ...portainer });
  const valueKey = new Uint8Array(32).fill(7);
  const client = portainerClient({ url: PORTAINER_URL, certFingerprint: CERT.fingerprint }, TOKEN, {
    redactor: deps.redactor,
    valueKey,
    request: fake.request,
  });
  const inspect = (): Promise<PortainerFacts> =>
    inspectPortainer(client, {
      environmentId: 3,
      names: opscrewStackNames(plan.app.name),
      allowSwarm: true,
    });
  await recordPortainerConnection(deps.paths, {
    url: PORTAINER_URL,
    certFingerprint: CERT.fingerprint,
    environmentId: 3,
    environmentName: "local",
    arch: "amd64",
    redeploy: "updater",
    web: { mode: "tunnel" },
  });
  const connection = await readPortainerConnection(deps.paths);
  if (connection === undefined) throw new Error("no connection recorded");
  const secrets: Record<string, Record<string, string>> = {};
  for (const { service, secret } of portainerSecretVariables(plan)) {
    secrets[service] = {
      ...secrets[service],
      [secret]: fakeSecret("generic-password", `${service} ${secret}`),
    };
  }
  const stacks = preparePortainerStacks(deps, {
    plan,
    phase: "provision",
    command: "opscrew provision",
    client,
    connection,
    valueKey,
    facts: await inspect(),
    inspect,
    github: { owner: "acme", repo: "shop" },
    repositoryPrivate: false,
    publicImage: true,
    committed: "",
    services: {
      inspectCertificate: async () => CERT,
      randomUUID: () => "6f1c2d3e-4a5b-4c6d-8e7f-901a2b3c4d5e",
      wait: { now: () => 0, sleep: async () => undefined },
    },
    appEnvironment: async () => ({
      appEnv: "",
      buildEnv: "",
      buildSecrets: "",
      names: appNames,
      defaulted: [],
      unresolved: [],
      generated: {},
      values: {
        app: { STRIPE_SECRET_KEY: STRIPE },
        build: {},
        db: { user: "shop", name: "shop", password: secrets.db?.password ?? "" },
        services: secrets,
      },
    }),
    origin: () => ({}),
    ...(swarm === undefined ? {} : { swarm }),
  });
  return { deps, fake, stacks };
}

/**
 * The plan `opscrew design` writes for `facts` on the user's Portainer Swarm (Cloudflare Tunnel,
 * the updater), or its refusal.
 */
async function designedOnSwarm(facts: ProjectFacts) {
  const deps = await createTestPhaseDeps();
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({
      provider: "portainer",
      region: undefined,
      dnsProvider: "cloudflare",
      domain: "app.example.com",
    }),
  );
  await recordPortainerConnection(deps.paths, {
    url: PORTAINER_URL,
    environmentId: 3,
    environmentName: "swarm",
    arch: "amd64",
    redeploy: "updater",
    web: { mode: "tunnel" },
    swarm: true,
  });
  return { deps, design: () => runDesign(deps) };
}

describe("from design to provision on a Swarm Portainer (FR-7509)", () => {
  it("deploys the plan design writes for an app with Postgres and no migrations", async () => {
    const { design } = await designedOnSwarm(nextPostgresFacts());
    const { plan } = await design();
    expect(plan.target).toMatchObject({ provider: "portainer", swarm: true });
    expect(plan.app.releaseCommand).toBeUndefined();
    expect(serviceOf(plan, "postgres")?.options).toEqual({ logins: "separate" });

    const { stacks, fake } = await prepared(
      plan,
      { dataNodeId: NODE_ID },
      { appNames: plan.app.env.map((variable) => variable.name) },
    );
    const result = await stacks.step({ tunnel_token: TUNNEL_TOKEN }, { planOnly: false });
    expect(result.applied).toBe(true);
    expect(fake.swarmIds.get(`opscrew-${plan.app.name}`)).toBe(SWARM_ID);
  });

  it("deploys the plan design writes for an app with Postgres and a migration command (#619)", async () => {
    const { design } = await designedOnSwarm(
      nextPostgresFacts({
        build: {
          buildCommand: "npm run build",
          startCommand: "npm start",
          releaseCommand: "npm run migrate",
        },
      }),
    );
    const { plan } = await design();
    expect(plan.app.releaseCommand).toBe("npm run migrate");
    const { deps, stacks, fake } = await prepared(
      plan,
      { dataNodeId: NODE_ID },
      { appNames: plan.app.env.map((variable) => variable.name) },
    );
    const result = await stacks.step({ tunnel_token: TUNNEL_TOKEN }, { planOnly: false });
    expect(result.applied).toBe(true);
    // The approval says what runs with which login, before the new version.
    expect(deps.reporter.text()).toContain(
      "- the release command `npm run migrate` runs once in the new image, with the login that owns the database (app_owner), which the app never gets. It is stopped after 20 minutes.",
    );
    // The plan binds the file with the command in it, and Portainer gets the owner's password.
    const { stack } = portainerSwarmStack(plan, {}, NODE_ID);
    expect(stack.content).toContain("npm run migrate");
    const app = result.plan.changes.find((change) => change.id === "app-stack");
    expect(app?.params.stackSha256).toBe(sha256Hex(stack.content));
    const env = fake.stacks.find((item) => item.Name === `opscrew-${plan.app.name}`)?.Env ?? [];
    const owner = env.find(({ name }) => name.endsWith("_OWNER_PASSWORD"));
    expect(owner?.value).toBeTruthy();
  });
});

describe("what the approval says of a deploy in stages (#619)", () => {
  const plan = (options: Parameters<typeof swarmPlan>[0], releaseCommand?: string) => {
    const base = swarmPlan(options);
    return {
      ...base,
      app: { ...base.app, ...(releaseCommand === undefined ? {} : { releaseCommand }) },
      services: base.services.map((service) =>
        service.kind === "postgres" ? { ...service, options: { logins: "separate" } } : service,
      ),
    } as DeployPlan;
  };
  const proxy = { mode: "proxy", port: 8080 } as const;

  it("promises the stages only where GitHub can follow them", () => {
    const tunnel = stagedDeployWords(plan({})).join("\n");
    expect(tunnel).toContain("Before each new version starts, the deploy workflow has these done");
    expect(tunnel).not.toContain("one step");
    expect(tunnel).not.toContain("needs GitHub to reach");

    const behindProxy = stagedDeployWords(plan({ web: proxy })).join("\n");
    expect(behindProxy).toContain("Before each new version starts");
    expect(behindProxy).toContain("This needs GitHub to reach the site at shop.example.com.");
    expect(behindProxy).toContain("When it can't, that new version goes in one step");

    const releasing = stagedDeployWords(plan({ web: proxy }, "npm run migrate")).join("\n");
    expect(releasing).toContain("When it can't, the workflow stops before it changes anything.");
    expect(releasing).not.toContain("one step");
    const longer = plan({ web: proxy }, "npm run migrate");
    const words = stagedDeployWords({
      ...longer,
      deploy: { ...longer.deploy, releaseTimeoutMinutes: 90 },
    });
    expect(words.join("\n")).toContain("It is stopped after 90 minutes.");

    const noDomain = stagedDeployWords(plan({ web: proxy, domain: null })).join("\n");
    expect(noDomain).toContain("The app has no domain");
    expect(noDomain).toContain("(db-init)");
    expect(noDomain).toContain("goes in one step");
    expect(noDomain).toContain("also starts when one fails");
    expect(noDomain).not.toContain("the new one isn't started");
  });
});

describe("the app's stacks in a Swarm Portainer (FR-7513, FR-7514)", () => {
  it("creates the stack's configs first, sends exactly its variables, and records the data node", async () => {
    const plan = swarmPlan();
    const { deps, fake, stacks } = await prepared(plan, { dataNodeId: NODE_ID });
    const rendered = portainerSwarmStack(plan, {}, NODE_ID);
    const result = await stacks.step({ tunnel_token: TUNNEL_TOKEN }, { planOnly: false });

    const ids = result.plan.changes.map((change) => change.id);
    expect(ids.indexOf("swarm-configs")).toBeLessThan(ids.indexOf("app-stack"));
    const configs = result.plan.changes.find((change) => change.id === "swarm-configs");
    expect(configs?.params.configs).toEqual(
      rendered.configs.map(({ name, sha256 }) => `${name}=${sha256}`).sort(),
    );
    const app = result.plan.changes.find((change) => change.id === "app-stack");
    expect(app?.params.envKeys).toEqual(swarmEnvKeys(rendered));
    expect(app?.params.volumes).toEqual(["opscrew-shop_db_data", "opscrew-shop_version"]);
    // The plan binds the stack file provision commits; apply was handed that file.
    expect(app?.params.stackSha256).toBe(sha256Hex(rendered.stack.content));
    expect(result.applied).toBe(true);
    expect(result.plan.swarmId).toBe(SWARM_ID);

    // The configs as rendered, then the app's Swarm stack with exactly its variables.
    expect(Object.fromEntries(fake.configs)).toEqual(
      Object.fromEntries(rendered.configs.map(({ name, content }) => [name, content])),
    );
    expect(fake.swarmIds.get("opscrew-shop")).toBe(SWARM_ID);
    const stack = fake.stacks.find((item) => item.Name === "opscrew-shop");
    expect(stack?.Env.map((entry) => entry.name).sort()).toEqual(swarmEnvKeys(rendered));
    expect(stack?.Env.find((entry) => entry.name === "STRIPE_SECRET_KEY")?.value).toBe(STRIPE);

    // The first deploy pins the app's data to the node.
    expect(await readSwarmDataNode(deps.paths)).toBe(NODE_ID);
    // No value in the plan, the output or the audit.
    const published = [
      JSON.stringify(result.plan),
      deps.reporter.text(),
      JSON.stringify(deps.audit.entries),
    ].join("\n");
    for (const value of [STRIPE, TUNNEL_TOKEN, TOKEN]) expect(published).not.toContain(value);
  });

  it("removes the app's configs the stack no longer names after an update, saying which are still in use", async () => {
    const plan = swarmPlan();
    const old = ["opscrew-shop-old-a", "opscrew-shop-old-b"];
    const { deps, fake, stacks } = await prepared(
      plan,
      { dataNodeId: NODE_ID },
      { inUse: ["opscrew-shop-old-b"] },
    );
    await stacks.step({ tunnel_token: TUNNEL_TOKEN }, { planOnly: false });
    // Configs of an earlier stack, labelled with the app, and one made elsewhere.
    const label = [...fake.configApps.values()][0] as string;
    for (const name of old) {
      fake.configs.set(name, `earlier ${name}`);
      fake.configApps.set(name, label);
    }
    fake.configs.set("opscrew-shop-theirs", "made elsewhere");
    deps.reporter.lines.length = 0;

    const result = await stacks.step({ tunnel_token: TUNNEL_TOKEN }, { planOnly: false });
    const removal = result.plan.changes.find(
      (change) => change.id === "swarm-configs" && change.params.action === "remove",
    );
    expect(removal?.params.names).toEqual(old);
    expect(result.plan.changes.map((change) => change.id).indexOf("swarm-configs")).toBeGreaterThan(
      result.plan.changes.map((change) => change.id).indexOf("app-stack"),
    );
    expect([...fake.configs.keys()]).toContain("opscrew-shop-old-b");
    expect([...fake.configs.keys()]).not.toContain("opscrew-shop-old-a");
    expect([...fake.configs.keys()]).toContain("opscrew-shop-theirs");
    expect(deps.reporter.text()).toContain(
      swarmConfigsInUseText(["opscrew-shop-old-b"], "opscrew provision"),
    );
  });

  it("fails closed when the plan's Swarm and the stacks' input disagree", async () => {
    await expect(prepared(swarmPlan())).rejects.toMatchObject({ code: "INTERNAL" });
    await expect(prepared(portainerPlan(), { dataNodeId: NODE_ID })).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });

  it("prepares a Portainer Swarm stack with security.cloudflareAccess enabled (T11310, FR-11313)", async () => {
    const base = swarmPlan();
    const plan: DeployPlan = {
      ...base,
      security: {
        ...base.security,
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    };
    const { stacks, fake } = await prepared(plan, { dataNodeId: NODE_ID });
    const result = await stacks.step({ tunnel_token: TUNNEL_TOKEN }, { planOnly: false });
    expect(result.applied).toBe(true);
    expect(fake.swarmIds.get(`opscrew-${plan.app.name}`)).toBe(SWARM_ID);
  });

  it("installs Portainer Swarm schedule stack when enabled and removes it when turned off in plan.yaml (R3, L5)", async () => {
    const base = swarmPlan();
    const withSchedule: DeployPlan = {
      ...base,
      snapshots: { schedule: { every: "daily", keep: 4 }, drills: { schedule: "weekly" } },
    };
    const withoutSchedule: DeployPlan = { ...base, snapshots: undefined };
    const deps = await createTestPhaseDeps({
      env: { PORTAINER_API_KEY: TOKEN },
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const fake = swarmPortainer({ token: TOKEN });
    const valueKey = new Uint8Array(32).fill(7);
    const client = portainerClient(
      { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
      TOKEN,
      { redactor: deps.redactor, valueKey, request: fake.request },
    );
    const appEnv = async () => ({
      values: {
        db: { user: "shop", name: "shop" },
        services: { db: { password: fakeSecret("generic-password", "db") } },
      },
    });

    // 1. Schedule enabled -> installs opscrew-shop-snapshots stack.
    const installed = await reconcilePortainerSwarmScheduleStack(deps, {
      plan: withSchedule,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
      appEnvironment: appEnv,
    });
    expect(installed.action).toBe("installed");
    expect(fake.stacks.some((s) => s.Name === "opscrew-shop-snapshots")).toBe(true);
    // The app stack's volumes it mounts are that stack's, so `destroy --delete-data` takes them (#758).
    expect(await client.listVolumes(3)).toContainEqual({
      name: "opscrew-shop_snapshots",
      project: "opscrew-shop",
    });

    // 2. Schedule turned off -> removes opscrew-shop-snapshots stack cleanly!
    const removed = await reconcilePortainerSwarmScheduleStack(deps, {
      plan: withoutSchedule,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
      appEnvironment: appEnv,
    });
    expect(removed.action).toBe("removed");
    expect(fake.stacks.some((s) => s.Name === "opscrew-shop-snapshots")).toBe(false);

    // 3. No schedule and no existing stack -> noop.
    const noop = await reconcilePortainerSwarmScheduleStack(deps, {
      plan: withoutSchedule,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
      appEnvironment: appEnv,
    });
    expect(noop.action).toBe("noop");
  });

  it("deploys, reuses across a second app, keeps while shared, and removes unused Swarm add-on stacks on Portainer Swarm (T11313, FR-11318)", async () => {
    const base = swarmPlan();
    const withBeszel: DeployPlan = {
      ...base,
      observability: {
        beszel: {
          enabled: true,
          version: "0.21.1",
          mode: "hub",
          access: "local",
          memoryMb: { hub: 192, agent: 64, proxy: 32 },
        },
      },
    };
    const app2WithBeszel: DeployPlan = {
      ...withBeszel,
      app: { ...withBeszel.app, name: "shop2" },
    };
    const withoutBeszel: DeployPlan = { ...base, observability: undefined };

    const deps = await createTestPhaseDeps({
      env: { PORTAINER_API_KEY: TOKEN },
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const fake = swarmPortainer({
      token: TOKEN,
      serviceAddonLabels: {
        "opscrew-shop": ["beszel"],
      },
    });
    const valueKey = new Uint8Array(32).fill(7);
    const client = portainerClient(
      { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
      TOKEN,
      { redactor: deps.redactor, valueKey, request: fake.request },
    );

    // 1. First app enables Beszel -> deploys dedicated `opscrew-beszel` with non-empty redacted secrets (B3) and warns about bind mounts.
    const first = await reconcilePortainerSwarmAddons(deps, {
      plan: withBeszel,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
    });
    expect(first.actions).toEqual([
      expect.objectContaining({ addon: "beszel", action: "installed" }),
    ]);
    const beszelStack = fake.stacks.find((s) => s.Name === "opscrew-beszel");
    expect(beszelStack).toBeDefined();
    const beszelEnv = Object.fromEntries((beszelStack?.Env ?? []).map((e) => [e.name, e.value]));
    expect(beszelEnv.BESZEL_KEY).toMatch(/^ssh-ed25519 /);
    expect(beszelEnv.BESZEL_USER_EMAIL).toBe("admin@opscrew.invalid");
    // The passwords and tokens are Swarm secrets: the stack has only their names, the plan too.
    const secretFor = (key: string) => {
      const name = beszelEnv[`${key}_SECRET`] ?? "";
      expect(fake.secrets.get(name)?.addon).toBe("beszel");
      return fake.secrets.get(name)?.value ?? "";
    };
    const token = secretFor("BESZEL_TOKEN");
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(secretFor("BESZEL_PASSWORD").length).toBeGreaterThanOrEqual(24);
    expect(secretFor("BESZEL_HUB_KEY")).toContain("OPENSSH PRIVATE KEY");
    expect(fake.secrets.size).toBe(3);
    expect(deps.reporter.text()).toContain("AllowBindMountsForRegularUsers");
    for (const { value } of fake.secrets.values()) {
      expect(JSON.stringify(fake.stacks)).not.toContain(value.split("\n")[1] ?? value);
      expect(deps.reporter.text()).not.toContain(value);
      expect(deps.redactor.redact(`it is ${value}`)).not.toContain(value);
    }

    // 2. Second app on the same Swarm enables Beszel -> reuses `opscrew-beszel` without recreating.
    fake.serviceAddonLabels.set("opscrew-shop2", ["beszel"]);
    const second = await reconcilePortainerSwarmAddons(deps, {
      plan: app2WithBeszel,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
    });
    expect(second.actions).toEqual([{ addon: "beszel", action: "reused" }]);

    // 3. First app turns Beszel off while `opscrew-shop2` still uses it -> kept!
    fake.serviceAddonLabels.delete("opscrew-shop");
    const kept = await reconcilePortainerSwarmAddons(deps, {
      plan: withoutBeszel,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
    });
    expect(kept.actions).toEqual([{ addon: "beszel", action: "kept", usedBy: ["opscrew-shop2"] }]);
    expect(fake.stacks.some((s) => s.Name === "opscrew-beszel")).toBe(true);

    // 4. The second app turns Beszel off too: its service has the label until its next deploy, and no
    // other app's has -> removed cleanly.
    const removed = await reconcilePortainerSwarmAddons(deps, {
      plan: { ...withoutBeszel, app: { ...withoutBeszel.app, name: "shop2" } },
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
    });
    expect(removed.actions).toEqual([
      expect.objectContaining({ addon: "beszel", action: "removed" }),
    ]);
    expect(fake.stacks.some((s) => s.Name === "opscrew-beszel")).toBe(false);
    expect(fake.secrets.size).toBe(0);

    // 5. Portainer add-on stays refused on Portainer Swarm.
    const withPortainerAddon: DeployPlan = {
      ...base,
      portainer: { enabled: true, version: "2.33.7", access: "local" },
    };
    await expect(
      reconcilePortainerSwarmAddons(deps, {
        plan: withPortainerAddon,
        client,
        environmentId: 3,
        swarmId: SWARM_ID,
        dataNodeId: NODE_ID,
      }),
    ).rejects.toThrow(/already runs in your existing Portainer/i);
  });

  it("leaves alone a stack that isn't OpsCrew's and that the plan doesn't use, and refuses it before any change when it does", async () => {
    const base = swarmPlan();
    const deps = await createTestPhaseDeps({
      env: { PORTAINER_API_KEY: TOKEN },
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const fake = swarmPortainer({ token: TOKEN });
    const client = portainerClient(
      { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
      TOKEN,
      { redactor: deps.redactor, valueKey: new Uint8Array(32).fill(7), request: fake.request },
    );
    const at = { environmentId: 3, swarmId: SWARM_ID };
    const step = { client, ...at, dataNodeId: NODE_ID, planOnly: true as const };
    // Made by hand: none has the mark that OpsCrew's own have.
    for (const name of ["opscrew-beszel", "opscrew-shop-snapshots", "opscrew-shop-scaler"]) {
      await client.createSwarmStringStack(at.environmentId, SWARM_ID, {
        name,
        compose: "services:\n  web:\n    image: nginx:1.29\n",
        env: [],
      });
    }
    const stacks = fake.stacks.map(({ Name }) => Name);

    expect((await reconcilePortainerSwarmAddons(deps, { plan: base, ...step })).actions).toEqual(
      [],
    );
    expect(await reconcilePortainerSwarmScheduleStack(deps, { plan: base, ...step })).toEqual({
      action: "noop",
    });
    const scaler = await syncPortainerSwarmScalerStack(deps, client, base, {
      ...step,
      nodeCount: 1,
    });
    expect(scaler).toEqual({ action: "noop", stackName: "opscrew-shop-scaler" });
    await expect(refuseForeignSwarmStacks(client, base, at)).resolves.toBeUndefined();
    for (const name of stacks) {
      expect(deps.reporter.text()).toContain(`Leaving the stack "${name}" in Portainer as it is`);
    }
    expect(fake.stacks.map(({ Name }) => Name)).toEqual(stacks);

    // Without its file from Portainer nothing says whose a stack is: the run stops.
    const unread = Object.assign(Object.create(client) as typeof client, {
      getStackFile: async () => {
        throw new Error("Portainer gave no stack file.");
      },
    });
    const blind = { ...step, client: unread };
    await expect(reconcilePortainerSwarmAddons(deps, { plan: base, ...blind })).rejects.toThrow(
      "Portainer gave no stack file.",
    );
    await expect(
      reconcilePortainerSwarmScheduleStack(deps, { plan: base, ...blind }),
    ).rejects.toThrow("Portainer gave no stack file.");

    const scheduled = DeployPlanSchema.parse({
      ...base,
      snapshots: { schedule: { every: "daily", keep: 4 } },
    });
    await expect(refuseForeignSwarmStacks(client, scheduled, at)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("opscrew-shop-snapshots"),
    });
    const scaled = DeployPlanSchema.parse({
      ...base,
      scaling: {
        swarmAutoscale: {
          app: "shop",
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 5,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
          },
        },
      },
    });
    await expect(refuseForeignSwarmStacks(client, scaled, at)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("opscrew-shop-scaler"),
    });
  });

  /** A Swarm plan whose Grafana Cloud add-on needs a token of the user's. */
  const grafanaCloudPlan = (): DeployPlan => ({
    ...swarmPlan(),
    observability: {
      grafanaCloud: {
        enabled: true,
        version: "1.21.3",
        metrics: { url: "https://prom.example.com/push", user: "123" },
        logs: { url: "https://logs.example.com/push", user: "456" },
        logSampling: 1,
        memoryMb: { alloy: 128, proxy: 32 },
      },
    },
  });

  it("pre-resolves and validates Portainer Swarm add-on env values before app stack deploy (L1)", async () => {
    const withGrafanaCloud = grafanaCloudPlan();
    const deps = await createTestPhaseDeps({
      env: { PORTAINER_API_KEY: TOKEN },
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const fake = swarmPortainer({ token: TOKEN });
    const client = portainerClient(
      { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
      TOKEN,
      { redactor: deps.redactor, valueKey: new Uint8Array(32).fill(7), request: fake.request },
    );
    const preResolve = () =>
      preResolvePortainerSwarmAddonEnvs(deps, {
        plan: withGrafanaCloud,
        client,
        environmentId: 3,
        swarmId: SWARM_ID,
        dataNodeId: NODE_ID,
      });

    // Missing GRAFANA_API_KEY fails closed BEFORE any stack is deployed to Portainer.
    await expect(preResolve()).rejects.toThrow(
      /missing required value \(OPSCREW_GRAFANA_CLOUD_TOKEN\)/,
    );

    // When provided, pre-resolved values are reused cleanly without re-resolving.
    const apiKey = fakeSecret("generic-password", "portainer-grafana-cloud");
    deps.env = { PORTAINER_API_KEY: TOKEN, OPSCREW_GRAFANA_CLOUD_TOKEN: apiKey };
    const preResolved = await preResolve();
    expect(preResolved.get("grafana-cloud")?.env.GRAFANA_API_KEY).toBe(apiKey);
    const reconciled = await reconcilePortainerSwarmAddons(deps, {
      plan: withGrafanaCloud,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
      preResolvedEnv: preResolved,
    });
    expect(reconciled.actions).toEqual([
      expect.objectContaining({ addon: "grafana-cloud", action: "installed" }),
    ]);
    const gcStack = fake.stacks.find((s) => s.Name === "opscrew-grafana-cloud");
    const gcEnv = Object.fromEntries((gcStack?.Env ?? []).map((e) => [e.name, e.value]));
    expect(gcEnv.GRAFANA_API_KEY).toBe(apiKey);

    // The stack stays as it is, so a later run without the token isn't refused.
    deps.env = { PORTAINER_API_KEY: TOKEN };
    expect(await preResolve()).toEqual(new Map());
    const again = await reconcilePortainerSwarmAddons(deps, {
      plan: withGrafanaCloud,
      client,
      environmentId: 3,
      swarmId: SWARM_ID,
      dataNodeId: NODE_ID,
      preResolvedEnv: new Map(),
    });
    expect(again.actions).toEqual([{ addon: "grafana-cloud", action: "reused" }]);

    // One that the user made is refused here as well, before anything changes.
    if (gcStack === undefined) throw new Error("no add-on stack");
    gcStack.file = "services: {}\n";
    await expect(preResolve()).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("shows an add-on's plan with the hash that approves it, and gives another project's stack no secrets of its own", async () => {
    const plan = DeployPlanSchema.parse({
      ...swarmPlan(),
      observability: { beszel: { enabled: true, version: "0.21.1" } },
    });
    const setUp = async () => {
      const deps = await createTestPhaseDeps({
        env: { PORTAINER_API_KEY: TOKEN },
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      const client = portainerClient(
        { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
        TOKEN,
        { redactor: deps.redactor, valueKey: new Uint8Array(32).fill(7), request: fake.request },
      );
      const at = { client, environmentId: 3, swarmId: SWARM_ID, dataNodeId: NODE_ID };
      return {
        deps,
        run: (more: object) => reconcilePortainerSwarmAddons(deps, { plan, ...at, ...more }),
      };
    };
    const fake = swarmPortainer({ token: TOKEN });
    const first = await setUp();
    const [shown] = (await first.run({ planOnly: true })).actions;
    expect(shown?.action).toBe("planned");
    expect(first.deps.reporter.text()).toContain(`--approve ${shown?.planHash}`);
    expect(first.deps.reporter.text()).toMatch(/opscrew-beszel-token-[0-9a-f]{12}/);
    expect(fake.secrets.size).toBe(0);
    // With the app's stack changed too, a script needs both hashes.
    const app = "a".repeat(64);
    await first.run({ planOnly: true, before: [{ hash: app }] });
    expect(first.deps.reporter.text()).toContain(
      `Approve it with \`opscrew provision --approve ${app} --approve ${shown?.planHash}\``,
    );
    // The same values, so the same plan and hash.
    expect((await first.run({})).actions).toEqual([
      { addon: "beszel", action: "installed", planHash: shown?.planHash },
    ]);

    // Another project whose plan renders the stack differently, while the first app uses it.
    fake.serviceAddonLabels.set("opscrew-shop", ["beszel"]);
    const secrets = [...fake.secrets.keys()];
    const other = await setUp();
    const memoryMb = { hub: 256, agent: 64, proxy: 32 };
    const changed = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, name: "blog" },
      observability: { beszel: { enabled: true, version: "0.21.1", memoryMb } },
    });
    expect((await other.run({ plan: changed })).actions).toEqual([
      { addon: "beszel", action: "reused" },
    ]);
    expect(other.deps.reporter.text()).toContain(
      "has the settings of opscrew-shop, whose project turned it on",
    );
    expect([...fake.secrets.keys()]).toEqual(secrets);
  });

  describe("an add-on that the apps of a Swarm share", () => {
    const grafana = (user: string, version = "1.21.3") => ({
      observability: {
        grafanaCloud: {
          enabled: true,
          version,
          metrics: { url: "https://prom.example.com/push", user },
          logs: { url: "https://logs.example.com/push", user },
        },
      },
    });
    const stackOf = (fake: SwarmPortainer, name: string) =>
      fake.stacks.find(({ Name }) => Name === name);

    async function project(fake: SwarmPortainer, app: string, approve = () => true) {
      const token = fakeSecret("generic-password", `grafana-${app}`);
      const deps = await createTestPhaseDeps({
        env: { PORTAINER_API_KEY: TOKEN, OPSCREW_GRAFANA_CLOUD_TOKEN: token },
        approvalHandler: new ScriptedApprovalHandler(approve),
      });
      await recordPortainerConnection(deps.paths, {
        url: PORTAINER_URL,
        certFingerprint: CERT.fingerprint,
        environmentId: 3,
        environmentName: "local",
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "tunnel" },
      });
      const client = portainerClient(
        { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
        TOKEN,
        { redactor: deps.redactor, valueKey: new Uint8Array(32).fill(7), request: fake.request },
      );
      const base = swarmPlan();
      const planOf = (settings: object) =>
        DeployPlanSchema.parse({ ...base, app: { ...base.app, name: app }, ...settings });
      const at = { environmentId: 3, swarmId: SWARM_ID, dataNodeId: NODE_ID };
      return {
        deps,
        client,
        token,
        planOf,
        run: (settings: object, more: object = {}) =>
          reconcilePortainerSwarmAddons(deps, { plan: planOf(settings), client, ...at, ...more }),
        drift: (settings: object) =>
          portainerSwarmAddonDifferences(deps, planOf(settings), client, at, {
            portainer: { client: () => client },
          }),
      };
    }

    it("leaves another project's Grafana Cloud account and Headscale policy as they are", async () => {
      const headscale = {
        headscale: { enabled: true, version: "0.29.8", hostname: "mesh.example.com" },
      };
      for (const [addon, first, second] of [
        ["grafana-cloud", grafana("1234567"), grafana("7654321")],
        ["headscale", headscale, headscale],
      ] as const) {
        const name = `opscrew-${addon}`;
        const fake = swarmPortainer({ token: TOKEN });
        const shop = await project(fake, "shop");
        const blog = await project(fake, "blog");
        expect((await shop.run(first)).actions[0]?.action).toBe("installed");
        fake.serviceAddonLabels.set("opscrew-shop", [addon]);
        const before = structuredClone(stackOf(fake, name));
        expect((await blog.run(second)).actions).toEqual([{ addon, action: "reused" }]);
        expect(blog.deps.reporter.text()).toContain("has the settings of opscrew-shop");
        expect(stackOf(fake, name)).toEqual(before);
        expect(await blog.drift(second)).toContainEqual(
          expect.objectContaining({
            title: `Add-on stack ${name} is not as this project's plan has it`,
            restoredByProvision: false,
          }),
        );
        expect((await shop.drift(first)).filter(({ title }) => title.includes("plan"))).toEqual([]);
      }
    });

    it("moves only the versions on for another project, and names who else uses the add-on", async () => {
      const name = "opscrew-grafana-cloud";
      const fake = swarmPortainer({ token: TOKEN });
      const shop = await project(fake, "shop");
      const blog = await project(fake, "blog");
      await shop.run(grafana("1234567", "1.21.2"));
      fake.serviceAddonLabels.set("opscrew-shop", ["grafana-cloud"]);
      await blog.run(grafana("7654321"), { planOnly: true });
      const text = blog.deps.reporter.text();
      expect(text).toMatch(
        /Set up by opscrew-shop, whose settings and passwords stay\. Only its versions change: .*1\.21\.2 → 1\.21\.3/,
      );
      expect(text).toContain("Also used by: opscrew-shop");
      expect((await blog.run(grafana("7654321"))).actions[0]?.action).toBe("installed");
      const file = await blog.client.getStackFile(stackOf(fake, name)?.Id ?? 0);
      expect(file).toContain("1234567");
      expect(file).not.toContain("7654321");
      expect(file).toContain("dev.opscrew.addon-owner: opscrew-shop");
      expect(stackOf(fake, name)?.Env).toEqual([{ name: "GRAFANA_API_KEY", value: shop.token }]);
    });

    it("lets the next user take it over once the owner's app no longer uses it, with its data's secrets", async () => {
      const fake = swarmPortainer({ token: TOKEN });
      const shop = await project(fake, "shop");
      const blog = await project(fake, "blog");
      const beszel = (hub: number) => ({
        observability: {
          beszel: { enabled: true, version: "0.21.1", memoryMb: { hub, agent: 64, proxy: 32 } },
        },
      });
      await shop.run(beszel(192));
      const before = structuredClone(stackOf(fake, "opscrew-beszel")?.Env);
      await blog.run(beszel(256), { planOnly: true });
      expect(blog.deps.reporter.text()).toContain(
        "Set up by opscrew-shop, which has no service here that uses it",
      );
      expect((await blog.run(beszel(256))).actions[0]?.action).toBe("installed");
      const stack = stackOf(fake, "opscrew-beszel");
      const file = await blog.client.getStackFile(stack?.Id ?? 0);
      expect(file).toContain("dev.opscrew.addon-owner: opscrew-blog");
      const sorted = (env: typeof before) =>
        [...(env ?? [])].sort((a, b) => a.name.localeCompare(b.name));
      expect(sorted(stack?.Env)).toEqual(sorted(before));
      expect(fake.secrets.size).toBe(3);
      // The new owner's next change keeps them too.
      await blog.run(beszel(320));
      expect(sorted(stackOf(fake, "opscrew-beszel")?.Env)).toEqual(sorted(before));
    });

    it("never replaces the passwords of an add-on that is stopped with its own", async () => {
      const name = "opscrew-beszel";
      const fake = swarmPortainer({ token: TOKEN });
      const shop = await project(fake, "shop");
      const blog = await project(fake, "blog");
      const beszel = (hub: number) => ({
        observability: {
          beszel: { enabled: true, version: "0.21.1", memoryMb: { hub, agent: 64, proxy: 32 } },
        },
      });
      await shop.run(beszel(192));
      const before = structuredClone(stackOf(fake, name));
      fake.emptied.add(name);
      for (const one of [blog, shop]) {
        expect((await one.run(beszel(256))).actions[0]?.action).toBe("reused");
        expect(one.deps.reporter.text()).toContain("Start this stack");
        expect(stackOf(fake, name)).toEqual(before);
      }
      expect(fake.secrets.size).toBe(3);
      fake.emptied.clear();
      expect((await blog.run(beszel(256))).actions[0]?.action).toBe("installed");
    });

    it("warns when an add-on it deployed doesn't run, and goes on", async () => {
      const name = "opscrew-grafana-cloud";
      const fake = swarmPortainer({ token: TOKEN });
      const shop = await project(fake, "shop");
      fake.waiting.add(name);
      expect((await shop.run(grafana("1234567"))).actions[0]?.action).toBe("installed");
      const text = shop.deps.reporter.text();
      expect(text).toMatch(/warn: .*opscrew-grafana-cloud doesn't run whole\. .*alloy: /);
      expect(text).toContain(`In Portainer, open Stacks, then ${name}`);
    });

    it("never offers to remove an add-on of an app that isn't deployed yet, and offers the owner's again", async () => {
      const name = "opscrew-grafana-cloud";
      const fake = swarmPortainer({ token: TOKEN });
      let approved = true;
      const shop = await project(fake, "shop", () => approved);
      const blog = await project(fake, "blog");
      await shop.run(grafana("1234567"));
      // The workflow hasn't deployed its app: no service uses the add-on yet.
      expect((await blog.run({})).actions).toEqual([]);
      expect(await blog.drift({})).toEqual([]);
      approved = false;
      expect((await shop.run({})).actions[0]?.action).toBe("noop");
      expect(await shop.drift({})).toEqual([
        expect.objectContaining({ title: expect.stringContaining("after it was turned off") }),
      ]);
      approved = true;
      expect((await shop.run({})).actions[0]?.action).toBe("removed");
      expect(stackOf(fake, name)).toBeUndefined();
    });

    it("destroy removes only its own app's add-on, and none when Portainer doesn't answer", async () => {
      const name = "opscrew-grafana-cloud";
      const fake = swarmPortainer({ token: TOKEN });
      const shop = await project(fake, "shop");
      const blog = await project(fake, "blog");
      await shop.run(grafana("1234567"));
      fake.serviceAddonLabels.set("opscrew-shop", ["grafana-cloud"]);
      const plan = async (one: typeof shop, settings: object, client = one.client) =>
        planAddonStacks(one.deps, client, one.planOf(settings), {
          stacks: await one.client.listStacks(3),
          environmentId: 3,
          swarmId: SWARM_ID,
        });
      const destroy = async (one: typeof shop, settings: object, client = one.client) => {
        const beside = await plan(one, settings, client);
        const approved = await approveStacksBeside(one.deps, beside);
        for (const { removal } of approved) await removeStackBeside(one.deps, removal);
        return { approvals: approved.map(({ approval }) => approval), left: beside.left };
      };
      // Another app uses it: nothing to say to one that doesn't.
      expect(await destroy(blog, {})).toEqual({ approvals: [], left: [] });
      // Its services went meanwhile: nobody uses it, and it is another project's, so it is named.
      fake.serviceAddonLabels.delete("opscrew-shop");
      expect(await destroy(blog, {})).toEqual({
        approvals: [],
        left: [
          expect.stringMatching(
            /^The add-on stack opscrew-grafana-cloud: no app on this Swarm uses it now, and the project of opscrew-shop set it up/,
          ),
        ],
      });
      expect(stackOf(fake, name)).toBeDefined();
      // When Portainer doesn't answer, nobody knows who uses it: it stays, and nobody is said to.
      for (const failing of ["listSwarmServices", "getStackFile"] as const) {
        const broken = {
          ...shop.client,
          [failing]: async () => {
            throw new Error("Portainer did not answer");
          },
        };
        const { approvals, left } = await destroy(shop, grafana("1234567"), broken);
        expect(approvals, failing).toEqual([]);
        expect(left, failing).toEqual([
          expect.stringMatching(
            /opscrew-grafana-cloud\): OpsCrew could not read which apps use them/,
          ),
        ]);
        expect(stackOf(fake, name), failing).toBeDefined();
      }
      expect(shop.deps.reporter.text()).toContain("so it leaves their stacks");
      // Still used by another app.
      fake.serviceAddonLabels.set("opscrew-blog", ["grafana-cloud"]);
      expect(await destroy(shop, grafana("1234567"))).toEqual({ approvals: [], left: [] });
      expect(shop.deps.reporter.text()).toContain(`"${name}" in Portainer because`);
      expect(stackOf(fake, name)).toBeDefined();
      fake.serviceAddonLabels.delete("opscrew-blog");
      // `--plan-only` only shows it.
      await showStacksBeside(shop.deps, await plan(shop, grafana("1234567")), "shop");
      expect(shop.deps.reporter.text()).toContain(
        `Only a run in a terminal removes the stack ${name}, once you type its name`,
      );
      expect(stackOf(fake, name)).toBeDefined();
      // The approval goes into the record of the teardown.
      expect(await destroy(shop, grafana("1234567"))).toEqual({
        approvals: [
          expect.objectContaining({
            approved: true,
            planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        ],
        left: [],
      });
      expect(stackOf(fake, name)).toBeUndefined();
    });

    it("keeps an add-on whose removal isn't approved, and says that no later run asks again", async () => {
      const name = "opscrew-grafana-cloud";
      const fake = swarmPortainer({ token: TOKEN });
      let approve = true;
      const shop = await project(fake, "shop", () => approve);
      await shop.run(grafana("1234567"));
      approve = false;
      const beside = await planAddonStacks(
        shop.deps,
        shop.client,
        shop.planOf(grafana("1234567")),
        { stacks: await shop.client.listStacks(3), environmentId: 3, swarmId: SWARM_ID },
      );
      expect(beside.removals.map((one) => one.name)).toEqual([name]);
      expect(await approveStacksBeside(shop.deps, beside)).toEqual([]);
      expect(beside.left).toEqual([
        expect.stringMatching(/opscrew-grafana-cloud .*its removal was not approved/),
      ]);
      expect(shop.deps.reporter.text()).toContain("doesn't ask for it again");
      expect(stackOf(fake, name)).toBeDefined();
    });
  });

  it("prepares Portainer Swarm stacks with target.edge: nginx and openlitespeed (T11314)", async () => {
    for (const edge of ["nginx", "openlitespeed"] as const) {
      const base = swarmPlan();
      if (base.target.provider !== "portainer") throw new Error("expected portainer target");
      const plan: DeployPlan = {
        ...base,
        target: { ...base.target, edge },
      };
      const { stacks, fake } = await prepared(plan, { dataNodeId: NODE_ID });
      const result = await stacks.step({ tunnel_token: TUNNEL_TOKEN }, { planOnly: false });
      expect(result.applied, edge).toBe(true);
      const { stack, configs } = portainerSwarmStack(plan, {}, NODE_ID);
      expect(stack.content, edge).toContain(`  ${edge}:`);
      expect(stack.content, edge).not.toContain("\n  caddy:\n");
      const appChange = result.plan.changes.find((change) => change.id === "app-stack");
      expect(appChange?.params.stackSha256, edge).toBe(sha256Hex(stack.content));
      if (edge === "nginx") {
        expect(configs.some((c) => c.name.includes("nginx_conf"))).toBe(true);
      } else {
        expect(configs.some((c) => c.name.includes("ols_httpd"))).toBe(true);
      }
      expect(fake.swarmIds.get(`opscrew-${plan.app.name}`)).toBe(SWARM_ID);
    }
  });

  it("stops on a game's UDP port that something else has on the Swarm, and not on its TCP twin", async () => {
    const base = swarmPlan();
    const game = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, publicPorts: [{ port: 25565, protocol: "udp", purpose: "Game" }] },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
    });
    const beside = (protocol: "tcp" | "udp") =>
      prepared(
        game,
        { dataNodeId: NODE_ID },
        { containers: [{ project: "other-game", ports: [{ port: 25565, protocol }] }] },
      );
    await expect(beside("udp")).rejects.toThrow(/25565\/udp is already in use .*other-game/);
    const { stacks } = await beside("tcp");
    expect(stacks.preliminary.findings).toEqual([]);
  });
});
