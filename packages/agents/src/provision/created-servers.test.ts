// Feature 100 (T10020): what provisioning prepares for the servers an app's pool creates (ADR 0042,
// amendment of 2026-12-23, points 9 and 10), and the order the install does it in.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AutoscaleFacts,
  type CreatedServer,
  createdBootId,
  createdSlotsText,
  type DesiredPool,
  HostApplyError,
  type HostPlan,
  type HostStep,
  type HostStepId,
  poolDropInPath,
  poolDropInText,
  poolRecipePath,
  poolRecipeText,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, PoolResource, RemoteExec } from "@opscrew/contracts";
import { type OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  KEPT_START_SCRIPT,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, poolServers } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { generatedValuesFile } from "../shared/app-secrets";
import { readPoolRecord, writePoolRecord } from "../shared/pool-record";
import { updateServerAddresses } from "../shared/server-record";
import { readApprovedControllerHashes, recordApprovedControllerHash } from "../status/controllers";
import {
  createProject,
  createTestPhaseDeps,
  freshFacts,
  ScriptedApprovalHandler,
  testKeyPair,
} from "../testing";
import { createdServer, FakeServerPool, POOL_ID, POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  applyAutoscaleController,
  autoscaleApprovalDetails,
  controlledCopies,
  desiredAutoscaleOf,
  desiredPoolOf,
} from "./autoscale";
import { createdServerPeers, createdServersOf, withSlotKeys } from "./created-servers";

const COPY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCopyControlKey opscrew-copy-control:shop";
const APP_IP = "203.0.113.10";
const DATA_IP = "203.0.113.20";
const ENDPOINTS = { app: APP_IP, data: DATA_IP };
const KEYS = { "web-9": testKeyPair("web-9").publicKey, "job-9": testKeyPair("job-9").publicKey };

const TOKEN = fakeSecret("hcloud-token", "pool");

const NETWORKED = networked(splitPlan());

/** The database on its own server `data`, with a web copy and a worker's on demand. */
function poolPlan(runs: { web?: boolean; worker?: boolean } = {}): DeployPlan {
  return DeployPlanSchema.parse(withCreatedCopies(NETWORKED.plan, runs));
}
/** With the web copy only. */
function webPlan(): DeployPlan {
  return poolPlan({ worker: false });
}

describe("what a server the pool creates starts with", () => {
  const plan = poolPlan();
  const created = createdServersOf(plan, { copyPublicKey: COPY_KEY, endpoints: ENDPOINTS });

  it("is one file for all of them, with their places in it still open", () => {
    const [first] = plan.network?.members ?? [];
    expect(created?.interface).toBe(`wg-opscrew${(first?.port ?? 0) - 51820}`);
    expect(created?.servers).toEqual([
      { name: "web-9", address: expect.stringMatching(/\.90$/), service: "app" },
      { name: "job-9", address: expect.stringMatching(/\.91$/), service: "mailer" },
    ]);
    const file = parse(created?.firstBoot ?? "") as { users: { ssh_authorized_keys: string[] }[] };
    expect(file.users[0]?.ssh_authorized_keys).toEqual([
      expect.stringContaining('command="/usr/local/sbin/opscrew-created-copy shop '),
    ]);
  });

  it("opens its connection to app and to each server with a service it uses", () => {
    expect(createdServerPeers(plan)).toEqual(["app", "data"]);
    for (const member of plan.network?.members ?? []) {
      const host = ENDPOINTS[member.name as keyof typeof ENDPOINTS];
      expect(created?.firstBoot).toContain(`Endpoint = ${host}:${member.port}`);
      expect(created?.firstBoot).toContain(member.publicKey);
    }
    // A server without such a service is none of its business.
    const alone = {
      ...plan,
      services: plan.services.map(({ server: _on, ...service }) => service),
    } as DeployPlan;
    expect(createdServerPeers(alone)).toEqual(["app"]);
    const text = createdServersOf(alone, { copyPublicKey: COPY_KEY, endpoints: { app: APP_IP } });
    expect(text?.firstBoot).not.toContain(DATA_IP);
  });

  it("stops without the network or an address, and is nothing without a pool", () => {
    const inputs = { copyPublicKey: COPY_KEY, endpoints: ENDPOINTS };
    expect(() => createdServersOf({ ...plan, network: undefined }, inputs)).toThrow(
      /no private network/,
    );
    expect(() => createdServersOf(plan, { ...inputs, endpoints: { app: APP_IP } })).toThrow(
      /public address of server data/,
    );
    expect(createdServersOf(NETWORKED.plan, inputs)).toBeUndefined();
  });

  it("gets no shell of OpsCrew's and no pinned host key", () => {
    expect(controlledCopies(plan)).toEqual([]);
    const desired = desiredAutoscaleOf(plan, {
      copyKeySha256: "a".repeat(64),
      pool: { poolId: POOL_ID, copyPublicKey: COPY_KEY, endpoints: ENDPOINTS },
    });
    expect(desired && "copies" in desired ? desired.copies : []).toEqual([
      { name: "web-9", address: expect.any(String), sshPort: 22 },
    ]);
    expect(() => desiredAutoscaleOf(plan, { copyKeySha256: "a".repeat(64) })).toThrow();
  });
});

