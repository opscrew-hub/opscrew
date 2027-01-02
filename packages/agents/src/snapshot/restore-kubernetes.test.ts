/*
 * `opscrew restore` on an app whose database runs in the user's cluster (feature 125, T12504): the key
 * that stays here, and how a restore ends however it is cut. What its Jobs do to a database in a real
 * cluster is `restore-kubernetes.docker.test.ts`.
 */

import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import {
  createK8sClient,
  type K8sResource,
  type K8sTransport,
} from "@opscrew/connector-kubernetes";
import { ageDecryptStream, generateAgeIdentity } from "@opscrew/core";
import { commonLabels } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { TEST_K8S_IMAGE, TEST_K8S_IMAGE_PREV } from "../testing";
import { about, failure, ID, logOf, said, shown, world } from "./__fixtures__/cluster";
import { restoreSnapshot, undoRestore } from "./restore";
import { takeSnapshot } from "./take";

const DUMP = "the rows of db ".repeat(20);
const MUTATES = ["POST", "PATCH", "DELETE"];

/** A running app with a copy in the bucket. Its cluster dies at the write `dies`, when given. */
async function running(
  o: {
    dies?: number;
    fails?: (job: string) => boolean;
    version?: string;
    approve?: boolean;
    /** What an earlier restore left in the database. */
    left?: string;
  } = {},
) {
  const made = await world({
    approve: o.approve !== false,
    ...(o.left === undefined
      ? {}
      : { cluster: { releaseJobLogs: `opscrew-set-aside ${o.left}\n${logOf(about())}` } }),
  });
  const { plan, cluster, bucket, deps } = made;
  const key = generateAgeIdentity();
  const record = {
    ...about(),
    version: o.version ?? TEST_K8S_IMAGE.split("@")[1],
    services: [{ ...about().services[0], size: DUMP.length }],
  };
  bucket.put(`${ID}/db.dump.age`, DUMP, key.recipient);
  bucket.put(`${ID}/about.json.age`, JSON.stringify(record), key.recipient);
  const put = (object: object) => cluster.put(object as K8sResource);
  put({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: "shop-web",
      namespace: "shop-prod",
      labels: commonLabels(plan, "web"),
      managedFields: [
        {
          manager: "opscrew",
          operation: "Apply",
          fieldsV1: { "f:spec": { "f:replicas": {}, "f:template": {} } },
        },
      ],
    },
    spec: {
      replicas: 2,
      template: { spec: { containers: [{ name: "web", image: TEST_K8S_IMAGE }] } },
    },
  });
  put({
    apiVersion: "batch/v1",
    kind: "CronJob",
    metadata: { name: "shop-nightly", namespace: "shop-prod", labels: commonLabels(plan, "cron") },
    spec: { schedule: "0 0 * * *" },
  });
  put({
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: "shop-db-db-0",
      namespace: "shop-prod",
      labels: { ...commonLabels(plan, "database"), "opscrew.dev/database": "db" },
    },
    status: { phase: "Running", podIP: "10.42.0.9" },
  });

  /** What the restore did, in its order. */
  const steps: string[] = [];
  const secrets: K8sResource[] = [];
  const transport = cluster.createTransport();
  let writes = 0;
  const watched: K8sTransport = {
    ...transport,
    async request(req) {
      if (MUTATES.includes(req.method)) {
        writes += 1;
        if (o.dies !== undefined && writes >= o.dies) throw new Error("the computer is gone");
        const body = JSON.parse(req.body ?? "{}") as K8sResource;
        const name = req.path.split("/").at(-1);
        if (body.kind === "Secret" && req.method === "POST") secrets.push(body);
        if (req.method === "POST") steps.push(`create ${body.kind} ${body.metadata.name}`);
        if (body.kind === "ConfigMap" && body.data !== undefined) {
          const { phase } = body.data as { phase?: string };
          if (phase !== undefined) steps.push(`phase ${phase}`);
        }
        const replicas = (body.spec as { replicas?: number } | undefined)?.replicas;
        if (replicas !== undefined) steps.push(`replicas ${replicas}`);
        if (req.method === "DELETE") steps.push(`delete ${name}`);
        const answer = await transport.request(req);
        if (body.kind === "Job" && o.fails?.(body.metadata.name) === true) {
          const job = JSON.parse(answer.body) as K8sResource;
          job.status = { conditions: [{ type: "Failed", status: "True", reason: "Error" }] };
          cluster.put(job);
          return { ...answer, body: JSON.stringify(job) };
        }
        return answer;
      }
      if (o.dies !== undefined && writes >= o.dies) throw new Error("the computer is gone");
      return transport.request(req);
    },
  };
  const services = {
    ...made.services,
    kubernetes: { ...made.services.kubernetes, client: createK8sClient(watched) },
  };
  const restore = (more: object = {}) =>
    restoreSnapshot(deps, ID, { from: "offsite", identity: key.identity, services, ...more });
  /** How the app and the namespace are. */
  const now = () => {
    const of = (kind: string) => [...cluster.objects.values()].filter((each) => each.kind === kind);
    const web = of("Deployment")[0];
    const { replicas } = (web?.spec ?? {}) as { replicas?: number };
    const { suspend } = (of("CronJob")[0]?.spec ?? {}) as { suspend?: boolean | null };
    return {
      replicas,
      nightly: suspend !== true,
      holds: of("ConfigMap").length,
      keys: of("Secret").filter(({ metadata }) => metadata.name.includes("restore")).length,
      managers: (web?.metadata.managedFields ?? []).map(({ manager }) => manager),
    };
  };
  return { ...made, key, services, restore, steps, secrets, now };
}

