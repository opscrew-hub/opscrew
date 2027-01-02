/*
 * The CronJobs of restore drills on a schedule (feature 125, T12510). How they run is
 * `snapshot/drill-schedule-kubernetes.docker.test.ts` in `@opscrew/agents`.
 */
import { type DeployPlan, DeployPlanSchema, KUBERNETES_DATABASE_KINDS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { asKubernetesRuns, testPlan, testServices } from "../__fixtures__/plans";
import { DRILL_LIMIT_SECONDS } from "../drill/record";
import { IMAGES } from "../pins";
import { clusterPlan, databaseOf } from "./__fixtures__/stores";
import {
  type K8sObject,
  k8sDrillGuards,
  k8sDrillSlotText,
  kubernetesDatabaseFacts,
  renderDrillSchedule,
  renderKubernetesManifests,
} from "./index";

const WITHOUT: DeployPlan = DeployPlanSchema.parse({
  ...testPlan({ postgres: false, domain: "shop.example.com" }),
  services: testServices({ postgres: true }).map((service) => ({
    ...service,
    options: { logins: "separate" },
  })),
  externalServices: [],
  snapshots: {
    offsite: { provider: "r2", bucket: "shop-prod-backups", days: 30 },
    schedule: { every: "daily" },
  },
  target: {
    provider: "kubernetes",
    mode: "kubernetes",
    namespace: "shop-prod",
    clusterKind: "k3s",
    databaseVolumes: { db: { sizeGb: 20, storageClassName: "fast" } },
  },
});
const scheduled = (schedule: "weekly" | "daily"): DeployPlan =>
  DeployPlanSchema.parse({ ...WITHOUT, snapshots: { ...WITHOUT.snapshots, drills: { schedule } } });
const PLAN = scheduled("weekly");

interface Container {
  name: string;
  image: string;
  command: string[];
  env: { name: string; value?: string; valueFrom?: object }[];
  envFrom?: unknown[];
  securityContext: Record<string, unknown>;
  resources: { limits: Record<string, string> };
  volumeMounts: { name: string; mountPath: string; subPath?: string }[];
}
interface PodSpec {
  activeDeadlineSeconds?: number;
  automountServiceAccountToken: boolean;
  serviceAccountName?: string;
  securityContext: Record<string, unknown>;
  affinity: Record<string, { requiredDuringSchedulingIgnoredDuringExecution: Term[] }>;
  initContainers?: Container[];
  containers: Container[];
  volumes: Record<string, unknown>[];
}
interface Term {
  labelSelector: {
    matchLabels: Record<string, string>;
    matchExpressions?: { key: string; operator: string; values: string[] }[];
  };
  topologyKey: string;
}
interface CronSpec {
  schedule: string;
  timeZone: string;
  concurrencyPolicy: string;
  startingDeadlineSeconds: number;
  jobTemplate: {
    metadata: { labels: Record<string, string> };
    spec: {
      backoffLimit: number;
      activeDeadlineSeconds: number;
      template: { metadata: { labels: Record<string, string> }; spec: PodSpec };
    };
  };
}

const objects = renderDrillSchedule(PLAN);
const find = (suffix: string, all: readonly K8sObject[] = objects, of = "CronJob") => {
  const found = all.find(({ kind, metadata }) => kind === of && metadata.name.endsWith(suffix));
  if (found === undefined) throw new Error(`no ${suffix}`);
  return found;
};
const cronOf = (suffix: string) => find(suffix).spec as unknown as CronSpec;
const podOf = (suffix: string) => cronOf(suffix).jobTemplate.spec.template.spec;
const labelsOf = (suffix: string) => cronOf(suffix).jobTemplate.spec.template.metadata.labels;
const containersOf = (suffix: string) => {
  const { initContainers = [], containers } = podOf(suffix);
  return [...initContainers, ...containers];
};
const scriptOf = (suffix: string, name: string) =>
  asKubernetesRuns(containersOf(suffix).find((one) => one.name === name)?.command[2] ?? "");
const CRON_JOBS = ["-drill-dump", "-drill-load", "-drill-control"];
const render = (plan: DeployPlan) =>
  renderKubernetesManifests(plan, { image: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}` });

describe("restore drills on a schedule in the cluster", () => {
  it("come and go with the plan's schedule, and change nothing else of the database's", () => {
    expect(renderDrillSchedule(WITHOUT)).toEqual([]);
    const names = (plan: DeployPlan) => render(plan).files.map(({ path }) => path);
    const before = names(WITHOUT);
    expect(before.some((path) => path.includes("drill"))).toBe(false);
    expect(JSON.stringify(render(WITHOUT).manifests)).not.toContain("drill-schedule");
    expect(names(PLAN).filter((path) => !before.includes(path))).toEqual(
      [
        "drill-control-cronjob.yaml",
        "drill-dump-cronjob.yaml",
        "drill-load-cronjob.yaml",
        "drill-network-policy.yaml",
        "drill-volume.yaml",
      ].map((name) => expect.stringContaining(`/${name}`)),
    );
    const others = (plan: DeployPlan) =>
      render(plan).manifests.filter(
        ({ kind, metadata }) => kind !== "NetworkPolicy" && !metadata.name.includes("-drill-"),
      );
    expect(others(PLAN)).toEqual(others(WITHOUT));
  });

  it("need a place for the copies and a database", () => {
    const { offsite: _offsite, ...snapshots } = PLAN.snapshots ?? {};
    expect(renderDrillSchedule({ ...PLAN, snapshots })).toEqual([]);
    expect(renderDrillSchedule({ ...PLAN, services: [] })).toEqual([]);
  });

  it("are due together, one run at a time, each with its time limit and no second try", () => {
    for (const name of CRON_JOBS) {
      const { jobTemplate, ...cron } = cronOf(name);
      expect(cron).toMatchObject({
        schedule: "30 3 * * 4",
        timeZone: "Etc/UTC",
        concurrencyPolicy: "Forbid",
        startingDeadlineSeconds: 600,
      });
      expect(jobTemplate.spec.backoffLimit).toBe(0);
      const dump = name === "-drill-dump";
      const limit = jobTemplate.spec.activeDeadlineSeconds;
      expect(limit).toBe(DRILL_LIMIT_SECONDS + (dump ? 1200 : 600));
      // A dump's pod that began in time ends by its own limit, so its Job's only ends one that never did.
      const own = podOf(name).activeDeadlineSeconds;
      if (dump) expect(600 + (own ?? Number.NaN)).toBeLessThan(limit);
      else expect(own).toBeUndefined();
      // A Job's name has its run's minute, and fits Kubernetes' 63 characters.
      expect(find(name).metadata.name.length).toBeLessThanOrEqual(52);
    }
    const daily = find("-drill-dump", renderDrillSchedule(scheduled("daily")));
    expect((daily.spec as unknown as CronSpec).schedule).toBe("30 3 * * *");
    expect(k8sDrillSlotText("weekly")).toBe("weekly, on Thursdays at 03:30 UTC");
    expect(k8sDrillSlotText("daily")).toBe("daily at 03:30 UTC");
  });

  it("have no login of the cluster, and meet the restricted Pod Security profile", () => {
    for (const name of CRON_JOBS) {
      const pod = podOf(name);
      expect(pod.automountServiceAccountToken).toBe(false);
      expect(pod.serviceAccountName).toBeUndefined();
      expect(pod.securityContext).toMatchObject({
        runAsNonRoot: true,
        seccompProfile: { type: "RuntimeDefault" },
      });
      for (const { securityContext, resources, name: container } of containersOf(name)) {
        expect(securityContext, container).toMatchObject({
          allowPrivilegeEscalation: false,
          capabilities: { drop: ["ALL"] },
          readOnlyRootFilesystem: true,
        });
        expect(resources.limits.memory).toBeDefined();
      }
    }
    expect(objects.map(({ kind }) => kind).sort()).toEqual([
      "CronJob",
      "CronJob",
      "CronJob",
      "NetworkPolicy",
      "PersistentVolumeClaim",
    ]);
  });

  it("have no Secret in the pods that open the data or have only the network", () => {
    for (const name of ["-drill-load", "-drill-control"]) {
      const all = JSON.stringify(podOf(name));
      for (const secret of ["secretKeyRef", "secretRef", '"secret"', "AGE-SECRET-KEY"]) {
        expect(all, name).not.toContain(secret);
      }
    }
    // The dump's has the key the copies are encrypted to, and none that opens them.
    expect(JSON.stringify(podOf("-drill-dump"))).toContain("OPSCREW_OFFSITE_RECIPIENT");
    expect(JSON.stringify(objects)).not.toMatch(/IDENTITY|AGE-SECRET-KEY/);
  });

  it("show the pod with the network one folder of the volume, which the dump never goes to", () => {
    const proof = { name: "drill", mountPath: "/proof", subPath: "proof" };
    const [control, ...others] = containersOf("-drill-control");
    expect(others).toEqual([]);
    expect(control?.volumeMounts).toEqual([proof]);
    expect(podOf("-drill-control").volumes).toHaveLength(1);
    expect(containersOf("-drill-load")[0]?.volumeMounts).toEqual([proof]);
    const dump = scriptOf("-drill-dump", "dump-db");
    expect(dump).toContain("t=/drill/run/db.dump");
    for (const name of ["dump-db", "drill-db"]) {
      expect(scriptOf("-drill-dump", name)).not.toMatch(/cp |ln /);
    }
    // Only the address of the copies' place goes there.
    const upload = scriptOf("-drill-dump", "upload");
    const into = upload.split("\n").filter((line) => line.includes("/drill/proof"));
    expect(into).toEqual(['mv new "/drill/proof/$due/copies"']);
  });

  it("follow no link the pod with the network may leave there", () => {
    const proof = scriptOf("-drill-load", "cut-off");
    expect(proof).toContain('[ ! -L "ask-$round" ] || finish 1');
    expect(proof).toContain('[ ! -L "reached-$round" ] || finish 1');
    const guard = scriptOf("-drill-dump", "drill-db");
    expect(guard).toContain('[ -f "$1" ] && [ ! -L "$1" ]');
    // Whatever it reads there goes through that.
    expect(guard).not.toMatch(/(cat|read|<) "?\$proof/);
  });

  it("show the pod that opens the data its run's folder and its server's own, never the volume", () => {
    const [load] = podOf("-drill-load").containers;
    expect(load?.volumeMounts.filter(({ name }) => name === "drill")).toEqual([
      { name: "drill", mountPath: "/drill/run", subPath: "run" },
      { name: "drill", mountPath: "/var/lib/postgresql/data", subPath: "pgdata-db" },
    ]);
    // The dump's pod makes that folder, as the user of the server.
    expect(scriptOf("-drill-dump", "dump-db")).toContain(
      "{ rm -rf /drill/pgdata-db && mkdir /drill/pgdata-db; } || exit 1",
    );
  });

  it("take what the load may have written for a few known words", () => {
    const guard = scriptOf("-drill-dump", "drill-db");
    for (const file of ["stop", "id", "start", "cleaned", "db.end"]) {
      expect(guard, file).toMatch(new RegExp(`line ${file} '[^']+'`));
      expect(guard, file).not.toMatch(new RegExp(`(cat|read [a-z -]+<|<) ${file}\\b`));
    }
    expect(guard).toContain("[ -L db.dump ] || wc -c < db.dump");
  });

  it("delete every dump when a step of the dump's pod fails or is stopped", () => {
    const two = DeployPlanSchema.parse({
      ...PLAN,
      services: PLAN.services.flatMap((service) =>
        service.name === "db" ? [service, { ...service, name: "other" }] : [service],
      ),
      target: { ...PLAN.target, databaseVolumes: { db: { sizeGb: 20 }, other: { sizeGb: 5 } } },
    });
    const { initContainers = [] } = (
      find("-drill-dump", renderDrillSchedule(two)).spec as unknown as CronSpec
    ).jobTemplate.spec.template.spec;
    const steps = initContainers.filter(({ name }) => /^(dump-|upload)/.test(name));
    expect(steps.map(({ name }) => name)).toEqual(["dump-db", "dump-other", "upload"]);
    for (const { command } of steps) {
      expect(asKubernetesRuns(command[2] ?? "")).toContain("rm -f db.dump other.dump new\n");
    }
  });

  it("say that the disk is full when the load finds too little room", () => {
    const load = scriptOf("-drill-load", "load-db");
    expect(load).toContain("3) said=disk");
    expect(load).toContain("df -Pk /drill/run/db.dump");
  });

  it("begin only when they are due, before they clear anything", () => {
    const begin = scriptOf("-drill-dump", "begin");
    const due = begin.indexOf('[ "$late" -lt -120 ] || [ "$late" -gt 3000 ]');
    expect(due).toBeGreaterThan(0);
    expect(due).toBeLessThan(begin.indexOf("rm -rf"));
  });

  it("let nothing in or out of the pod that opens the data, and of no other", () => {
    const { podSelector, ...rest } = find("-drill-load", objects, "NetworkPolicy").spec as {
      podSelector: { matchLabels: Record<string, string> };
    };
    expect(rest).toEqual({ policyTypes: ["Ingress", "Egress"] });
    const meets = (labels: Record<string, string>) =>
      Object.entries(podSelector.matchLabels).every(([key, value]) => labels[key] === value);
    expect(CRON_JOBS.filter((name) => meets(labelsOf(name)))).toEqual(["-drill-load"]);

    // Policies add up, so none of the app's own may choose it.
    const component = "app.kubernetes.io/component";
    const policies = render(PLAN).manifests.filter(({ kind }) => kind === "NetworkPolicy");
    const choosing = policies.filter(({ spec }) => {
      const { matchLabels = {}, matchExpressions = [] } = (
        spec as { podSelector: Partial<Term["labelSelector"]> }
      ).podSelector;
      const labels = labelsOf("-drill-load");
      return (
        Object.entries(matchLabels).every(([key, value]) => labels[key] === value) &&
        matchExpressions.every(
          ({ key, operator, values }) => values.includes(labels[key] ?? "") === (operator === "In"),
        )
      );
    });
    expect(choosing.map(({ metadata }) => metadata.name)).toEqual(["shop-drill-load"]);
    // The live database lets the dump in, and not the load.
    const database = policies.find(({ metadata }) => metadata.name.includes("db"));
    expect(JSON.stringify(database)).toContain('"drill-dump"');
    expect(JSON.stringify(database)).not.toContain('"drill-load"');
    expect(labelsOf("-drill-load")[component]).toBe("drill-load");
  });

  it("prove that before the data is opened, and meet on one node for it", () => {
    expect(containersOf("-drill-load").map(({ name }) => name)).toEqual(["cut-off", "load-db"]);
    for (const name of ["-drill-load", "-drill-control"]) {
      const [term] =
        podOf(name).affinity.podAffinity?.requiredDuringSchedulingIgnoredDuringExecution ?? [];
      expect(term?.topologyKey).toBe("kubernetes.io/hostname");
      const wanted = Object.entries(term?.labelSelector.matchLabels ?? {});
      expect(wanted.every(([key, value]) => labelsOf("-drill-dump")[key] === value)).toBe(true);
    }
    expect(scriptOf("-drill-control", "control")).toContain("getent ahostsv4 shop-db-db ");
  });

  it("run beside no snapshot, restore, password change or other drill, in the whole cluster", () => {
    const { podAntiAffinity } = podOf("-drill-dump").affinity;
    const [term] = podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution ?? [];
    // Every node has the same value of this label, so it isn't about one node.
    expect(term?.topologyKey).toBe("kubernetes.io/os");
    const [expression] = term?.labelSelector.matchExpressions ?? [];
    expect(expression?.values).toEqual([
      "snapshot",
      "restore",
      "passwords",
      "drill",
      "drill-check",
    ]);
    const own = labelsOf("-drill-dump")[expression?.key ?? ""];
    expect(expression?.values).not.toContain(own);
    const begin = scriptOf("-drill-dump", "begin");
    expect(begin).toContain("[ -e /hold/held ]");
    expect(begin).toContain('echo "skipped locked" > stop');
    expect(podOf("-drill-dump").volumes).toContainEqual({
      name: "hold",
      configMap: { name: "shop-hold", optional: true },
    });
  });

  it("take a snapshot of their own, and end with the deletion of all data they made", () => {
    expect(containersOf("-drill-dump").map(({ name }) => name)).toEqual([
      "begin",
      "wait-db",
      "dump-db",
      "upload",
      "drill-db",
    ]);
    // What an earlier run left goes before anything else.
    expect(scriptOf("-drill-dump", "begin")).toMatch(/^rm -rf run proof\/\*$/m);
    const guard = scriptOf("-drill-dump", "drill-db");
    const order = ['-e "$proof/said" ]', "trap '' TERM", "rm -rf db.dump /drill/", "drill-record "];
    const places = order.map((text) => guard.indexOf(text));
    expect(places.every((place) => place > 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    expect(k8sDrillGuards(PLAN)).toEqual({
      cronJob: "shop-drill-dump",
      guards: [{ service: "db", container: "drill-db" }],
    });
    // The database's own server, never the live one.
    const load = scriptOf("-drill-load", "load-db");
    expect(load).toContain("-h 127.0.0.1");
    expect(load).not.toContain("shop-db-db");
  });

  it("keep one scratch volume whose name says its size, its class and its databases", () => {
    const claim = find("", objects, "PersistentVolumeClaim");
    expect(claim.metadata.name).toMatch(/^shop-drill-scratch-[0-9a-f]{8}$/);
    expect(claim.metadata.labels["opscrew.dev/database"]).toBeUndefined();
    // The dump and the loaded copy of a 20 GiB database, a fifth more, and 2 GiB.
    expect(claim.spec).toEqual({
      accessModes: ["ReadWriteOnce"],
      storageClassName: "fast",
      resources: { requests: { storage: "50Gi" } },
    });
    const bigger = DeployPlanSchema.parse({
      ...PLAN,
      target: { ...PLAN.target, databaseVolumes: { db: { sizeGb: 30, storageClassName: "fast" } } },
    });
    const [other] = renderDrillSchedule(bigger);
    expect(other?.metadata.name).not.toBe(claim.metadata.name);
  });

  it("use the image each database runs", () => {
    const images = { db: `postgres:17@sha256:${"b".repeat(64)}` };
    const all = renderDrillSchedule(PLAN, images);
    const used = (name: string) => JSON.stringify(find(name, all).spec);
    expect(used("-drill-load")).toContain(images.db);
    expect(used("-drill-load")).not.toContain(IMAGES.postgres.ref);
    expect(used("-drill-dump")).not.toContain(IMAGES.postgres.ref);
  });

  it.each(KUBERNETES_DATABASE_KINDS)("drill %s by its own row", (kind) => {
    const plain = clusterPlan(kind);
    const plan = { ...plain, snapshots: { ...plain.snapshots, drills: { schedule: "daily" } } };
    const all = renderDrillSchedule(plan as DeployPlan);
    const service = databaseOf(plain);
    const facts = kubernetesDatabaseFacts(service);
    const pods = (name: string) =>
      (find(name, all).spec as unknown as CronSpec).jobTemplate.spec.template.spec;
    const load = pods("-drill-load").containers[0] as Container;
    const script = asKubernetesRuns(load.command[2] ?? "");
    const volume = load.volumeMounts.find(
      ({ name, mountPath }) => name === "drill" && mountPath !== "/drill/run",
    );
    expect(volume?.subPath).toBe(`${facts.dataFolder}-db`);
    const folder = `${volume?.mountPath}/${facts.dataFolder}`;
    // Its data is on the scratch volume, and goes before the run ends.
    expect(script + JSON.stringify(load.env)).toContain(folder);
    expect(script).toContain(`rm -rf ${folder}`);
    expect(script).toContain(facts.login());
    expect(load.resources.limits.memory).toBe(
      `${service.memoryMb + facts.loadMemoryMb(service)}Mi`,
    );
    const [dump] = (pods("-drill-dump").initContainers ?? []).filter(
      ({ name }) => name === "dump-db",
    );
    const tmp = dump?.volumeMounts.find(({ mountPath }) => mountPath === "/tmp");
    expect(pods("-drill-dump").volumes).toContainEqual({ name: tmp?.name, emptyDir: {} });
  });
});
