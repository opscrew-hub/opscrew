/**
 * The `join` host plan (feature 095, research R5): the first app, in its own project, authorizes a
 * second app's deploy key from that app's join request, on the server OpsCrew created for it. One
 * step, `deploy-key` as the login: only the joined app's own lines change.
 */
import { createHash } from "node:crypto";
import type { RunReportJoinRequest } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { deployApp, FakeHost } from "./__fixtures__/fake-host";
import {
  applyApproved,
  ed25519PublicKey,
  rejection,
  SHOP_REPOSITORY,
} from "./__fixtures__/helpers";
import { keyFingerprint } from "./addons";
import {
  APP_RECORDS_DIR,
  checkKeyLine,
  previewKeyLine,
  READY_FLAG,
  SHARED_DIRS,
} from "./constants";
import type { HostFacts } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { type JoinFirstApp, planJoin } from "./join";
import type { HostPlan, HostStep } from "./types";

/** The image root steps run in through Docker (the agents pass `IMAGES.caddy.ref`). */
const IMAGE = `caddy:2.11.7-alpine@sha256:${"0".repeat(63)}1`;
const COMMAND = "opscrew shares join";

/** The first app, whose server it is, as it plans the join in its own project. */
const FIRST: JoinFirstApp = { environment: "prod", name: "inventory" };

// The deploy user's authorized_keys on the first app's server: the first app's deploy key,
// another repository's scheduled check key, a preview key and a line OpsCrew did not write. The
// keys are made at runtime: public keys, never secrets.
const FIRST_KEY = `${ed25519PublicKey()} opscrew-deploy@inventory-0123456789ab`;
const OTHER_CHECK = checkKeyLine(ed25519PublicKey(), "example/other");
const PREVIEW = previewKeyLine(ed25519PublicKey(), "example/inventory", "inventory-preview");
const UNKNOWN = `${ed25519PublicKey()} someone@laptop`;
const FIXTURE = [FIRST_KEY, OTHER_CHECK, PREVIEW, UNKNOWN];

/** The second app's deploy key, as its join request carries it (type and key, no comment). */
const SHOP_KEY = ed25519PublicKey();
/** The line the join writes for it: the request's comment never reaches the server. */
const SHOP_LINE = `${SHOP_KEY} opscrew-join shop`;

/** A server OpsCrew created for "inventory": the deploy login, root only through Docker. */
function createdServer(keys: readonly string[] = FIXTURE): FakeHost {
  const fake = new FakeHost({ login: "deploy", sudo: "none" });
  fake.dockerAccess = true;
  fake.dockerRunning = true;
  fake.runnerPrepared = true;
  fake.packages.set("docker-ce", "5:29.0.1-1~ubuntu.24.04~noble");
  fake.packages.set("docker-compose-plugin", "2.39.4");
  fake.packages.set("docker-buildx-plugin", "0.29.1");
  fake.users.set("deploy", {
    uid: 1000,
    password: false,
    keys: [...keys],
    groups: ["deploy", "docker"],
  });
  for (const path of [...SHARED_DIRS, "/srv/apps/inventory", "/srv/data/inventory"]) {
    fake.dirs.set(path, { owner: "deploy", group: "deploy", mode: "750", entries: 0 });
  }
  fake.files.set(READY_FLAG, "");
  deployApp(fake, "inventory");
  return fake;
}

/** A record of "shop" on the server, as its own provision wrote it. */
function shopRecord(deployKey: string, repository: string | undefined = SHOP_REPOSITORY): string {
  return appRecord("shop", { deployKey, ...(repository === undefined ? {} : { repository }) });
}

/** A record of the second app `app` on the server, with `fields` (its keys, its repository). */
function appRecord(
  app: string,
  fields: { deployKey: string; previousDeployKey?: string; repository?: string },
): string {
  return JSON.stringify({
    schemaVersion: 1,
    app,
    projectId: `${app}-0123456789ab`,
    state: "active",
    access: "public",
    hostnames: [`${app}.example.com`],
    folders: { app: `/srv/apps/${app}`, data: `/srv/data/${app}` },
    composeProject: app,
    services: ["web"],
    memoryMb: 256,
    shares: { app: "inventory" },
    ...fields,
  });
}