/** An app as it was before the restore. */
const AS_BEFORE = {
  replicas: 2,
  nightly: true,
  holds: 0,
  keys: 0,
  managers: ["opscrew"],
};
const jobs = (steps: readonly string[]) =>
  steps
    .filter((step) => step.startsWith("create Job"))
    .map((step) => /shop-(look|snapshot|restore|back|done)-/.exec(step)?.[1]);

describe("opscrew restore in a cluster", () => {
  it("holds and stops the app, takes a snapshot, loads the copy, and starts the app again", async () => {
    const { restore, steps, now, deps, approvals } = await running();
    const restored = await restore();
    expect(restored).toMatchObject({ id: ID, services: [{ name: "db" }] });
    expect(jobs(steps)).toEqual(["look", "snapshot", "restore", "done"]);
    const at = (step: string) => steps.findIndex((each) => each.includes(step));
    const order = [
      "Job shop-look-db",
      "ConfigMap",
      "replicas 0",
      "Job shop-snapshot",
      "Job shop-restore",
      "phase loaded",
    ];
    expect(order.map(at)).toEqual([...order.map(at)].sort((a, b) => a - b));
    expect(at("replicas 2")).toBeGreaterThan(at("phase loaded"));
    expect(at("Job shop-done")).toBeGreaterThan(at("replicas 2"));
    expect(now()).toEqual(AS_BEFORE);

    const [request] = approvals.requests;
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    expect(request?.details).toContain("everything written to db since");
    expect(request?.details).toContain("the app is down");
    expect(request?.details).toContain("which never leaves it");
    expect(shown(deps)).toContain("The data from before is the snapshot");
  });

  it("gives the cluster a key for this file alone, and the user's nowhere", async () => {
    const { restore, secrets, key, bucket, cluster, deps } = await running();
    await restore();
    expect(secrets).toHaveLength(1);
    const values = Object.fromEntries(
      Object.entries(secrets[0]?.data as Record<string, string>).map(([name, value]) => [
        name,
        Buffer.from(value, "base64"),
      ]),
    );
    expect(Object.keys(values).sort()).toEqual(["db.header", "identity"]);
    // It goes with its Job, whatever happens to this computer.
    expect(secrets[0]?.metadata.ownerReferences).toEqual([
      expect.objectContaining({ kind: "Job", uid: expect.stringMatching(/^made-/) }),
    ]);
    const script = JSON.stringify([...cluster.objects.values()]);
    const sealed = bucket.objects.get(`${ID}/db.dump.age`) as Buffer;
    const once = values.identity?.toString() ?? "";
    const opens = (bytes: Buffer) =>
      buffer(Readable.from([bytes]).pipe(ageDecryptStream(once))).then(String);
    // The new header takes the place of the old one, whose end is the line with its MAC.
    const text = sealed.toString("latin1");
    const replaces = text.indexOf("\n", text.indexOf("\n--- ") + 1) + 1;
    const header = values["db.header"] as Buffer;
    expect(await opens(Buffer.concat([header, sealed.subarray(replaces)]))).toBe(DUMP);
    await expect(opens(sealed)).rejects.toThrow();
    for (const said of [script, shown(deps), header.toString(), once]) {
      expect(said).not.toContain(key.identity);
    }
    expect(shown(deps)).not.toContain(once.trim());
  });

  it.each([
    ["the snapshot before it", "shop-snapshot-", ["look", "snapshot", "back"]],
    ["the load", "shop-restore-", ["look", "snapshot", "restore", "back"]],
  ])("puts the app back on its data when %s fails", async (_what, name, ran) => {
    const { restore, steps, now } = await running({ fails: (job) => job.startsWith(name) });
    const error = await failure(restore());
    expect(error.message).toContain("The app runs again on the data it had before the restore.");
    expect(jobs(steps)).toEqual(ran);
    expect(now()).toEqual(AS_BEFORE);
  });

  it("says how to go on when it can't put the app back", async () => {
    const broken = await running({ fails: (job) => /^shop-(restore|back)-/.test(job) });
    const error = await failure(broken.restore());
    expect(said(error)).toContain("could not put the app back as it was");
    expect(said(error)).toContain("opscrew restore --undo");
    // A database on a full volume needs room before it can start again.
    expect(said(error)).toContain("kubectl patch pvc shop-db-db -n shop-prod");
    expect(broken.now()).toMatchObject({ replicas: 0, holds: 1, keys: 0 });
  });

  it("stops when the user stops it, and puts the app back", async () => {
    const { restore, steps, now } = await running();
    const stopped = new AbortController();
    stopped.abort();
    const error = await failure(
      restore({ stop: () => ({ signal: stopped.signal, release: () => undefined }) }),
    );
    expect(error.message).toContain("You stopped the restore.");
    expect(jobs(steps)).not.toContain("restore");
    expect(now()).toEqual(AS_BEFORE);
  });

  it("can be ended by --undo wherever the computer went away, on whole data", async () => {
    const whole = await running();
    await whole.restore();
    const writes = whole.steps.length;
    const outcomes = new Set<string>();
    for (let dies = 2; ; dies++) {
      const cut = await running({ dies });
      const ended = await cut.restore().then(
        () => true,
        () => false,
      );
      if (ended) break;
      const held = cut.now().holds === 1;
      const loaded = cut.steps.includes("phase loaded");
      // Nothing may delete the data from before while the snapshot's isn't whole.
      if (!loaded) expect(jobs(cut.steps)).not.toContain("done");
      const undone = await undoRestore(cut.deps, {
        services: {
          ...cut.services,
          kubernetes: {
            ...cut.services.kubernetes,
            client: cut.cluster.createClient(cut.deps.redactor),
          },
        },
      });
      expect(undone, `write ${dies}`).toBe(held ? "undone" : "nothing");
      expect(cut.now(), `write ${dies}`).toEqual(AS_BEFORE);
      if (held) outcomes.add(loaded ? "snapshot" : "before");
    }
    expect(writes).toBeGreaterThan(8);
    expect([...outcomes].sort()).toEqual(["before", "snapshot"]);
  });

  it("leaves the app alone while an earlier restore's data is still there, and says how to go on", async () => {
    const name = "opscrew_before_20270101t000000z";
    const { restore, steps, now } = await running({ left: name });
    const text = said(await failure(restore()));
    expect(text).toContain(name);
    const exec = "kubectl exec -n shop-prod shop-db-db-0 -c database --";
    expect(text).toContain(`${exec} pg_dump -U app -Fc ${name} > ${name}.dump`);
    expect(text).toContain(`${exec} dropdb -U app ${name}`);
    expect(text).toContain(`opscrew restore ${ID} --from offsite`);
    expect(jobs(steps)).toEqual(["look"]);
    expect(steps.some((step) => step.startsWith("replicas"))).toBe(false);
    expect(now()).toEqual(AS_BEFORE);
  });

  it("refuses before it changes anything", async () => {
    const other = await running({ version: TEST_K8S_IMAGE_PREV.split("@")[1] ?? "" });
    const wrongVersion = await failure(other.restore());
    expect(said(wrongVersion)).toContain("first, then this restore again");
    expect(other.steps).toEqual([]);

    const { restore, steps, deps, services } = await running({ approve: false });
    expect(said(await failure(restoreSnapshot(deps, ID, { services })))).toContain(
      `opscrew restore ${ID} --from offsite --key-file <path>`,
    );
    const another = generateAgeIdentity().identity;
    expect((await failure(restore({ identity: another }))).code).toBe("SECRETS_KEY_REJECTED");
    expect((await failure(restore())).code).toBe("APPROVAL_REFUSED");
    expect(await undoRestore(deps, { services })).toBe("nothing");
    expect(steps).toEqual([]);
  });

  it("holds off another restore and a snapshot while it hasn't ended", async () => {
    const cut = await running({ fails: (job) => /^shop-(restore|back)-/.test(job) });
    await failure(cut.restore());
    expect(said(await failure(cut.restore()))).toContain(`hasn't ended (of the snapshot ${ID})`);
    expect(said(await failure(takeSnapshot(cut.deps, { services: cut.services })))).toContain(
      "A restore holds shop (prod)",
    );
  });
});
