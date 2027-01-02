/*
 * The Jobs of a restore drill in the cluster (feature 125, T12505). How they run is
 * `snapshot/drill-kubernetes.docker.test.ts` in `@opscrew/agents`.
 */
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { asKubernetesRuns, testPlan, testServices } from "../__fixtures__/plans";
import { DRILL_LIMIT_SECONDS } from "../drill/record";
import { IMAGES } from "../pins";
import { kubernetesDrillEnd, renderKubernetesDrill, renderKubernetesManifests } from "./index";

const base = testPlan({ postgres: false, domain: "shop.example.com" });
const PLAN: DeployPlan = DeployPlanSchema.parse({
  ...base,
  services: testServices({ postgres: true }).map((service) => ({
    ...service,
    options: { logins: "separate" },
  })),
  externalServices: [],
  snapshots: { offsite: { provider: "r2", bucket: "shop-prod-backups", days: 30 } },
  target: {
    provider: "kubernetes",
    mode: "kubernetes",
    namespace: "shop-prod",
    clusterKind: "k3s",
    databaseVolumes: { db: { sizeGb: 20, storageClassName: "fast" } },
  },
});
const FILES = [
  { service: "db", object: "20261106T190000Z/db.dump.age", replaces: 200, size: 3_000_000 },
];

interface Container {
  name: string;
  image: string;
  command: string[];
  env?: { name: string; value?: string }[];
  envFrom?: unknown[];
  securityContext: Record<string, unknown>;
  resources: { limits: Record<string, string> };
  volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[];
}
interface Spec {
  backoffLimit: number;
  activeDeadlineSeconds: number;
  ttlSecondsAfterFinished: number;
  template: {
    metadata: { labels: Record<string, string> };
    spec: {
      automountServiceAccountToken: boolean;
      enableServiceLinks: boolean;
      securityContext: Record<string, unknown>;
      initContainers?: Container[];
      containers: Container[];
      volumes: Record<string, unknown>[];
    };
  };
}

const drill = renderKubernetesDrill(PLAN, { run: "20270102T120000Z", files: FILES });
const [check] = drill.checks;
if (check === undefined) throw new Error("no check");
const specOf = (job: { spec?: unknown }) => job.spec as Spec;
const containersOf = (job: { spec?: unknown }) => {
  const { initContainers = [], containers } = specOf(job).template.spec;
  return [...initContainers, ...containers];
};
const scriptOf = (job: { spec?: unknown }, name: string) =>
  asKubernetesRuns(
    containersOf(job).find((container) => container.name === name)?.command[2] ?? "",
  );