/** The join request of "shop" from acme/shop, asking to join "inventory" in prod. */
function request(overrides: Partial<RunReportJoinRequest> = {}): RunReportJoinRequest {
  return {
    schemaVersion: 1,
    kind: "opscrew-join-request",
    app: "shop",
    environment: "prod",
    repository: "acme/shop",
    publicKey: SHOP_KEY,
    first: { environment: "prod", name: "inventory" },
    ...overrides,
  };
}

const facts = (fake: FakeHost): Promise<HostFacts> => inspectHost(fake, { rootImage: IMAGE });
const codes = (hostPlan: HostPlan) => hostPlan.findings.map((finding) => finding.code);
const keysOf = (fake: FakeHost) => fake.users.get("deploy")?.keys;
/** The key (the base64 word) of a public key line. */
const blob = (line: string) => line.split(" ")[1] ?? "";

function onlyStep(hostPlan: HostPlan): HostStep {
  expect(hostPlan.steps).toHaveLength(1);
  const [step] = hostPlan.steps;
  if (step === undefined) throw new Error("no step");
  return step;
}

function apply(fake: FakeHost, hostPlan: HostPlan) {
  return applyApproved(fake, hostPlan, { command: COMMAND });
}

/** What `fn` throws; fails the test when it throws nothing. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

/** A blocked plan: its step blocked, and its apply refused with the server's keys unchanged. */
async function expectRefused(fake: FakeHost, hostPlan: HostPlan): Promise<void> {
  expect(onlyStep(hostPlan).state).toBe("blocked");
  const before = [...(keysOf(fake) ?? [])];
  const error = await rejection(apply(fake, hostPlan));
  expect(error.code).toBe("PHASE_PRECONDITION");
  expect(keysOf(fake)).toEqual(before);
}

