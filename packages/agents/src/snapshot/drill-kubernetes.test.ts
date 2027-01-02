/*
 * `opscrew restore --drill` on an app whose database runs in the user's cluster (feature 125, T12505):
 * its order, its ends, and that nothing stays behind. What its pods do in a real cluster is
 * `drill-kubernetes.docker.test.ts`.
 */
import {
  createK8sClient,
  type K8sResource,
  type K8sTransport,
  OPSCREW_COMPONENT_LABEL,
} from "@opscrew/connector-kubernetes";
import { generateAgeIdentity } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { about, failure, ID, said, shown, world } from "./__fixtures__/cluster";
import { drillSnapshot } from "./drill";

const DUMP = "the rows of db ".repeat(20);
const LOADED = "opscrew-drill loaded 12 42";

/** How a Job of the drill ends: its log, and whether it failed. */
interface End {
  log?: string;
  fails?: string;
}

/** An app with a snapshot in the bucket. `ends` says how the fetch and the check end. */
async function running(
  ends: { fetch?: End; check?: End; refusesDelete?: string; approve?: boolean } = {},
) {
  const made = await world({ approve: ends.approve !== false });
  const { cluster, bucket, deps, plan } = made;
  const key = generateAgeIdentity();
  bucket.put(`${ID}/db.dump.age`, DUMP, key.recipient);
  const record = { ...about(), services: [{ ...about().services[0], size: DUMP.length }] };
  bucket.put(`${ID}/about.json.age`, JSON.stringify(record), key.recipient);

  const steps: string[] = [];
  const transport = cluster.createTransport();
  const endOf = (name: string): End =>
    name.includes("-fetch-") ? (ends.fetch ?? {}) : (ends.check ?? { log: LOADED });
  const watched: K8sTransport = {
    ...transport,
    async request(req) {
      const name = decodeURIComponent(req.path.split("/").at(-1) ?? "");
      if (name === "log" && req.path.includes("-drill-")) {
        return { status: 200, headers: {}, body: endOf(req.path).log ?? "" };
      }
      if (req.method === "DELETE") {
        if (ends.refusesDelete !== undefined && name.includes(ends.refusesDelete)) {
          return { status: 403, headers: {}, body: JSON.stringify({ reason: "Forbidden" }) };
        }
        steps.push(`delete ${name}`);
      }
      const answer = await transport.request(req);
      if (req.method !== "POST") return answer;
      const body = JSON.parse(req.body ?? "{}") as K8sResource;
      // What asks for a right is no change.
      if (body.metadata?.name === undefined) return answer;
      steps.push(`create ${body.kind} ${body.metadata.name}`);
      const { fails } = endOf(body.metadata.name);
      if (body.kind !== "Job" || fails === undefined) return answer;
      const job = JSON.parse(answer.body) as K8sResource;
      job.status = { conditions: [{ type: "Failed", status: "True", reason: fails }] };
      cluster.put(job);
      return { ...answer, body: JSON.stringify(job) };
    },
  };
  const services = {
    ...made.services,
    kubernetes: { ...made.services.kubernetes, client: createK8sClient(watched) },
  };
  const drill = (more: object = {}, id?: string) =>
    drillSnapshot(deps, id, { identity: key.identity, services, ...more });
  /** What of a drill is in the namespace. */
  const left = () =>
    [...cluster.objects.values()]
      .filter(({ metadata }) => metadata.labels?.[OPSCREW_COMPONENT_LABEL]?.startsWith("drill"))
      .map(({ kind }) => kind);
  /** The cluster without `refusesDelete`. */
  const healed = () => ({
    ...made.services,
    kubernetes: { ...made.services.kubernetes, client: cluster.createClient(deps.redactor) },
  });
  const audit = () => deps.audit.entries.filter(({ action }) => action === "run a restore drill");
  return { ...made, plan, key, services, drill, steps, left, healed, audit };
}