describe("withSlotKeys", () => {
  it("records the keys app made, and is the same plan once it has them", () => {
    const plan = poolPlan();
    const linked = withSlotKeys(plan, KEYS);
    expect(linked.scaling?.pool?.slots.map((slot) => slot.publicKey)).toEqual(Object.values(KEYS));
    expect(withSlotKeys(linked, KEYS)).toBe(linked);
    expect(withSlotKeys(plan, {})).toBe(plan);
    expect(withSlotKeys(NETWORKED.plan, KEYS)).toBe(NETWORKED.plan);
  });
});

describe("installing the pool", () => {
  const CLEAN = {
    otherApps: [],
    sharedWithPreviews: false,
    otherAppRunner: false,
    copyKeyMisplaced: false,
    hasAlertPath: true,
  };
  const NAMES = (plan: DeployPlan) => poolServers(plan).map((server) => server.name);

  /** The files of the pool's program, as its step leaves them on `app` with these private network keys. */
  function programFiles(step: HostStep, keys: Record<string, string>) {
    const p = (name: string) => String(step.params[name]);
    const servers: CreatedServer[] = JSON.parse(p("servers"));
    const file = (mode: string, sha256: string) => ({ mode, owner: "root", sha256 });
    const dropIn = poolDropInText({
      app: "shop",
      recipeSha256: p("recipeSha256"),
      programSha256: p("programSha256"),
      nodeImage: p("nodeImage"),
      servers: servers.map((server) => server.name),
    });
    const table = createdSlotsText(
      servers.map(({ name, address, service }) => ({
        name,
        address,
        service,
        boot: createdBootId({
          templateSha256: p("firstBootSha256"),
          address,
          service,
          publicKey: keys[name] ?? "",
        }),
      })),
    );
    return {
      "/usr/local/lib/opscrew/pool.sh": file("755", p("scriptSha256")),
      "/usr/local/lib/opscrew/pool.mjs": file("644", p("programSha256")),
      "/usr/local/lib/opscrew/created-copies.sh": file("755", p("copiesSha256")),
      "/etc/systemd/system/opscrew-pool@.service": file("644", p("serviceSha256")),
      "/etc/systemd/system/opscrew-pool@.timer": file("644", p("timerSha256")),
      "/etc/opscrew/controllers/shop/first-boot.template": file("600", p("firstBootSha256")),
      "/srv/apps/shop/.controllers/created.slots": file("644", sha256Hex(table)),
      [poolDropInPath("shop")]: file("644", sha256Hex(dropIn)),
      [poolRecipePath("shop")]: file("644", p("recipeSha256")),
    };
  }

  /**
   * An app whose servers stand, for one `provision` after the other: each applied step changes `on`,
   * what `app` has by now.
   */
  async function world(
    o: {
      env?: Record<string, string>;
      /** What the pool's project has with the id {@link POOL_ID}. */
      resources?: PoolResource[];
      /** What it has with this app's names and labels, and without the id. */
      others?: PoolResource[];
    } = {},
  ) {
    const project = await createProject();
    const requests: ApprovalRequest[] = [];
    let decline: string | undefined;
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: o.env ?? { OPSCREW_CONTROLLER_HCLOUD_TOKEN: TOKEN },
      approvalHandler: new ScriptedApprovalHandler((request) => {
        requests.push(request);
        if (decline !== undefined && request.title.includes(decline)) return { approved: false };
        return {
          approved: true,
          ...(request.confirmPhrase === undefined ? {} : { confirmation: request.confirmPhrase }),
        };
      }),
    });
    await updateServerAddresses(deps.paths, () => ({
      schemaVersion: 1,
      deployment: { ipv4: APP_IP },
      servers: { data: { ipv4: DATA_IP } },
    }));
    const values = generatedValuesFile(deps);
    mkdirSync(dirname(values), { recursive: true });
    writeFileSync(values, JSON.stringify({ network: NETWORKED.privateKeys }));

    const on = {
      token: false,
      program: undefined as DeployPlan | undefined,
      /** The pool's own id in its recipe. */
      poolId: POOL_ID,
      /** Its files, once its step ran. */
      files: {} as ReturnType<typeof programFiles> | Record<string, never>,
      keys: undefined as Record<string, string> | undefined,
      /** A deploy ran with the pool in the plan. */
      release: false,
      rehearsed: false,
      scaling: false,
      /** The controller of an earlier plan, whose copies ran on servers that stay. */
      kept: false,
      /** What it listed at the provider. */
      slots: "",
    };
    const pool = new FakeServerPool(o.resources ?? []);
    pool.others = o.others ?? [];
    const recipe = (plan: DeployPlan) => {
      const { provider, location } = plan.scaling?.pool ?? { provider: "", location: "" };
      return { poolId: on.poolId, provider, location, slots: NAMES(plan) };
    };
    const facts = () =>
      ({
        script: null,
        bundle: null,
        service: null,
        timer: null,
        instances: on.kept
          ? [{ app: "shop", dropIn: {}, recipe: {}, timer: { enabled: true, active: true } }]
          : [],
        pool: {
          files: on.files,
          timers: { shop: on.program !== undefined },
          ...(on.keys === undefined ? {} : { keys: { shop: on.keys } }),
          tokens: on.token ? ["shop"] : [],
          releases: on.release ? ["shop"] : [],
          rehearsed: on.rehearsed ? { shop: "hetzner nbg1" } : {},
          recipes: on.program === undefined ? {} : { shop: recipe(on.program) },
          listed: {
            shop: [...on.slots.matchAll(/^(\S+) ready (\d+) /gm)].map(([, name, id]) => ({
              name,
              id,
            })),
          },
        },
      }) as unknown as AutoscaleFacts;
    const answer = (command: string): string => {
      if (command.includes("==opscrew-pool:")) {
        const { slots, ...at } = on.program === undefined ? { slots: [] } : recipe(on.program);
        const json = JSON.stringify({ ...at, slots: slots.map((name) => ({ name })) });
        const said = on.program === undefined ? ["", ""] : ["yes", json];
        return `==opscrew-pool:program\n${said[0]}\n==opscrew-pool:recipe\n${said[1]}\n==opscrew-pool:slots\n${on.slots}==opscrew-pool:end\n`;
      }
      const name = /# opscrew-host: ([a-z.-]+)/.exec(command)?.[1];
      if (name === "privilege") return "docker\n";
      const there = name === "autoscale-pool.check" ? on.token : on.program !== undefined;
      return name?.endsWith(".check") === true ? `state=${there ? "in-place" : "change"}\n` : "";
    };
    const remote = (host: string): RemoteExec => ({
      host,
      run: async (command, options) => ({
        exitCode: 0,
        stdout: host === "app" ? answer(`${command}\n${options?.input ?? ""}`) : "",
        stderr: "",
      }),
    });

    /** Provision's step on `plan`, with everything it did in order. */
    const install = async (
      plan: DeployPlan,
      run: {
        /** The keys `app` makes. */
        keys?: Record<string, string>;
        decline?: string;
        planOnly?: boolean;
        /** Breaks off in this step, before it did anything, or right `after` it. */
        cut?: { step: string; after?: boolean; message?: string };
      } = {},
    ) => {
      const workflow = join(project.root, plan.cicd.workflowPath);
      mkdirSync(dirname(workflow), { recursive: true });
      writeFileSync(
        workflow,
        `${KEPT_START_SCRIPT} ${ACTIVE_COPIES_NOTICE_PREFIX} ${ACTIVE_WORKERS_NOTICE_PREFIX}\n`,
      );
      decline = run.decline;
      requests.length = 0;
      const before = deps.reporter.text().length;
      const trail: string[] = [];
      const plans: HostPlan[] = [];
      const sent: (string | undefined)[] = [];
      let saved = plan;
      const cut = (steps: readonly { id: string }[], done: HostStepId[]) => {
        if (run.cut !== undefined && steps.some((step) => step.id === run.cut?.step)) {
          throw new HostApplyError(
            "COMMAND_FAILED",
            run.cut.message ?? "The connection to the server was lost.",
            done,
            { hint: "Nothing after this step was changed." },
          );
        }
      };
      const change = (p: HostPlan) => p.steps.filter((step) => step.state === "change");
      const next: string[] = [];
      const running = applyAutoscaleController(deps, {
        plan,
        services: { serverPool: pool.open },
        phase: "provision",
        command: "opscrew provision",
        next,
        ...(run.planOnly === true ? { planOnly: true } : {}),
        // `--plan-only` has no link: it changes no plan and reaches no other server.
        ...(run.planOnly === true
          ? {}
          : {
              link: {
                save: async (keys) => {
                  trail.push(`saved ${Object.keys(keys).join(" ")}`);
                  saved = withSlotKeys(plan, keys);
                },
                server: async (linked, name) => {
                  expect(linked.scaling?.pool?.slots.every((slot) => slot.publicKey)).toBe(true);
                  return {
                    name,
                    remote: remote(name),
                    facts: {
                      ...freshFacts({ user: "deploy", privilege: "docker" }),
                      network: { dropIn: null, interfaces: [], filterUnit: null, filters: [] },
                    },
                    apply: async (_remote, p) => {
                      cut(change(p), []);
                      trail.push(`${name}: network`);
                      const network = p.steps.find((step) => step.id === "network");
                      for (const slot of linked.scaling?.pool?.slots ?? []) {
                        expect(JSON.stringify(network?.params)).toContain(slot.publicKey);
                      }
                      return { applied: p.steps.map((step) => step.id), skipped: [] };
                    },
                    verifyLogin: async () => true,
                    sshPort: 22,
                    alone: true,
                  };
                },
              },
            }),
        host: {
          appRemote: async () => remote("app"),
          copyRemote: async () => {
            throw new Error("No created server is reached from this computer.");
          },
          inspectApp: async () => ({ ...CLEAN, autoscaleFacts: facts() }),
          ensureCopyKey: async () => ({ publicKey: COPY_KEY, sha256: "a".repeat(64) }),
          apply: async (_remote, p, options) => {
            plans.push(p);
            const done: HostStepId[] = [];
            for (const step of change(p)) {
              if (run.cut?.after !== true) cut([step], done);
              if (step.id === "autoscale-pool") {
                sent.push(options.secrets?.controllerToken);
                on.token = true;
              }
              if (step.id === "pool") {
                on.program = plan;
                on.poolId = JSON.parse(String(step.params.recipe)).poolId;
                on.keys ??= run.keys ?? KEYS;
                on.files = programFiles(step, on.keys);
              }
              if (step.id === "pool-rehearsal") {
                options.onProgress?.("Asking your provider for the server web-9.");
                on.rehearsed = true;
              }
              if (step.id === "autoscale") {
                on.scaling = step.params.remove !== true;
                on.kept = false;
              }
              done.push(step.id);
              trail.push(`app: ${step.id}`);
              cut([step], done);
            }
            return { applied: done, skipped: [] };
          },
        },
      });
      const error = await running.then(
        () => undefined,
        (e: unknown) => e as OpsCrewError,
      );
      const said = deps.reporter.text().slice(before);
      return { trail, plans, requests: [...requests], error, next, said, sent, plan: saved };
    };
    return { install, deps, on, pool };
  }

  const LINKED = ["app: network", "data: network"];

  describe.each([
    ["web copies", { worker: false }],
    ["a worker's copies", { web: false }],
    ["both", {}],
  ])("for %s on demand", (_what, runs) => {
    const plan = poolPlan(runs);
    const names = NAMES(plan);
    const keys = Object.fromEntries(Object.entries(KEYS).filter(([name]) => names.includes(name)));

    it("prepares everything, then waits for a release before it makes or asks for a server", async () => {
      const w = await world();
      const first = await w.install(plan, { keys });
      expect(first.error).toBeUndefined();
      expect(first.trail).toEqual([
        "app: autoscale-pool",
        "app: pool",
        `saved ${names.join(" ")}`,
        ...LINKED,
      ]);
      expect(first.requests.map((request) => request.confirmPhrase)).toEqual([
        "shop-prod",
        undefined,
        undefined,
      ]);
      expect(first.next.join()).toMatch(/let it deploy.*`opscrew provision`.*tries one server/s);
      // What can make a server is on record, and scaling isn't.
      expect(await readPoolRecord(w.deps.paths)).toMatchObject({
        servers: names.map((name) => ({ name })),
      });
      expect(await readApprovedControllerHashes(w.deps.paths)).toEqual({
        pool: expect.stringMatching(/^[0-9a-f]{64}$/),
      });

      // Nothing changes until that deploy, and nothing is asked again.
      const again = await w.install(first.plan);
      expect([again.trail, again.requests, again.error]).toEqual([[], [], undefined]);
      expect(again.next).toHaveLength(1);

      w.on.release = true;
      const second = await w.install(first.plan);
      expect(second.error).toBeUndefined();
      expect(second.trail).toEqual(["app: pool-rehearsal", "app: autoscale"]);
      expect(second.requests).toHaveLength(1);
      expect(second.next).toEqual([]);
      expect((await readApprovedControllerHashes(w.deps.paths)).autoscale).toMatch(
        /^[0-9a-f]{64}$/,
      );

      const third = await w.install(first.plan);
      expect(third.trail).not.toContain("app: pool-rehearsal");
    });
  });

  it("takes the controller of the kept copies away in the first run, and says that nothing scales", async () => {
    const w = await world();
    w.on.kept = true;
    await recordApprovedControllerHash(w.deps.paths, "autoscale", "d".repeat(64));
    const shown = await w.install(poolPlan(), { planOnly: true });
    expect(shown.said).toMatch(
      /Until then scaling is off.*Remove the bounded autoscaling controller for shop/s,
    );
    expect(w.on.kept).toBe(true);

    const { error, trail, requests, next, plan } = await w.install(poolPlan());
    expect(error).toBeUndefined();
    // Before the program is there, which that controller could ask for a server.
    expect(trail.slice(0, 3)).toEqual(["app: autoscale", "app: autoscale-pool", "app: pool"]);
    expect(requests[0]).toMatchObject({
      title: 'Remove bounded autoscaling controller for "shop"',
      confirmPhrase: "shop-prod",
      details: expect.stringMatching(/after the next deploy.*Until then scaling is off/s),
    });
    expect(next.join()).toMatch(/no server is made, and scaling is off/);
    expect([w.on.kept, w.on.scaling]).toEqual([false, false]);
    expect(await readApprovedControllerHashes(w.deps.paths)).not.toHaveProperty("autoscale");
    // Once is enough, and the second run turns the new one on.
    expect((await w.install(plan)).trail).toEqual([]);
    w.on.release = true;
    expect((await w.install(plan)).trail).toEqual(["app: pool-rehearsal", "app: autoscale"]);
  });

  it("installs it in one run when app has a release for it, and counts what follows", async () => {
    const w = await world();
    w.on.release = true;
    const { trail, requests, error } = await w.install(poolPlan());
    expect(error).toBeUndefined();
    expect(trail).toEqual([
      "app: autoscale-pool",
      "app: pool",
      "saved web-9 job-9",
      ...LINKED,
      "app: pool-rehearsal",
      "app: autoscale",
    ]);
    expect(requests).toHaveLength(4);
    expect(requests[0]?.details).toMatch(/Up to 3 more approvals follow/);
  });

  it("says in the first approval what it is for, what can be lost and what still follows", async () => {
    const w = await world();
    const { requests, plans, sent, said } = await w.install(poolPlan());
    const details = requests[0]?.details ?? "";
    expect(details).toContain(autoscaleApprovalDetails(poolPlan())[0]);
    // Who can use the credential, and beyond which bound (point 5).
    expect(details).toContain("beyond your monthlyBudgetCap");
    // The program is lost with app, and its servers go on (point 16).
    expect(details).toMatch(/If app is lost.*web-9 and job-9.*cost money until/s);
    expect(details).toMatch(/Up to 2 more approvals.*app and data.*After the next deploy/s);
    // The pool's token is on app, so it may not say that no cloud credential is.
    expect(details).not.toContain("no cloud");
    // The credential goes to app alone, on standard input.
    expect(sent.map((text) => JSON.parse(text ?? "{}"))).toEqual([
      { OPSCREW_CONTROLLER_HCLOUD_TOKEN: TOKEN },
    ]);
    const shown = JSON.stringify([requests, plans, said, w.deps.audit.entries]);
    expect(shown).not.toContain(TOKEN);
  });

  it("says in the last approval what the try costs, and shows how far it is", async () => {
    const w = await world();
    w.on.release = true;
    const { requests, said } = await w.install(withSlotKeys(poolPlan(), KEYS));
    expect(requests).toHaveLength(2);
    expect(requests[0]?.details).toMatch(/One more approval follows/);
    expect(requests[1]?.details).toMatch(
      /Try one server on demand.*0\.01 EUR\), and at most 3 \(0\.03 EUR\)/s,
    );
    expect(said).toContain("Asking your provider for the server web-9.");
  });

  it("asks for a token before anything, unless app has the pool's", async () => {
    const w = await world({ env: {} });
    const without = await w.install(poolPlan());
    expect(without.error?.code).toBe("CREDENTIALS_MISSING");
    expect([without.trail, without.requests]).toEqual([[], []]);
    expect(await readPoolRecord(w.deps.paths)).toBeUndefined();

    const linked = withSlotKeys(poolPlan(), KEYS);
    Object.assign(w.on, { token: true, program: linked, keys: KEYS, release: true });
    const has = await w.install(linked);
    expect(has.error).toBeUndefined();
    expect(has.trail).toContain("app: autoscale");
    expect(has.trail).not.toContain("app: autoscale-pool");
    // The program is there and its token isn't: only root on app sees that.
    w.on.token = false;
    expect((await w.install(linked)).error?.code).toBe("CREDENTIALS_MISSING");
  });

  // Two setups of this app can have the same names and labels: the id alone tells their servers apart.
  describe("the pool's own id", () => {
    const OTHER = "f0e1d2c3b4a5";
    const ID = /^[0-9a-f]{12}$/;
    const LISTED = "slots 1 2 - 1766484000\nweb-9 ready 41 used 1766484000 1766484000 - 0\nend\n";

    it("is one from the first plan that is shown to the recipe on app and the record", async () => {
      const w = await world();
      const shown = await w.install(poolPlan(), { planOnly: true });
      const id = /The pool's own id is ([0-9a-f]{12}):/.exec(shown.said)?.[1] ?? "";
      expect(id).toMatch(ID);
      // It counts only once it is approved, and a plan that is shown again is the same one.
      expect(await readPoolRecord(w.deps.paths)).toBeUndefined();
      const refused = await w.install(poolPlan(), { decline: "creates servers on demand" });
      expect(refused.requests[0]?.details).toContain(id);
      const first = await w.install(poolPlan());
      expect(first.requests[0]?.planHash).toBe(refused.requests[0]?.planHash);
      expect([w.on.poolId, (await readPoolRecord(w.deps.paths))?.poolId]).toEqual([id, id]);
      expect((await w.install(first.plan)).trail).toEqual([]);
      // Every call to the provider went by it.
      expect(new Set(w.pool.opened)).toEqual(new Set([id]));
      const other = await world();
      await other.install(poolPlan());
      expect(other.on.poolId).toMatch(ID);
      expect(other.on.poolId).not.toBe(id);
    });

    it("comes from app on a computer that has no record of the pool", async () => {
      const w = await world({ resources: createdServer("web-9", 41) });
      const linked = withSlotKeys(poolPlan(), KEYS);
      Object.assign(w.on, { token: true, program: linked, keys: KEYS, poolId: OTHER });
      w.pool.poolId = OTHER;
      const { error } = await w.install(linked);
      expect(error).toBeUndefined();
      expect([w.on.poolId, (await readPoolRecord(w.deps.paths))?.poolId]).toEqual([OTHER, OTHER]);
    });

    it("stops everything while the record and app have different ones, and names both", async () => {
      for (const env of [undefined, {}]) {
        const w = await world(env === undefined ? {} : { env });
        await writePoolRecord(w.deps.paths, POOL_RECORD);
        const linked = withSlotKeys(poolPlan(), KEYS);
        const there = { token: true, program: linked, keys: KEYS, release: true };
        Object.assign(w.on, there, { poolId: OTHER });
        const { error, trail, requests } = await w.install(linked);
        expect(error).toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringMatching(
            new RegExp(`${POOL_ID} here, and ${OTHER} on app.*Nothing was changed`, "s"),
          ),
          hint: expect.stringMatching(/other computer.*delete \.opscrew\/pool\.json/s),
        });
        expect([trail, requests, w.pool.deleted]).toEqual([[], [], []]);
        expect(await readPoolRecord(w.deps.paths)).toEqual(POOL_RECORD);
      }
    });

    it("isn't on servers with the same app, environment and names: named, never touched", async () => {
      const others = createdServer("web-9", 41);
      // Without any id, and with another pool's.
      for (const place of [{ others }, { resources: others }]) {
        const w = await world(place);
        const { error, trail, requests } = await w.install(poolPlan());
        expect(error).toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringMatching(/server web-9 \(id 41\).*without the id.*Nothing was/s),
          hint: expect.stringMatching(/delete them yourself.*https:\/\/console\.hetzner/s),
        });
        expect([trail, requests, w.pool.deleted]).toEqual([[], [], []]);
        expect(await readPoolRecord(w.deps.paths)).toBeUndefined();
      }
    });

    it("isn't on one that turns up later either, before the try and after it", async () => {
      for (const rehearsed of [false, true]) {
        const w = await world();
        const first = await w.install(poolPlan());
        w.pool.others = createdServer("web-9", 41);
        Object.assign(w.on, { release: true, rehearsed });
        const { error, trail, requests } = await w.install(first.plan);
        expect(error?.message).toContain("server web-9 (id 41)");
        expect([trail, requests, w.pool.deleted]).toEqual([[], [], []]);
      }
    });

    // `app` was lost and is made anew: nothing there knows its servers any more, and they cost money.
    it("finds those from before app was made anew, which an approval names before they go", async () => {
      const w = await world({ resources: createdServer("web-9", 41) });
      await writePoolRecord(w.deps.paths, POOL_RECORD);
      const first = await w.install(poolPlan());
      expect(first.error).toBeUndefined();
      expect(w.on.poolId).toBe(POOL_ID);
      expect(first.next.join()).toMatch(
        /server web-9 \(cx23, nbg1, id 41\).*until then they cost/s,
      );
      Object.assign(w.on, { slots: LISTED, release: true });
      const { error, requests, trail } = await w.install(first.plan);
      expect(error).toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.details).toMatch(/First it deletes.*web-9 \(id 41\)/s);
      expect(trail).toEqual(["app: pool-rehearsal", "app: autoscale"]);
    });

    // The new program has listed nothing when the run that installs it asks for the try too.
    it("has one run that installs and tries name them before they go", async () => {
      const w = await world({ resources: createdServer("web-9", 41) });
      await writePoolRecord(w.deps.paths, POOL_RECORD);
      w.on.release = true;
      const { error, requests, trail } = await w.install(poolPlan());
      expect(error).toBeUndefined();
      expect(trail).toContain("app: pool-rehearsal");
      expect(requests).toHaveLength(4);
      expect(requests[3]?.details).toMatch(/First it deletes.*web-9 \(id 41\)/s);
    });

    it("has the approval name one that isn't in the program's list yet", async () => {
      const w = await world({ resources: createdServer("web-9", 41) });
      await writePoolRecord(w.deps.paths, POOL_RECORD);
      const first = await w.install(poolPlan());
      w.pool.resources = [...createdServer("web-9", 41), ...createdServer("job-9", 51)];
      Object.assign(w.on, { slots: LISTED, release: true });
      const { requests } = await w.install(first.plan);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.details).toMatch(
        /First it deletes.*: job-9 \(id 51\), web-9 \(id 41\)\. It costs/s,
      );
    });

    // An empty list of the token's own project says nothing about the servers of the lost `app`.
    it("has the first approval name the servers on record that nothing lists", async () => {
      const w = await world();
      await writePoolRecord(w.deps.paths, POOL_RECORD);
      const { error, requests, next } = await w.install(poolPlan());
      expect(requests[0]?.details).toMatch(
        /has web-9 and job-9 on record.*may still run and cost money, at most €22\.32 for a whole month.*token of another project.*https:\/\/console\.hetzner\.cloud.*id 0a1b2c3d4e5f.*OPSCREW_CONTROLLER_HCLOUD_TOKEN.*`opscrew provision`/s,
      );
      // It is the user's choice to go on, and once the program is there it is said no more.
      expect(error).toBeUndefined();
      expect([w.on.poolId, next.length]).toEqual([POOL_ID, 1]);
      const shown = await w.install(poolPlan(), { planOnly: true });
      expect(shown.said).not.toContain("on record");
    });

    it("has it name none of them when nothing says that one may run", async () => {
      const emptied = { ...POOL_RECORD, emptied: true as const };
      for (const [record, resources] of [
        [undefined, []],
        [emptied, []],
        // These are listed, so the approval that deletes them names them.
        [POOL_RECORD, createdServer("web-9", 41)],
      ] as const) {
        const w = await world({ resources: [...resources] });
        if (record !== undefined) await writePoolRecord(w.deps.paths, record);
        const { requests } = await w.install(poolPlan());
        expect(requests[0]?.details).not.toContain("on record");
      }
    });

    it("leaves the record as it was when app has another computer's pool by then", async () => {
      const message = `OpsCrew stopped while installing the program: The pool on app has the id ${OTHER}, and this plan has ${POOL_ID}: another computer installed that one.`;
      for (const record of [undefined, { ...POOL_RECORD, emptied: true as const }]) {
        const w = await world();
        if (record !== undefined) await writePoolRecord(w.deps.paths, record);
        const { error, trail } = await w.install(poolPlan(), { cut: { step: "pool", message } });
        expect(trail).toEqual(["app: autoscale-pool"]);
        expect(error?.message).toBe(message);
        expect(error?.hint).toMatch(
          record === undefined
            ? /`opscrew provision` again: it takes the pool's id from app.*rotate controller-token/s
            : /`opscrew provision` again: it says how to go on.*rotate controller-token/s,
        );
        expect(await readPoolRecord(w.deps.paths)).toEqual(record);
        // The next run says what is to do, or goes on with the pool that is there.
        const linked = withSlotKeys(poolPlan(), KEYS);
        Object.assign(w.on, { token: true, program: linked, keys: KEYS, poolId: OTHER });
        const again = await w.install(linked);
        if (record === undefined) expect(again.error).toBeUndefined();
        else expect(again.error?.message).toContain(`${POOL_ID} here, and ${OTHER} on app`);
        const { poolId } = (await readPoolRecord(w.deps.paths)) ?? {};
        expect(poolId).toBe(record === undefined ? OTHER : POOL_ID);
      }
    });

    it("is a new one when record and app are both lost, and the old servers are the user's to delete", async () => {
      const w = await world({ resources: createdServer("web-9", 41) });
      const lost = await w.install(poolPlan());
      expect(lost.error?.message).toContain("server web-9 (id 41)");
      expect([lost.trail, lost.requests, w.pool.deleted]).toEqual([[], [], []]);
      w.pool.resources = [];
      expect((await w.install(poolPlan())).error).toBeUndefined();
      expect(w.on.poolId).toMatch(ID);
      expect(w.on.poolId).not.toBe(POOL_ID);
    });
  });

  it("refuses to replace the token on app by one of another project", async () => {
    const w = await world();
    const linked = withSlotKeys(poolPlan(), KEYS);
    Object.assign(w.on, {
      program: linked,
      keys: KEYS,
      release: true,
      slots: "slots 1 1 - 1766484000\nweb-9 ready 41 used 1766484000 1766484000 - 0\nend\n",
    });
    const { error, trail } = await w.install(linked);
    expect(error?.message).toMatch(/lists none of shop's servers on demand \(web-9\)/);
    expect(trail).toEqual([]);
  });

  // The Accept of T10008: whatever is cut, no server costs money without a word of it.
  describe("when it is cut", () => {
    const steps: [string, boolean, string[]][] = [
      ["autoscale-pool", false, []],
      ["autoscale-pool", true, ["app: autoscale-pool"]],
      ["pool", true, ["app: autoscale-pool", "app: pool"]],
      ["network", false, ["app: autoscale-pool", "app: pool", "saved web-9 job-9"]],
    ];
    it.each(steps)(
      "in %s (after it: %s), has the pool on record and goes on",
      async (step, after, trail) => {
        const w = await world();
        const cut = await w.install(poolPlan(), { cut: { step, after } });
        expect(cut.error?.message).toContain("connection to the server was lost");
        expect(cut.trail).toEqual(trail);
        expect((await readPoolRecord(w.deps.paths))?.servers).toHaveLength(2);
        // Nothing but the program can make a server, and only when the scaling controller asks.
        expect(w.on.scaling).toBe(false);
        const again = await w.install(cut.plan);
        expect(again.error).toBeUndefined();
        expect(w.on.token && w.on.program !== undefined).toBe(true);
        expect(again.trail).not.toContain(trail[0] ?? "nothing was done");
      },
    );

    it("in the try, names its server, the cost and how to delete it, and leaves scaling off", async () => {
      const w = await world();
      const linked = withSlotKeys(poolPlan(), KEYS);
      expect((await w.install(linked)).error).toBeUndefined();
      w.on.release = true;
      const cut = await w.install(linked, { cut: { step: "pool-rehearsal" } });
      expect((await readPoolRecord(w.deps.paths))?.poolId).toBe(w.on.poolId);
      expect(cut.error?.message).toContain("connection to the server was lost");
      expect(cut.error?.hint).toMatch(/web-9.*for a whole month.*console\.hetzner\.cloud/s);
      expect(w.on.scaling).toBe(false);
      expect(await readApprovedControllerHashes(w.deps.paths)).not.toHaveProperty("autoscale");
      expect((await w.install(linked)).trail).toContain("app: pool-rehearsal");
    });

    it("after the try, is told as any other step, and doesn't try again", async () => {
      const w = await world();
      w.on.release = true;
      const linked = withSlotKeys(poolPlan(), KEYS);
      const cut = await w.install(linked, { cut: { step: "autoscale" } });
      expect(cut.error?.hint).toBe("Nothing after this step was changed.");
      const again = await w.install(linked);
      expect(again.trail).toContain("app: autoscale");
      expect(again.trail).not.toContain("app: pool-rehearsal");
    });

    it("says what a token that can only read needs", async () => {
      const w = await world();
      w.on.release = true;
      const message =
        "OpsCrew stopped while trying a server on demand for shop: The try of a server on demand failed, so scaling isn't on. Nothing of it is left at your provider. Hetzner refused it (HTTP 403, forbidden).";
      const cut = await w.install(poolPlan(), { cut: { step: "pool-rehearsal", message } });
      expect(cut.error?.message).toBe(message);
      expect(cut.error?.hint).toMatch(/only read.*OPSCREW_CONTROLLER_HCLOUD_TOKEN/s);
    });
  });

  it("gives up a key on app that the plan doesn't have: a rotation of them stopped there", async () => {
    const old = testKeyPair("web-9 before").publicKey;
    const w = await world();
    w.on.keys = { "web-9": old };
    const { plans } = await w.install(webPlan());
    expect(plans[0]?.steps.find((step) => step.id === "pool")?.params.retiredKeys).toBe(old);
    const same = await world();
    same.on.keys = { "web-9": KEYS["web-9"] };
    const kept = await same.install(withSlotKeys(webPlan(), KEYS));
    const step = kept.plans[0]?.steps.find((each) => each.id === "pool");
    expect(step?.params).not.toHaveProperty("retiredKeys");
  });

  it("installs no controller while a server has no key, or when the program is declined", async () => {
    const w = await world();
    const without = await w.install(poolPlan(), { keys: { "web-9": KEYS["web-9"] } });
    expect(without.error?.message).toMatch(/no private network key for job-9/);
    expect(without.trail).toEqual(["app: autoscale-pool", "app: pool"]);
    const other = await world();
    const declined = await other.install(poolPlan(), { decline: "creates servers on demand" });
    expect(declined.error?.code).toBe("APPROVAL_REFUSED");
    expect(declined.trail).toEqual([]);
    expect(await readPoolRecord(other.deps.paths)).toBeUndefined();
  });

  it("has the pool on record from the program on, which can make servers (T10021)", async () => {
    const plan = webPlan();
    const record = { ...POOL_RECORD, servers: POOL_RECORD.servers.slice(0, 1) };
    const w = await world();
    w.on.release = true;
    const half = await w.install(plan, { decline: "autoscaling controller" });
    expect(half.error?.code).toBe("APPROVAL_REFUSED");
    const { poolId } = w.on;
    expect(await readPoolRecord(w.deps.paths)).toEqual({ ...record, poolId });
    const pool = desiredPoolOf(plan, { poolId, copyPublicKey: COPY_KEY, endpoints: ENDPOINTS });
    expect((await readApprovedControllerHashes(w.deps.paths)).pool).toBe(
      sha256Hex(poolRecipeText("shop", "prod", pool as DesiredPool)),
    );
  });

  it("installs nothing over servers this computer still knows of and the plan doesn't have", async () => {
    const w = await world();
    await writePoolRecord(w.deps.paths, { ...POOL_RECORD, location: "fsn1" });
    const { trail, requests, error } = await w.install(webPlan());
    expect(error?.message).toContain("aren't known to be deleted");
    expect([trail, requests]).toEqual([[], []]);
  });

  it("only shows its plans with --plan-only, as far as they can be made", async () => {
    const w = await world();
    const first = await w.install(poolPlan(), { planOnly: true });
    expect(first.error).toBeUndefined();
    expect(first.said).toContain("follow once this one is applied");
    expect(await readPoolRecord(w.deps.paths)).toBeUndefined();
    const { plan } = await w.install(poolPlan());
    const waits = await w.install(plan, { planOnly: true });
    expect(waits.said).toMatch(/let it deploy/);
    w.on.release = true;
    const last = await w.install(plan, { planOnly: true });
    expect(last.said).toContain("Try one server on demand");
    for (const run of [first, waits, last]) expect([run.trail, run.requests]).toEqual([[], []]);
  });
});