describe("planJoin", () => {
  it("plans one deploy-key step as the login whose key line is the join's", async () => {
    const fake = createdServer();
    const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    expect(hostPlan.purpose).toBe("join");
    expect(hostPlan.app).toBe("shop");
    expect(hostPlan.findings).toEqual([]);
    const step = onlyStep(hostPlan);
    expect(step).toMatchObject({ id: "deploy-key", state: "change", scope: "app" });
    expect(step.params).toMatchObject({ user: "deploy", runAs: "login", keys: SHOP_LINE });
    expect(step.params.drop).toBe(blob(SHOP_KEY));
  });

  it("drops the key of the app's record from the same repository: the old line goes", async () => {
    const old = `${ed25519PublicKey()} opscrew-deploy@shop`;
    const fake = createdServer([...FIXTURE, old]);
    fake.files.set(`${APP_RECORDS_DIR}/shop.json`, shopRecord(old));
    const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    expect(hostPlan.findings).toEqual([]);
    const step = onlyStep(hostPlan);
    expect(String(step.params.drop).split(" ").sort()).toEqual([blob(SHOP_KEY), blob(old)].sort());
    await apply(fake, hostPlan);
    expect(keysOf(fake)).toEqual([...FIXTURE, SHOP_LINE]);
  });

  it("names each replaced key of the app's record by its fingerprint and says it stops working", async () => {
    const old = `${ed25519PublicKey()} opscrew-deploy@shop`;
    const older = `${ed25519PublicKey()} opscrew-deploy@shop`;
    const fake = createdServer([...FIXTURE, older, old]);
    fake.files.set(
      `${APP_RECORDS_DIR}/shop.json`,
      appRecord("shop", { deployKey: old, previousDeployKey: older, repository: SHOP_REPOSITORY }),
    );
    const reason = onlyStep(planJoin(await facts(fake), request(), FIRST, FIRST_KEY)).reason ?? "";
    expect(reason).toContain(
      `It replaces the keys "shop" logged in with until now, ${keyFingerprint(older)} and ${keyFingerprint(old)}: they stop working, so anything that still uses them can no longer log in.`,
    );
  });

  it("names a single replaced key, and none when the record's key is the request's", async () => {
    const old = `${ed25519PublicKey()} opscrew-deploy@shop`;
    const fake = createdServer([...FIXTURE, old]);
    fake.files.set(`${APP_RECORDS_DIR}/shop.json`, shopRecord(old));
    const reason = onlyStep(planJoin(await facts(fake), request(), FIRST, FIRST_KEY)).reason ?? "";
    expect(reason).toContain(
      `It replaces the key "shop" logged in with until now, ${keyFingerprint(old)}: it stops working, so anything that still uses it can no longer log in.`,
    );
    const same = createdServer([...FIXTURE, SHOP_LINE]);
    same.files.set(`${APP_RECORDS_DIR}/shop.json`, shopRecord(SHOP_LINE));
    const kept = onlyStep(planJoin(await facts(same), request(), FIRST, FIRST_KEY));
    expect(kept.reason ?? "").not.toContain("stops working");
  });

  it("plans in place when the same key is already there", async () => {
    const fake = createdServer();
    await apply(fake, planJoin(await facts(fake), request(), FIRST, FIRST_KEY));
    const again = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    expect(again.findings).toEqual([]);
    expect(onlyStep(again).state).toBe("in-place");
    const result = await apply(fake, again);
    expect(result.applied).toEqual([]);
    expect(keysOf(fake)).toEqual([...FIXTURE, SHOP_LINE]);
  });

  it("names the app, its repository and the key's fingerprint, and says what the key can reach", async () => {
    const fake = createdServer();
    const reason = onlyStep(planJoin(await facts(fake), request(), FIRST, FIRST_KEY)).reason ?? "";
    const digest = createHash("sha256")
      .update(Buffer.from(blob(SHOP_KEY), "base64"))
      .digest("base64")
      .replace(/=+$/, "");
    expect(reason).toContain('"shop"');
    expect(reason).toContain("acme/shop");
    expect(reason).toContain(`SHA256:${digest}`);
    expect(reason).toContain(
      "This key can run Docker on the server, so it can reach the data of every app there, this app's included.",
    );
    expect(reason).not.toContain("stops working");
  });

  it("changes its hash when any field of the request changes", async () => {
    const found = await facts(createdServer());
    const hashes = [
      request(),
      request({ app: "blog" }),
      request({ environment: "staging" }),
      request({ repository: "acme/other" }),
      request({ publicKey: ed25519PublicKey() }),
      request({ first: { environment: "prod", name: "warehouse" } }),
      request({ first: { environment: "staging", name: "inventory" } }),
      request({ first: { app: "games", environment: "prod", name: "inventory" } }),
    ].map((item) => hostPlanHash(planJoin(found, item, FIRST, FIRST_KEY)));
    expect(new Set(hashes).size).toBe(hashes.length);
  });
});

