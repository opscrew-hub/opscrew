// Feature 100 (T10020): what provisioning prepares for the servers an app's pool creates (ADR 0042,
// amendment of 2026-12-23, points 9 and 10), and the order the install does it in.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AutoscaleFacts,
  CREATED_COPIES_SCRIPT,
  type DesiredPool,
  type HostPlan,
  poolRecipeText,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  KEPT_START_SCRIPT,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { generatedValuesFile } from "../shared/app-secrets";
import { readPoolRecord, writePoolRecord } from "../shared/pool-record";
import { updateServerAddresses } from "../shared/server-record";
import { readApprovedControllerHashes } from "../status/controllers";
import {
  createProject,
  createTestPhaseDeps,
  freshFacts,
  ScriptedApprovalHandler,
  testKeyPair,
} from "../testing";
import { POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  applyAutoscaleController,
  autoscaleApprovalDetails,
  controlledCopies,
  desiredAutoscaleOf,
  desiredPoolOf,
} from "./autoscale";
import { createdServerPeers, createdServersOf, withSlotKeys } from "./created-servers";

// Every install of a pool is refused until T10008 turns it on, which lifts these two: the schema's
// refusal of on-demand workers, and the provider's word on the pool's credential.
vi.mock("@opscrew/controllers", async (original) => ({
  ...(await original<typeof import("@opscrew/controllers")>()),
  controllerInstallIssues: () => [],
}));

const COPY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCopyControlKey opscrew-copy-control:shop";
const APP_IP = "203.0.113.10";
const DATA_IP = "203.0.113.20";
const ENDPOINTS = { app: APP_IP, data: DATA_IP };
const KEYS = { "web-9": testKeyPair("web-9").publicKey, "job-9": testKeyPair("job-9").publicKey };

const WEB_KEY = { "web-9": KEYS["web-9"] };

const NETWORKED = networked(splitPlan());

