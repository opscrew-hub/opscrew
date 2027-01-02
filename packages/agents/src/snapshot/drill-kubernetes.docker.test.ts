/**
 * `opscrew restore --drill` in a real k3s (feature 125, T12505), in a namespace that enforces the
 * restricted Pod Security profile: once in a cluster that enforces network policies, and once in one that
 * takes them and does nothing with them.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import type { K8sClient } from "@opscrew/connector-kubernetes";
import { ageEncrypt } from "@opscrew/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINUTES, until } from "../provision/__fixtures__/k3s";
import { resolveK8sClient } from "../provision/kubernetes";
import { AGE, AppInK3s, KEY, NAMESPACE, refusal } from "./__fixtures__/k3s-app";
import { fakeRuns } from "./__fixtures__/world";
import { drillSnapshot } from "./drill";
import { takeSnapshot } from "./take";
import type { DrillSnapshotOptions } from "./types";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the drills in a Kubernetes cluster: ${SKIP}.`);

const DRILL = ["drill", "drill-check"];
const github = fakeRuns();

const drillIn = (app: AppInK3s, o: DrillSnapshotOptions & { client?: K8sClient } = {}) => {
  const { client, ...options } = o;
  app.lookInBucket();
  return drillSnapshot(app.deps, undefined, {
    identity: AGE.identity,
    services: { github, ...(client === undefined ? {} : { kubernetes: { client } }) },
    ...options,
  });
};
const leftIn = (app: AppInK3s) => app.owned("job,pod,secret,networkpolicy,pvc", DRILL);
/** The app's pods with how often each of their containers restarted, and its rows. */
const appIn = (app: AppInK3s) => [
  app.cluster.kubectl([
    ...["get", "pods", "-n", NAMESPACE, "-l", "app.kubernetes.io/component in (web,database)"],
    "-o",
    "jsonpath={range .items[*]}{.metadata.name} {.status.containerStatuses[*].restartCount}{end}",
  ]),
  app.asApp("select count(*) from orders"),
];

describe.skipIf(SKIP !== undefined)("a drill in a cluster that enforces network policies", () => {
  let app: AppInK3s;
  let id = "";
  beforeAll(async () => {
    app = await AppInK3s.start();
    ({ id } = await takeSnapshot(app.deps, { services: { github } }));
  }, 15 * MINUTES);
  afterAll(() => app?.cluster.remove());

  it(
    "restores the snapshot into a server that reaches nothing, and leaves nothing behind",
    async () => {
      const before = appIn(app);
      const report = await drillIn(app);
      expect(report, app.deps.reporter.text()).toMatchObject({
        id,
        outcome: "healthy",
        parts: [{ name: "db" }],
        tables: [{ service: "db", count: 1 }],
        removal: "removed",
      });
      expect(leftIn(app)).toEqual([]);
      expect(appIn(app)).toEqual(before);
      const text = app.deps.reporter.text();
      for (const secret of [AGE.identity, KEY.id, KEY.secret]) expect(text).not.toContain(secret);
    },
    15 * MINUTES,
  );

  it(
    "leaves nothing when it is stopped while the data is open",
    async () => {
      const stopped = new AbortController();
      const running = until("the check's pod", () =>
        app.owned("pod", ["drill-check"]).some((pod) => pod.includes("-check-")),
      ).then(() => stopped.abort());
      const report = await drillIn(app, {
        stop: () => ({ signal: stopped.signal, release: () => undefined }),
      });
      await running;
      expect(report).toMatchObject({ outcome: "failed", removal: "removed" });
      expect(report.summary).toContain("stopped");
      expect(leftIn(app)).toEqual([]);
    },
    15 * MINUTES,
  );

  it(
    "is removed by --remove when this computer went away",
    async () => {
      // Its last call is the one for the check's Job, with the volume and the policy there.
      const client = await app.cutAt(/"name":"shop-drill-check-/);
      expect(await refusal(drillIn(app, { client }))).toContain("this computer is gone");
      const kinds = leftIn(app).map((name) => name.split(" ")[0]);
      expect(kinds).toContain("PersistentVolumeClaim");
      expect(kinds).toContain("NetworkPolicy");
      // The one-time key went with the fetch.
      expect(kinds).not.toContain("Secret");
      expect(await drillIn(app, { remove: true })).toMatchObject({ outcome: "removed" });
      expect(leftIn(app)).toEqual([]);
    },
    15 * MINUTES,
  );

  it(
    "goes with its first Job when nobody removes it",
    async () => {
      await refusal(drillIn(app, { client: await app.cutAt(/"name":"shop-drill-check-/) }));
      // What the cluster does by itself once the Job's time to live is over.
      app.cluster.kubectl([
        ...["delete", "job", "-n", NAMESPACE, "--cascade=background"],
        ...["-l", "app.kubernetes.io/component=drill"],
      ]);
      await until("the drill to go", () => leftIn(app).length === 0);
    },
    15 * MINUTES,
  );

  it(
    "says that a copy doesn't restore",
    async () => {
      const whole = await app.opened(`${id}/db.dump.age`);
      const half = whole.subarray(0, Math.floor(whole.length / 2));
      const about = JSON.parse((await app.opened(`${id}/about.json.age`)).toString()) as {
        services: object[];
      };
      const broken = "29990101T000000Z";
      app.putObject(`${broken}/db.dump.age`, ageEncrypt(half, [AGE.recipient]));
      app.putObject(
        `${broken}/about.json.age`,
        ageEncrypt(
          Buffer.from(
            JSON.stringify({
              ...about,
              id: broken,
              services: about.services.map((service) => ({ ...service, size: half.length })),
            }),
          ),
          [AGE.recipient],
        ),
      );
      const report = await drillIn(app);
      expect(report).toMatchObject({ id: broken, outcome: "not-restored", removal: "removed" });
      expect(leftIn(app)).toEqual([]);
    },
    15 * MINUTES,
  );
});

describe.skipIf(SKIP !== undefined)("a drill in a cluster that enforces no network policy", () => {
  let app: AppInK3s;
  beforeAll(async () => {
    app = await AppInK3s.start({ enforcesPolicies: false });
    await takeSnapshot(app.deps, { services: { github } });
  }, 15 * MINUTES);
  afterAll(() => app?.cluster.remove());

  it(
    "ends before it opens the data, says why, and leaves nothing behind",
    async () => {
      /** How the container that opens the data was, when the drill began to clean up. */
      const opened: string[] = [];
      const { client } = await resolveK8sClient(app.deps, app.plan);
      const watched = new Proxy(client, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key);
          if (key !== "deleteResource" || typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (/"name":"shop-drill-check-/.test(JSON.stringify(args))) {
              opened.push(
                app.cluster.kubectl([
                  ...[
                    "get",
                    "pods",
                    "-n",
                    NAMESPACE,
                    "-l",
                    "app.kubernetes.io/component=drill-check",
                  ],
                  ...["-o", "jsonpath={.items[*].status.containerStatuses[*].state}"],
                ]),
              );
            }
            return Reflect.apply(value, target, args) as unknown;
          };
        },
      });
      const report = await drillIn(app, { client: watched });
      expect(report).toMatchObject({ outcome: "failed", tables: [], removal: "removed" });
      expect(report.summary).toContain("Your cluster doesn't enforce network policies");
      expect(app.deps.reporter.text()).toContain(
        "could still reach the cluster's API server, the place of the copies",
      );
      expect(opened).toEqual([expect.stringContaining("PodInitializing")]);
      expect(leftIn(app)).toEqual([]);
    },
    15 * MINUTES,
  );
});