describe("planJoin's refusals: blocked, nothing applied", () => {
  it("refuses the first app's own name", async () => {
    const fake = createdServer();
    const hostPlan = planJoin(await facts(fake), request({ app: "inventory" }), FIRST, FIRST_KEY);
    expect(codes(hostPlan)).toEqual(["first-app-name"]);
    await expectRefused(fake, hostPlan);
  });

  it("refuses an app whose record on the server names another repository", async () => {
    const fake = createdServer();
    fake.files.set(
      `${APP_RECORDS_DIR}/shop.json`,
      shopRecord(ed25519PublicKey(), "https://github.com/someone/shop"),
    );
    const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    expect(codes(hostPlan)).toEqual(["join-app-taken"]);
    expect(hostPlan.findings[0]?.message).toContain("https://github.com/someone/shop");
    await expectRefused(fake, hostPlan);
  });

  it("refuses a request that names another first app or environment", async () => {
    const fake = createdServer();
    const found = await facts(fake);
    for (const first of [
      { environment: "prod", name: "warehouse" },
      { environment: "staging", name: "inventory" },
      { app: "games", environment: "prod", name: "inventory" },
    ]) {
      const hostPlan = planJoin(found, request({ first }), FIRST, FIRST_KEY);
      expect(codes(hostPlan), JSON.stringify(first)).toEqual(["join-other-server"]);
      await expectRefused(fake, hostPlan);
    }
  });

  it("refuses a key that is another app's recorded deploy key, current or previous", async () => {
    for (const field of ["deployKey", "previousDeployKey"] as const) {
      const blog = `${SHOP_KEY} opscrew-deploy@blog`;
      const fake = createdServer([...FIXTURE, blog]);
      const keys = { deployKey: `${ed25519PublicKey()} opscrew-deploy@blog`, [field]: blog };
      fake.files.set(
        `${APP_RECORDS_DIR}/blog.json`,
        appRecord("blog", { ...keys, repository: "https://github.com/acme/blog" }),
      );
      const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
      expect(codes(hostPlan), field).toEqual(["join-key-taken"]);
      expect(hostPlan.findings[0]?.message).toContain('the deploy key of "blog"');
      await expectRefused(fake, hostPlan);
    }
  });

  it("refuses a key that is the first app's own deploy key", async () => {
    const fake = createdServer();
    const publicKey = FIRST_KEY.split(" ").slice(0, 2).join(" ");
    const hostPlan = planJoin(await facts(fake), request({ publicKey }), FIRST, FIRST_KEY);
    expect(codes(hostPlan)).toEqual(["join-key-taken"]);
    expect(hostPlan.findings[0]?.message).toContain('the deploy key of "inventory"');
    await expectRefused(fake, hostPlan);
  });

  it("refuses a key that is not an ssh-ed25519 key", async () => {
    const fake = createdServer();
    const publicKey = ed25519PublicKey().replace(/^ssh-ed25519 /, "ecdsa-sha2-nistp256 ");
    const hostPlan = planJoin(await facts(fake), request({ publicKey }), FIRST, FIRST_KEY);
    expect(codes(hostPlan)).toEqual(["join-key-type"]);
    await expectRefused(fake, hostPlan);
  });

  it("refuses a key line with options before any plan", async () => {
    const found = await facts(createdServer());
    const publicKey = `command="/bin/sh" ${SHOP_KEY}`;
    expect(thrown(() => planJoin(found, request({ publicKey }), FIRST, FIRST_KEY))).toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("refuses when the app's record on the server cannot be read", async () => {
    const fake = createdServer();
    fake.files.set(`${APP_RECORDS_DIR}/shop.json`, "not a record");
    const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    expect(codes(hostPlan)).toEqual(["app-record-damaged"]);
    await expectRefused(fake, hostPlan);
  });

  it("refuses a login other than the deploy user, which becomes root only through Docker", async () => {
    const fake = createdServer();
    const found = await facts(fake);
    const hostPlan = planJoin(
      { ...found, privilege: "root", user: "root" },
      request(),
      FIRST,
      FIRST_KEY,
    );
    expect(codes(hostPlan)).toEqual(["not-a-created-server"]);
    await expectRefused(fake, hostPlan);
  });
});

describe("applying a join plan", () => {
  it("adds that one line to the deploy user's keys, every other line in its order", async () => {
    const fake = createdServer();
    const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    const result = await apply(fake, hostPlan);
    expect(result.applied).toEqual(["deploy-key"]);
    expect(keysOf(fake)).toEqual([...FIXTURE, SHOP_LINE]);
  });

  it("changes nothing when another line changed since the plan was made", async () => {
    const fake = createdServer();
    const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    const changed = [FIRST_KEY, OTHER_CHECK, PREVIEW, `${ed25519PublicKey()} someone-else@laptop`];
    const deploy = fake.users.get("deploy");
    if (deploy === undefined) throw new Error("no deploy user");
    deploy.keys = [...changed];
    await expect(apply(fake, hostPlan)).rejects.toThrow(/changed since this plan was made/);
    expect(keysOf(fake)).toEqual(changed);
  });

  it("refuses a join plan that holds more than the app's key line as the login", async () => {
    const fake = createdServer();
    const hostPlan = planJoin(await facts(fake), request(), FIRST, FIRST_KEY);
    const step = onlyStep(hostPlan);
    fake.calls.length = 0;
    for (const steps of [
      [step, { ...step, id: "app-dirs" as const }],
      [{ ...step, params: { ...step.params, runAs: "root" } }],
    ]) {
      const error = await rejection(apply(fake, { ...hostPlan, steps }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("join");
    }
    expect(fake.calls).toEqual([]);
    expect(keysOf(fake)).toEqual(FIXTURE);
  });
});