/** The database on its own server `data`, with a web copy and a worker's on demand. */
function poolPlan(): DeployPlan {
  return withCreatedCopies(NETWORKED.plan);
}
/** With the web copy only: the recipe can't have a worker's on demand until T10008 either. */
function webPlan(): DeployPlan {
  return withCreatedCopies(NETWORKED.plan, { worker: false });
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
      pool: { copyPublicKey: COPY_KEY, endpoints: ENDPOINTS },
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

  /** Provision's step on `plan`, with everything it did in order. */
  const install = async (
    plan: DeployPlan,
    o: {
      keys?: Record<string, string>;
      /** The keys `app` had before. */
      held?: Record<string, string>;
      decline?: string;
      planOnly?: boolean;
      /** This computer knows of another pool. */
      left?: boolean;
    } = {},
  ) => {
    const project = await createProject();
    const workflow = join(project.root, plan.cicd.workflowPath);
    mkdirSync(dirname(workflow), { recursive: true });
    writeFileSync(
      workflow,
      `${KEPT_START_SCRIPT} ${ACTIVE_COPIES_NOTICE_PREFIX} ${ACTIVE_WORKERS_NOTICE_PREFIX}\n`,
    );
    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((request) => {
        requests.push(request);
        if (o.decline !== undefined && request.title.includes(o.decline)) {
          return { approved: false };
        }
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
    if (o.left === true) {
      await writePoolRecord(deps.paths, { ...POOL_RECORD, app: plan.app.name, location: "fsn1" });
    }
    const trail: string[] = [];
    const plans: HostPlan[] = [];
    const factsOf = (keys: Record<string, string>) =>
      ({
        script: null,
        bundle: null,
        service: null,
        timer: null,
        instances: [],
        pool: { files: {}, timers: {}, keys: { shop: keys } },
      }) as unknown as AutoscaleFacts;
    let facts = o.held === undefined ? undefined : factsOf(o.held);
    const remote = (host: string): RemoteExec => ({
      host,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const run = applyAutoscaleController(deps, {
      plan,
      services: {},
      phase: "provision",
      command: "opscrew provision",
      ...(o.planOnly === true ? { planOnly: true } : {}),
      link: {
        save: async (keys) => {
          trail.push(`saved ${Object.keys(keys).join(" ")}`);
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
              trail.push(`${name}: ${p.steps.map((step) => step.id).join(" ")}`);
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
      host: {
        appRemote: async () => remote("app"),
        copyRemote: async () => {
          throw new Error("No created server is reached from this computer.");
        },
        inspectApp: async () => ({
          ...CLEAN,
          ...(facts === undefined ? {} : { autoscaleFacts: facts }),
        }),
        ensureCopyKey: async () => ({ publicKey: COPY_KEY, sha256: "a".repeat(64) }),
        apply: async (_remote, p) => {
          trail.push(`app: ${p.steps.map((step) => step.id).join(" ")}`);
          plans.push(p);
          if (p.steps.some((step) => step.id === "pool")) {
            facts = factsOf(o.keys ?? KEYS);
          }
          return { applied: p.steps.map((step) => step.id), skipped: [] };
        },
      },
    });
    const error = await run.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: string },
    );
    return { trail, plans, requests, error, deps, said: deps.reporter.text() };
  };

  it("makes the keys, has the app's servers learn them, and only then asks for servers", async () => {
    const { trail, plans, requests, error } = await install(webPlan(), { keys: WEB_KEY });
    expect(error).toBeUndefined();
    expect(trail.map((line) => line.replace(/ network-filter$/, ""))).toEqual([
      "app: pool",
      "saved web-9",
      "app: network",
      "data: network",
      "app: pool autoscale",
    ]);
    expect(requests.map((request) => request.confirmPhrase)).toEqual([
      "shop-prod",
      undefined,
      undefined,
      "shop-prod",
    ]);
    expect(plans[0]?.steps[0]?.reason).toContain(CREATED_COPIES_SCRIPT);
  });

  it("asks nothing about the network again once the plan has the keys", async () => {
    const { trail, requests, error } = await install(withSlotKeys(webPlan(), WEB_KEY), {
      keys: WEB_KEY,
    });
    expect(error).toBeUndefined();
    expect(trail).toEqual(["app: pool", "app: pool autoscale"]);
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.confirmPhrase === "shop-prod")).toBe(true);
  });

  it("gives up a key on app that the plan doesn't have: a rotation of them stopped there", async () => {
    const old = testKeyPair("web-9 before").publicKey;
    const { plans } = await install(webPlan(), { keys: WEB_KEY, held: { "web-9": old } });
    expect(plans[0]?.steps[0]?.params.retiredKeys).toBe(old);
    const same = await install(withSlotKeys(webPlan(), WEB_KEY), { keys: WEB_KEY, held: WEB_KEY });
    expect(same.plans[0]?.steps[0]?.params).not.toHaveProperty("retiredKeys");
  });

  it("installs no controller while a server has no key, or when the program is declined", async () => {
    const without = await install(poolPlan(), { keys: { "web-9": KEYS["web-9"] } });
    expect(without.error?.message).toMatch(/no private network key for job-9/);
    expect(without.trail).toEqual(["app: pool"]);
    const declined = await install(poolPlan(), { decline: "creates servers on demand" });
    expect(declined.error?.code).toBe("APPROVAL_REFUSED");
    expect(declined.trail).toEqual([]);
  });

  it("has the pool on record from the program on, which can make servers (T10021)", async () => {
    const plan = webPlan();
    const record = { ...POOL_RECORD, servers: POOL_RECORD.servers.slice(0, 1) };
    const { deps } = await install(plan, { keys: WEB_KEY });
    expect(await readPoolRecord(deps.paths)).toEqual(record);
    const pool = desiredPoolOf(plan, { copyPublicKey: COPY_KEY, endpoints: ENDPOINTS });
    expect((await readApprovedControllerHashes(deps.paths)).pool).toBe(
      sha256Hex(poolRecipeText("shop", "prod", pool as DesiredPool)),
    );

    const half = await install(plan, { keys: WEB_KEY, decline: "autoscaling controller" });
    expect(half.error?.code).toBe("APPROVAL_REFUSED");
    expect(await readPoolRecord(half.deps.paths)).toEqual(record);
    const declined = await install(plan, { decline: "creates servers on demand" });
    expect(await readPoolRecord(declined.deps.paths)).toBeUndefined();
  });

  it("installs nothing over servers this computer still knows of and the plan doesn't have", async () => {
    const { trail, requests, error } = await install(webPlan(), { left: true });
    expect(error?.message).toContain("aren't known to be deleted");
    expect([trail, requests]).toEqual([[], []]);
  });

  it("only shows the program's plan at first, and says that more follows", async () => {
    const { trail, said, error } = await install(poolPlan(), { planOnly: true });
    expect(error).toBeUndefined();
    expect(trail).toEqual([]);
    expect(said).toContain("follow once this one is applied");
  });

  it("says in the approval what the servers can cost", async () => {
    const { requests } = await install(withSlotKeys(poolPlan(), KEYS));
    const [first] = autoscaleApprovalDetails(poolPlan());
    expect(JSON.stringify(requests[0])).toContain(JSON.stringify(first).slice(1, 60));
  });
});
