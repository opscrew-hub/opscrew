/*
 * New passwords for a database in the cluster (feature 125, D6): the Job, the Secrets and the app's
 * pods in that order, and a run stopped at each of them. The database is a table of its logins, which
 * the one-time Secret's Job changes as the real one does.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import type { ApprovalRequest } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import type { PlanService } from "@opscrew/plan-schema";
import { beforeEach, describe, expect, it } from "vitest";
import { k8sPlanFile } from "../provision/kubernetes-client";
import { runProvision } from "../provision/run";
import { rollback } from "../rollback";
import { generatedValuesFile } from "../shared/app-secrets";
import { rotationLines } from "../status/kubernetes";
import {
  type FakeK8sCluster,
  kubernetesProject,
  rollbackGitHub,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_PREV,
  testKubernetesPlan,
} from "../testing";
import { rotateKubernetesSecrets } from "./kubernetes";
import { rotateKubernetesDatabases, rotationSteps } from "./kubernetes-databases";
import { pendingRotationFile, readPendingRotation } from "./values-pending";

type Values = Record<string, string>;

const plan = testKubernetesPlan({
  database: { sizeGb: 10 },
  releaseCommand: "pnpm db:migrate",
  env: [
    { name: "SESSION_SECRET", secret: true, source: "generated" },
    { name: "DATABASE_URL", secret: true, source: "derived" },
  ],
});

const plain = (data: Values): Values =>
  Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, Buffer.from(value, "base64").toString()]),
  );
const secret = (cluster: FakeK8sCluster, name: string): Values =>
  plain((cluster.get("v1", "Secret", name)?.data ?? {}) as Values);

const passwordIn = (url = "") => decodeURIComponent(new URL(url).password);

type Match = (method: string, path: string) => boolean;

/** The app in its namespace, its database's logins, and ways to stop a rotation. */
async function rotating() {
  let onApproval: (request: ApprovalRequest) => boolean = () => true;
  const project = await kubernetesProject({ plan, approve: (request) => onApproval(request) });
  const { deps, services, cluster, handler } = project;
  await runProvision(deps, { publicImage: true, services });
  await project.git(project.root, "checkout", "-q", "main");
  await project.git(project.root, "merge", "-q", "opscrew/deploy-setup");
  handler.requests.length = 0;

  const before = secret(cluster, "shop-db-db");
  /** What the database itself takes. */
  let logins: Values = { ...before };
  const runtime = Object.keys(before).find(
    (name) => before[name] === passwordIn(secret(cluster, "shop-env").DATABASE_URL),
  );
  if (runtime === undefined) throw new Error("the app has no login of the database");
  let jobFails = false;
  /** From the first request that matches on, once a Job is made, none gets an answer, as for a computer cut off. */
  let cutAt: Match | undefined;
  let jobMade = false;
  let cut = false;
  /** Every one-time Secret a Job read. */
  const seen: Values[] = [];

  cluster.answer = ({ method, path, query, body }) => {
    const refused = { status: 403, headers: {}, body: JSON.stringify({ message: "cut off" }) };
    if (cut) return refused;
    // Its Job is there already, and waits for it.
    if (method === "POST" && path.endsWith("/secrets") && body?.includes('"shop-passwords"')) {
      const made = JSON.parse(body) as { metadata: { ownerReferences: unknown }; data: Values };
      const job = cluster.get("batch/v1", "Job", "shop-passwords");
      expect(made.metadata.ownerReferences).toEqual([
        { apiVersion: "batch/v1", kind: "Job", name: "shop-passwords", uid: job?.metadata.uid },
      ]);
      const both = plain(made.data);
      seen.push(both);
      const side = (which: string): Values =>
        Object.fromEntries(
          Object.keys(before).map((key) => [key, both[`db.${which}_${key}`] ?? ""]),
        );
      const [from, to] = [side("FROM"), side("TO")];
      if (![from, to].some((one) => one.POSTGRES_PASSWORD === logins.POSTGRES_PASSWORD)) {
        throw new Error("the database takes neither password");
      }
      if (!jobFails) logins = to;
    }
    if (method === "POST" && path.endsWith("/jobs")) jobMade = true;
    const job = cluster.get("batch/v1", "Job", "shop-passwords");
    if (job && jobFails && method === "GET" && path.endsWith("/jobs/shop-passwords")) {
      const conditions = [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }];
      return { status: 200, headers: {}, body: JSON.stringify({ ...job, status: { conditions } }) };
    }
    if (jobMade && query?.dryRun === undefined && cutAt?.(method, path) === true) {
      cut = true;
      return refused;
    }
    return undefined;
  };

  return {
    ...project,
    before,
    seen,
    rotate: (options: { undo?: boolean; approveHash?: string } = {}) =>
      rotateKubernetesDatabases(deps, plan, ["db"], { services, ...options }),
    /** The error `run` must stop with, as the user reads it. */
    failure: async (run: () => Promise<unknown>) => {
      const error = await run().then(
        () => undefined,
        (cause: unknown) => cause as Error & { hint?: string },
      );
      if (error === undefined) throw new Error("expected it to stop");
      return `${error.message}\n${error.hint}`;
    },
    rollback: () =>
      rollback(deps, {
        to: TEST_K8S_IMAGE_PREV,
        services: {
          github: rollbackGitHub(project.github),
          sleep: async () => undefined,
          kubernetes: services.kubernetes,
        },
      }),
    logins: () => logins,
    approval: (answer: typeof onApproval) => {
      onApproval = answer;
    },
    failJob: (fails: boolean) => {
      jobFails = fails;
    },
    cutAt: (match: Match) => {
      jobMade = false;
      cutAt = match;
    },
    reconnect: () => {
      cut = false;
      cutAt = undefined;
    },
    /** That the app, the release, the namespace and this computer all have the database's logins. */
    expectOneSide: async (side: "old" | "new") => {
      for (const [name, value] of Object.entries(logins)) {
        if (side === "old") expect(value).toBe(before[name]);
        else expect(value).not.toBe(before[name]);
      }
      expect(secret(cluster, "shop-db-db")).toEqual(logins);
      expect(passwordIn(secret(cluster, "shop-env").DATABASE_URL)).toBe(logins[runtime]);
      const owner = passwordIn(secret(cluster, "shop-release-env").DATABASE_URL);
      expect(Object.values(logins)).toContain(owner);
      const kept = await readFile(generatedValuesFile(deps), "utf8");
      for (const value of Object.values(logins)) expect(kept).toContain(value);
      expect(cluster.get("v1", "Secret", "shop-passwords")).toBeUndefined();
      expect(cluster.get("batch/v1", "Job", "shop-passwords")).toBeUndefined();
      expect(await readPendingRotation(deps)).toBeUndefined();
    },
  };
}