describe("a restore drill in the cluster", () => {
  it("lets nothing in or out of the pods that open the data, and of no other", () => {
    const { podSelector, ...rest } = drill.policy.spec as {
      podSelector: { matchLabels: Record<string, string> };
    };
    expect(rest).toEqual({ policyTypes: ["Ingress", "Egress"] });
    const meets = (labels: Record<string, string>) =>
      Object.entries(podSelector.matchLabels).every(([name, value]) => labels[name] === value);
    const labels = (job: { spec?: unknown }) => specOf(job).template.metadata.labels;
    expect(meets(labels(check.job))).toBe(true);
    expect(meets(labels(drill.fetch))).toBe(false);

    // Policies add up, so none of the app's own may choose the check's pods.
    const { manifests } = renderKubernetesManifests(PLAN, {
      image: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
    });
    const component = "app.kubernetes.io/component";
    const policies = manifests.filter(({ kind }) => kind === "NetworkPolicy");
    expect(policies.length).toBeGreaterThan(1);
    for (const { metadata, spec } of policies) {
      const selector = (spec as { podSelector: Selector }).podSelector;
      expect(chooses(selector, labels(check.job)), metadata.name).toBe(false);
    }
    expect(labels(check.job)[component]).toBe("drill-check");
    expect(labels(drill.fetch)[component]).toBe("drill");
  });

  it("opens the data only after the pod was refused, and only where the key isn't", () => {
    expect(containersOf(check.job).map(({ name }) => name)).toEqual(["cut-off", "check"]);
    expect(scriptOf(drill.fetch, "fetch")).toMatch(/nc -z -w 5 .*\n.*> \/drill\/outside/);
    expect(scriptOf(check.job, "cut-off")).toContain("read -r at port < /drill/outside");
    const all = JSON.stringify(check.job);
    for (const secret of ["secretKeyRef", "secretRef", '"secret"'])
      expect(all).not.toContain(secret);
    expect(JSON.stringify(drill.fetch)).toContain(`"secretName":"${drill.fetch.metadata.name}"`);
  });

  it("restores into a server of its own, with passwords made in the pod", () => {
    const script = scriptOf(check.job, "check");
    expect(containersOf(check.job).at(-1)?.image).toBe(IMAGES.postgres.ref);
    expect(script).toMatch(/export POSTGRES_PASSWORD=.*"\$\(random\)"/);
    expect(script).toContain("-h 127.0.0.1");
    expect(script).not.toContain("shop-db-db");
    const order = ["docker-entrypoint.sh", "> /dev/null 2> /tmp/load.log", "loaded $took"];
    const places = order.map((text) => script.indexOf(text));
    expect(places.every((place) => place > 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    // The load's own errors may quote rows.
    expect(script).not.toContain("cat /tmp/load.log");
  });

  it("keeps the data on one scratch volume of the database's storage class", () => {
    expect(drill.claim.spec).toEqual({
      accessModes: ["ReadWriteOnce"],
      storageClassName: "fast",
      resources: { requests: { storage: "22Gi" } },
    });
    for (const job of [drill.fetch, check.job]) {
      const claims = specOf(job).template.spec.volumes.filter(
        (volume) => "persistentVolumeClaim" in volume,
      );
      expect(claims.map(({ persistentVolumeClaim }) => persistentVolumeClaim)).toEqual([
        { claimName: drill.claim.metadata.name },
      ]);
    }
  });

  it("ends by itself, tries once, and meets the restricted Pod Security profile", () => {
    for (const job of [drill.fetch, check.job]) {
      const { backoffLimit, activeDeadlineSeconds, ttlSecondsAfterFinished, template } =
        specOf(job);
      expect(backoffLimit).toBe(0);
      expect(activeDeadlineSeconds).toBe(DRILL_LIMIT_SECONDS);
      expect(ttlSecondsAfterFinished).toBe(job === drill.fetch ? 2 * DRILL_LIMIT_SECONDS : 600);
      expect(template.spec).toMatchObject({
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
      });
      for (const { securityContext, resources } of containersOf(job)) {
        expect(securityContext).toMatchObject({
          allowPrivilegeEscalation: false,
          capabilities: { drop: ["ALL"] },
          readOnlyRootFilesystem: true,
        });
        expect(resources.limits.memory).toBeDefined();
      }
    }
  });
});

interface Selector {
  matchLabels?: Record<string, string>;
  matchExpressions?: { key: string; operator: string; values: string[] }[];
}
/** Whether `selector` chooses a pod with `labels`, as Kubernetes does. */
function chooses(selector: Selector, labels: Record<string, string>): boolean {
  const { matchLabels = {}, matchExpressions = [] } = selector;
  return (
    Object.entries(matchLabels).every(([name, value]) => labels[name] === value) &&
    matchExpressions.every(({ key, operator, values }) => {
      if (operator !== "In" && operator !== "NotIn") throw new Error(`unknown: ${operator}`);
      return values.includes(labels[key] ?? "") === (operator === "In");
    })
  );
}

describe("the end a check's log says", () => {
  it.each([
    ["before\nopscrew-drill loaded 12 42\nafter", { end: "loaded", seconds: 12, tables: 42 }],
    ["opscrew-drill loaded 3", { end: "loaded", seconds: 3 }],
    ["opscrew-drill broken 7", { end: "broken", seconds: 7 }],
    ["opscrew-drill network", { end: "network" }],
    ["opscrew-drill disk", { end: "disk" }],
    ["opscrew-drill gone", undefined],
    ["the log of a pod that never ran", undefined],
  ])("%j", (log, end) => expect(kubernetesDrillEnd(log)).toEqual(end));
});