describe("opscrew restore --drill in a cluster", () => {
  it("fetches, cuts off, restores and checks the latest snapshot, then removes all of it", async () => {
    const { drill, steps, left, audit, approvals, deps, key } = await running();
    const report = await drill();
    expect(report).toMatchObject({
      id: ID,
      where: "in your cluster",
      outcome: "healthy",
      parts: [{ name: "db", size: DUMP.length, seconds: 12 }],
      tables: [{ service: "db", count: 42 }],
      removal: "removed",
    });
    expect(report.proves).toContain("the app itself wasn't started");

    const at = (step: string) => steps.findIndex((each) => each.startsWith(step));
    const order = [
      "create Job shop-drill-fetch-",
      "create NetworkPolicy shop-drill-",
      "create PersistentVolumeClaim shop-drill-",
      "create Secret shop-drill-fetch-",
      // The key goes before the data is opened, and the policy only when no pod holds it any more.
      "delete shop-drill-fetch-",
      "create Job shop-drill-control-db-",
      "create Job shop-drill-check-db-",
      "delete shop-drill-check-db-",
    ].map(at);
    expect(order.every((place) => place >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(left()).toEqual([]);

    const [request, ...more] = approvals.requests;
    expect(more).toEqual([]);
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-drill" });
    expect(request?.details).toContain("The app, its databases and its passwords are not touched");
    expect(request?.details).toContain("Each first proves that");
    expect(audit()).toEqual([
      expect.objectContaining({ decision: "approved", detail: `${ID}: db: healthy` }),
    ]);
    expect(`${shown(deps)}${request?.details}`).not.toContain(key.identity.trim());
  });

  it("binds what it makes to its first Job, which the cluster deletes by itself", async () => {
    const made: K8sResource[] = [];
    const { drill, cluster } = await running();
    const put = cluster.put.bind(cluster);
    cluster.put = (object) => {
      made.push(structuredClone(object));
      put(object);
    };
    await drill();
    const owners = (kind: string) =>
      made.filter((each) => each.kind === kind).map((each) => each.metadata.ownerReferences);
    for (const kind of ["NetworkPolicy", "PersistentVolumeClaim", "Secret"]) {
      expect(owners(kind), kind).toEqual([
        [expect.objectContaining({ kind: "Job", name: expect.stringContaining("-fetch-") })],
      ]);
    }
  });

  it("asks for the same hash each time", async () => {
    const { drill, approvals } = await running();
    await drill();
    await drill({}, ID);
    const [first, second] = approvals.requests;
    expect(first?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.planHash).toBe(first?.planHash);
  });

  it.each([
    ["the snapshot doesn't load", { log: "opscrew-drill broken 7" }, "not-restored", "db"],
    ["it has no tables", { log: "opscrew-drill loaded 7 0" }, "not-restored", "db"],
    [
      "the pod isn't cut off",
      { log: "opscrew-cut-off api dns", fails: "BackoffLimitExceeded" },
      "failed",
      "Your cluster doesn't enforce network policies",
    ],
    [
      "nothing proves that the pod is cut off",
      { log: "opscrew-cut-off", fails: "BackoffLimitExceeded" },
      "failed",
      "nothing could prove",
    ],
    ["the time is up", { fails: "DeadlineExceeded" }, "failed", "30-minute limit"],
  ])("reports it and leaves nothing when %s", async (_what, check, outcome, words) => {
    const { drill, left, audit } = await running({ check });
    const report = await drill();
    expect(report.outcome).toBe(outcome);
    expect(report.summary).toContain(words);
    expect(left()).toEqual([]);
    expect(audit()).toHaveLength(1);
  });

  it.each([
    ["the fetch fails", { fetch: { fails: "Error", log: "no such object" } }, "no such object"],
    [
      "the volume is full",
      { check: { fails: "Error", log: "opscrew-drill disk" } },
      "target.databaseVolumes.db.sizeGb",
    ],
  ])("says why and leaves nothing when %s", async (_what, ends, words) => {
    const { drill, left } = await running(ends);
    const error = await failure(drill());
    expect(said(error) + String((error as { redactedLogs?: string }).redactedLogs)).toContain(
      words,
    );
    expect(error.message).toContain("OpsCrew removed its copy.");
    expect(left()).toEqual([]);
  });

  it("stops when the user stops it, and leaves nothing", async () => {
    const { drill, left, steps } = await running();
    const stopped = new AbortController();
    let released = false;
    const report = await drill({
      stop: () => {
        stopped.abort();
        return { signal: stopped.signal, release: () => (released = true) };
      },
    });
    expect(report.outcome).toBe("failed");
    expect(report.summary).toMatch(/stopped/i);
    expect(released).toBe(true);
    expect(steps.filter((step) => step.startsWith("create Job"))).toEqual([]);
    expect(left()).toEqual([]);
  });

  it("removes what a cut drill left, by --remove or before the next one", async () => {
    const cut = await running({ refusesDelete: "shop-drill-2" });
    const report = await cut.drill();
    expect(report).toMatchObject({ outcome: "healthy", removal: "failed" });
    expect(shown(cut.deps)).toContain("`opscrew restore --drill --remove` removes it");
    expect(cut.left().length).toBeGreaterThan(0);

    const services = cut.healed();
    const remove = () =>
      drillSnapshot(cut.deps, undefined, { remove: true, services }).then(({ outcome }) => outcome);
    expect(await remove()).toBe("removed");
    expect(cut.left()).toEqual([]);
    expect(await remove()).toBe("none");
  });

  it("refuses before it makes anything", async () => {
    const { drill, steps, cluster, plan } = await running();
    const noKey = await failure(drill({ identity: undefined }));
    expect(said(noKey)).toContain("opscrew restore --drill --key-file <path>");
    const another = generateAgeIdentity().identity;
    expect((await failure(drill({ identity: another }))).code).toBe("SECRETS_KEY_REJECTED");
    expect(said(await failure(drill({ keep: true })))).toContain("always removes its copy");
    expect(said(await failure(drill({ allowOtherVersion: true })))).toContain("starts no app");
    const refused = await running({ approve: false });
    expect((await failure(refused.drill())).code).toBe("APPROVAL_REFUSED");
    expect([...steps, ...refused.steps]).toEqual([]);

    // Another drill still runs.
    cluster.put({
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: {
        name: "shop-drill-fetch-other",
        namespace: "shop-prod",
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": plan.app.name,
          "opscrew.dev/env": "prod",
          [OPSCREW_COMPONENT_LABEL]: "drill",
        },
      },
      status: {},
    } as K8sResource);
    const error = await failure(drill());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(said(error)).toContain("shop-drill-fetch-other");
    expect(said(error)).toContain("--drill --remove");
    expect(steps).toEqual([]);
  });

  it("doesn't start where a policy of the user's would let its pods out", async () => {
    const { drill, steps, cluster } = await running();
    cluster.put({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "allow-all", namespace: "shop-prod" },
      spec: { podSelector: {}, egress: [{}] },
    } as K8sResource);
    const error = await failure(drill());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(said(error)).toContain("The network policy allow-all");
    expect(said(error)).toContain("app.kubernetes.io/component=drill-check");
    expect(steps).toEqual([]);
  });

  it("says that there is nothing to drill yet", async () => {
    const { drill, bucket, steps } = await running();
    bucket.objects.clear();
    expect(said(await failure(drill()))).toContain("There is no snapshot");
    expect(steps).toEqual([]);
  });
});