const writes =
  (name: string): Match =>
  (method, path) =>
    method === "PATCH" && path.endsWith(`/${name}`);

/** Where a run can stop once the database may have the other passwords. */
const STOPS: [string, Match][] = [
  [
    "while the Job runs",
    (method, path) => method === "GET" && path.endsWith("/jobs/shop-passwords"),
  ],
  ["before the first Secret", writes("secrets/shop-db-db")],
  ["before the app's Secret", writes("secrets/shop-env")],
  ["before the release's Secret", writes("secrets/shop-release-env")],
  ["before the app's pods", writes("deployments/shop-web")],
];

describe("the approval of new passwords", () => {
  it("says of a database that its logins send the password unencrypted, and of no other", () => {
    const [database] = plan.services;
    if (database === undefined) throw new Error("The plan has no database.");
    const said = (services: PlanService[]) =>
      rotationSteps(plan, services, "new", "opscrew rotate").join("\n");
    const cache = { ...database, name: "cache", kind: "valkey" } as PlanService;
    expect(said([database, cache])).toContain("A login to cache sends the password as it is");
    expect(said([database])).not.toContain("sends the password");
  });
});

describe.skipIf(!findExecutable("git"))("rotating a database's password in the cluster", () => {
  let app: Awaited<ReturnType<typeof rotating>>;
  beforeEach(async () => {
    app = await rotating();
  }, 120_000);

  it("changes the database, then the Secrets, then the app's pods, in one approved plan", async () => {
    const { cluster, deps, handler, rotate } = app;
    const session = secret(cluster, "shop-env").SESSION_SECRET;
    const database = structuredClone(cluster.get("apps/v1", "StatefulSet", "shop-db-db"));
    const from = cluster.patchCalls.length;
    const result = await rotate();

    expect(result).toMatchObject({ applied: true });
    await app.expectOneSide("new");
    expect(secret(cluster, "shop-env").SESSION_SECRET).toBe(session);
    const written = cluster.patchCalls
      .slice(from)
      .filter(({ query }) => query?.dryRun === undefined)
      .map(({ body }) => body.metadata.name);
    expect(written).toEqual(["shop-db-db", "shop-env", "shop-release-env", "shop-web"]);
    expect(cluster.get("apps/v1", "StatefulSet", "shop-db-db")).toEqual(database);

    expect(handler.requests).toHaveLength(1);
    const [request] = handler.requests;
    expect(request?.planHash).toBe(result.planHash);
    expect(request?.title).toBe("Change the passwords of db in prod");
    expect(request?.details).toContain("The app's pods are replaced one after another");
    const shown = [
      request?.details,
      await readFile(k8sPlanFile(deps.paths, result.planHash ?? ""), "utf8"),
      JSON.stringify(deps.audit.entries),
    ].join("\n");
    for (const value of app.seen.flatMap((one) => Object.values(one))) {
      expect(shown).not.toContain(value);
      expect(shown).not.toContain(Buffer.from(value).toString("base64"));
    }
  });

  it("changes nothing when it isn't approved, and keeps the plan for its hash", async () => {
    const { cluster, rotate, failure, approval } = app;
    let hash = "";
    approval(({ planHash = "" }) => {
      hash = planHash;
      return false;
    });
    expect(await failure(rotate)).toContain("opscrew rotate db --approve");
    expect(app.logins()).toEqual(app.before);
    expect(secret(cluster, "shop-db-db")).toEqual(app.before);
    expect(cluster.get("v1", "Secret", "shop-passwords")).toBeUndefined();

    approval(() => true);
    expect(await failure(() => rotate({ approveHash: "b".repeat(64) }))).toContain(
      "does not match",
    );
    expect(await rotate({ approveHash: hash })).toMatchObject({ planHash: hash, applied: true });
    await app.expectOneSide("new");
  });

  it("forgets a rotation nobody approved with --undo", async () => {
    const { rotate, failure, approval } = app;
    approval(() => false);
    await failure(rotate);
    expect(await rotate({ undo: true })).toEqual({ applied: false, undone: true });
    await app.expectOneSide("old");
    expect(await failure(() => rotate({ undo: true }))).toContain("nothing to undo");
  });

  it("keeps the old passwords when the Job fails, and goes on or back from there", async () => {
    const { rotate, failure, failJob } = app;
    failJob(true);
    expect(await failure(rotate)).toContain("opscrew rotate db --undo");
    expect(app.logins()).toEqual(app.before);
    // Nowhere else in the cluster are both sets, and the next run replaces it.
    expect(app.cluster.get("v1", "Secret", "shop-passwords")).toBeDefined();
    failJob(false);
    await rotate({ undo: true });
    await app.expectOneSide("old");
    await rotate();
    await app.expectOneSide("new");
  });

  describe.each(STOPS)("stopped %s", (_when, where) => {
    beforeEach(async () => {
      app.cutAt(where);
      const text = await app.failure(app.rotate);
      expect(text).toContain("`opscrew rotate db` to go on");
      expect(text).toContain("`opscrew rotate db --undo` to put the old passwords back");
      app.reconnect();
      expect((await readPendingRotation(app.deps))?.step).toBe("started");
    });

    it("goes on with the same passwords", async () => {
      const made = app.logins();
      await app.rotate();
      expect(app.logins()).toEqual(made);
      await app.expectOneSide("new");
    });

    it("puts the old ones back, also when the undo itself is stopped there", async () => {
      app.cutAt(where);
      expect(await app.failure(() => app.rotate({ undo: true }))).toContain(
        "Then run `opscrew rotate db --undo` again",
      );
      app.reconnect();
      expect(await app.rotate({ undo: true })).toMatchObject({ applied: true, undone: true });
      await app.expectOneSide("old");
    });
  });

  it("stops every other change of the app's values while it is unfinished", async () => {
    const { cluster, deps, services, failure } = app;
    cluster.simulateCiImageDeploy("shop-web", "web", TEST_K8S_IMAGE);
    app.cutAt(writes("secrets/shop-env"));
    await failure(app.rotate);
    app.reconnect();
    const secrets = () =>
      structuredClone([...cluster.objects.values()].filter(({ kind }) => kind === "Secret"));
    const live = secrets();
    const provisioned = await failure(() => runProvision(deps, { publicImage: true, services }));
    expect(provisioned).toContain("The rotation of db in prod is unfinished, and provision would");
    expect(provisioned).toContain("`opscrew rotate db --undo`");
    const rolledBack = await failure(app.rollback);
    expect(rolledBack).toContain("The rotation of db in prod is unfinished, and the version's new");
    expect(await failure(() => rotateKubernetesSecrets(deps, plan, { services }))).toContain(
      "Finish it with `opscrew rotate db`",
    );
    expect(secrets()).toEqual(live);
  });

  it("isn't in the way of the app's own secrets while nobody approved it", async () => {
    const { cluster, deps, services, rotate, failure, approval } = app;
    approval(() => false);
    await failure(rotate);
    approval(() => true);
    const session = secret(cluster, "shop-env").SESSION_SECRET;
    expect(await rotateKubernetesSecrets(deps, plan, { services })).toMatchObject({
      applied: true,
    });
    expect(secret(cluster, "shop-env").SESSION_SECRET).not.toBe(session);
    expect(app.logins()).toEqual(app.before);
    await rotate();
    await app.expectOneSide("new");
  });

  it("stops every change of the app's values for the one another computer left", async () => {
    const { cluster, deps, services, failure, failJob } = app;
    cluster.simulateCiImageDeploy("shop-web", "web", TEST_K8S_IMAGE);
    failJob(true);
    await failure(app.rotate);
    // This computer doesn't know of it.
    const pending = pendingRotationFile(deps);
    const ours = await readFile(pending, "utf8");
    await rm(pending);
    app.handler.requests.length = 0;
    const requests = cluster.patchCalls.length;
    for (const run of [
      () => runProvision(deps, { publicImage: true, services }),
      () => rotateKubernetesSecrets(deps, plan, { services }),
      app.rollback,
      app.rotate,
    ]) {
      const text = await failure(run);
      expect(text).toContain("A rotation of db may be unfinished in namespace");
      expect(text).toMatch(/`opscrew rotate db( --env prod)?` on the computer that began it/);
      expect(text).toContain('keep the Secret "shop-passwords"');
    }
    const client = cluster.createClient(deps.redactor);
    expect(await rotationLines(deps, plan, client, "")).toEqual([
      expect.stringContaining("this computer didn't begin it. Run `opscrew rotate db`"),
    ]);
    expect(app.handler.requests).toEqual([]);
    expect(
      cluster.patchCalls.slice(requests).filter(({ query }) => query?.dryRun === undefined),
    ).toEqual([]);

    // Nor does this computer's own replace it: one of the two left the database its passwords.
    await writeFile(pending, ours);
    const left = cluster.get("v1", "Secret", "shop-passwords");
    if (left === undefined) throw new Error("no Secret");
    const theirs = { ...(left.data as Values), "db.TO_POSTGRES_PASSWORD": "dGhlaXJz" };
    cluster.put({ ...left, data: theirs });
    expect(await failure(app.rotate)).toContain("this computer didn't begin it");
    expect(cluster.get("v1", "Secret", "shop-passwords")?.data).toEqual(theirs);
  });

  it("writes nothing when a Secret changed while the approval was open", async () => {
    const { cluster, rotate, failure, approval } = app;
    approval(() => {
      const live = cluster.get("v1", "Secret", "shop-db-db");
      if (live !== undefined) live.metadata.resourceVersion = "another";
      return true;
    });
    const text = await failure(rotate);
    expect(text).toContain('Secret "shop-db-db" in namespace "shop-prod" changed');
    expect(text).toContain("Nothing was changed.");
    expect(app.logins()).toEqual(app.before);
    expect(app.seen).toEqual([]);
  });

  it("changes nothing when another computer made the Job in the same moment", async () => {
    const { cluster, rotate, failure } = app;
    const answer = cluster.answer;
    const theirs = { data: { "db.TO_POSTGRES_PASSWORD": "dGhlaXJz" } };
    cluster.answer = (request) => {
      if (request.method === "POST" && request.path.endsWith("/jobs")) {
        cluster.answer = answer;
        const { metadata } = JSON.parse(request.body ?? "{}");
        cluster.put({ apiVersion: "batch/v1", kind: "Job", metadata, status: { active: 1 } });
        cluster.put({
          ...theirs,
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: "shop-passwords", namespace: "shop-prod", labels: metadata.labels },
        });
        return { status: 409, headers: {}, body: JSON.stringify({ reason: "AlreadyExists" }) };
      }
      return answer?.(request);
    };
    expect(await failure(rotate)).toContain('Password Job "shop-passwords"');
    expect(app.logins()).toEqual(app.before);
    expect(app.seen).toEqual([]);
    expect(cluster.get("v1", "Secret", "shop-passwords")).toMatchObject(theirs);
    // Nothing of it began, so it can be forgotten or asked for again.
    expect((await readPendingRotation(app.deps))?.step).toBe("planned");
  });

  it("leaves another computer's newer passwords alone, and its undo only forgets its own", async () => {
    const { cluster, rotate, failure } = app;
    app.cutAt(writes("secrets/shop-db-db"));
    await failure(rotate);
    app.reconnect();
    const theirs = Object.fromEntries(
      Object.keys(app.before).map((name) => [
        name,
        Buffer.from(`their ${name}`).toString("base64"),
      ]),
    );
    const live = cluster.get("v1", "Secret", "shop-db-db");
    if (live === undefined) throw new Error("no Secret");
    live.data = theirs;
    const jobs = app.seen.length;
    const text = await failure(rotate);
    expect(text).toContain("another computer changed them since");
    expect(text).toContain("`opscrew rotate db --undo`");
    expect(await rotate({ undo: true })).toEqual({ applied: false, undone: true });
    expect(cluster.get("v1", "Secret", "shop-db-db")?.data).toEqual(theirs);
    expect(app.seen).toHaveLength(jobs);
    expect(await readPendingRotation(app.deps)).toBeUndefined();
  });

  it("asks nothing while the database doesn't run", async () => {
    const { cluster, handler, rotate, failure } = app;
    const set = cluster.get("apps/v1", "StatefulSet", "shop-db-db");
    if (set !== undefined) set.status = { observedGeneration: 1, readyReplicas: 0 };
    const text = await failure(rotate);
    expect(text).toContain("The database db doesn't take logins now");
    expect(text).toContain("Then run `opscrew rotate db`");
    expect(handler.requests).toEqual([]);
  });

  it.each([
    ["Job", "snapshot", 'The Job "shop-other" of the app works'],
    ["ConfigMap", "hold", "A restore holds shop (prod)"],
  ])("doesn't change them beside a %s of a %s", async (kind, component, says) => {
    const { cluster, rotate, failure } = app;
    const labels = cluster.get("apps/v1", "StatefulSet", "shop-db-db")?.metadata.labels;
    cluster.put({
      apiVersion: kind === "Job" ? "batch/v1" : "v1",
      kind,
      metadata: { name: "shop-other", labels: { ...labels, "opscrew.dev/component": component } },
      ...(kind === "Job" ? { status: { active: 1 } } : { data: { held: "restore" } }),
    });
    expect(await failure(rotate)).toContain(says);
    expect(app.logins()).toEqual(app.before);
    expect(app.seen).toEqual([]);
  });
});
