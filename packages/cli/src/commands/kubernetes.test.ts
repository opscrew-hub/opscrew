import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FakeK8sCluster,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_CI,
  TEST_K8S_IMAGE_PREV,
  testKubernetesPlan,
} from "@opscrew/agents/testing";
import { resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { projectContext, run, type TempProject, tempProject } from "../ui/__fixtures__/harness";

const TEST_VALUE_KEY = new Uint8Array(32).fill(0x55);

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

async function setupKubernetesProject(options?: {
  cluster?: FakeK8sCluster;
  envFile?: Record<string, string>;
}) {
  project = await tempProject();
  const cluster = options?.cluster ?? new FakeK8sCluster({ namespace: "shop-prod" });
  const env: Record<string, string | undefined> = { ...project.env };
  if (options?.envFile !== undefined) {
    const envPath = path.join(project.root, ".opscrew-test.env");
    const lines = Object.entries(options.envFile).map(([k, v]) => `${k}=${v}`);
    await writeFile(envPath, `${lines.join("\n")}\n`, "utf8");
    env.OPSCREW_APP_ENV_FILE = envPath;
  }
  const paths = resolveProjectPaths(project.root, { env });
  const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
  await writeArtifact("plan", paths.files.plan, plan);
  return { project, cluster, plan, env, paths };
}

function makeCtx(
  temp: TempProject,
  env: Record<string, string | undefined>,
  cluster: FakeK8sCluster,
  extra?: { image?: string },
) {
  const ctx = projectContext({ ...temp, env });
  const k8s = {
    client: cluster.createClient(),
    image: extra?.image ?? TEST_K8S_IMAGE,
    randomBytes: () => TEST_VALUE_KEY,
    wait: { intervalMs: 1, timeoutMs: 5_000 },
  };
  withServices(ctx, {
    provision: { kubernetes: k8s },
    logs: { kubernetes: k8s },
    rollback: { kubernetes: k8s },
    destroy: { kubernetes: k8s },
  });
  return ctx;
}

describe("Kubernetes CLI commands (T11112)", () => {
  it("routes provision --plan-only and --approve <hash>, then status, logs, drift, rollback, rotate, and destroy", async () => {
    const secretVal = fakeSecret("stripe-live-key", "k8s-cli");
    const cluster = new FakeK8sCluster({
      namespace: "shop-prod",
      podLogs: {
        "shop-web-pod-1": {
          current: `2026-10-11T11:00:00Z boot ok key=${secretVal}\n`,
          previous: "2026-10-11T10:59:00Z previous crash line\n",
        },
      },
    });
    const { project: temp, env } = await setupKubernetesProject({
      cluster,
      envFile: { STRIPE_KEY: secretVal },
    });

    // 1. provision --plan-only --yes writes opscrew/k8s/*.yaml and prints the k8s plan hash without applying
    const planCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
    expect(await run(planCtx, "provision", "--plan-only", "--yes"), planCtx.errors).toBe(0);
    const hashMatch = planCtx.output.match(/--approve ([0-9a-f]{64})/);
    expect(hashMatch?.[1], planCtx.output).toMatch(/^[0-9a-f]{64}$/);
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeUndefined();

    // 2. provision --approve <hash> --yes applies under k8s-apply
    const applyCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
    expect(
      await run(applyCtx, "provision", "--approve", hashMatch?.[1] ?? "", "--yes"),
      applyCtx.errors,
    ).toBe(0);
    expect(applyCtx.output).toContain("Applied the Kubernetes plan");
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeDefined();

    // 3. status (text + json) and status --ip refusal
    const statusCtx = makeCtx(temp, env, cluster);
    expect(await run(statusCtx, "status"), statusCtx.errors).toBe(0);
    expect(statusCtx.output).toContain("shop-web");

    const statusJsonCtx = makeCtx(temp, env, cluster);
    expect(await run(statusJsonCtx, "status", "--json"), statusJsonCtx.errors).toBe(0);
    const parsedStatus = JSON.parse(statusJsonCtx.output) as {
      kubernetes?: { namespace: string; deployments: Array<{ name: string }> };
    };
    expect(parsedStatus.kubernetes?.namespace).toBe("shop-prod");
    expect(parsedStatus.kubernetes?.deployments.some((d) => d.name === "shop-web")).toBe(true);

    const ipCtx = makeCtx(temp, env, cluster);
    expect(await run(ipCtx, "status", "--ip")).toBe(1);
    expect(ipCtx.errors).toContain("Kubernetes cluster");

    // 4. logs and logs --previous (with secret redaction)
    cluster.put({
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: "shop-web-pod-1",
        namespace: "shop-prod",
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": "shop",
          "opscrew.dev/env": "prod",
          "opscrew.dev/component": "web",
        },
      },
      status: {
        phase: "Running",
        containerStatuses: [{ name: "web", ready: true, restartCount: 1 }],
      },
    });
    const logsCtx = makeCtx(temp, env, cluster);
    expect(await run(logsCtx, "logs"), logsCtx.errors).toBe(0);
    expect(logsCtx.output).toContain("boot ok");

    const prevLogsCtx = makeCtx(temp, env, cluster);
    expect(await run(prevLogsCtx, "logs", "--previous"), prevLogsCtx.errors).toBe(0);
    expect(prevLogsCtx.output).toContain("previous crash line");

    // 5. drift is clean even after CI deploys a newer image under fieldManager=opscrew-ci
    cluster.simulateCiImageDeploy("shop-web", "web", TEST_K8S_IMAGE_CI);
    const driftCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
    expect(await run(driftCtx, "drift"), driftCtx.errors).toBe(0);
    expect(driftCtx.output).toContain("matches");

    // 6. rollback --list and rollback --to <prev> (--plan-only then --approve)
    const listCtx = makeCtx(temp, env, cluster);
    expect(await run(listCtx, "rollback", "--list"), listCtx.errors).toBe(0);
    expect(listCtx.output).toContain(TEST_K8S_IMAGE_CI.slice(0, 28));

    const rbPlanCtx = makeCtx(temp, env, cluster);
    expect(
      await run(rbPlanCtx, "rollback", "--to", TEST_K8S_IMAGE_PREV, "--plan-only"),
      rbPlanCtx.errors,
    ).toBe(0);
    const rbHash = rbPlanCtx.output.match(/([0-9a-f]{64})/)?.[1];
    expect(rbHash).toMatch(/^[0-9a-f]{64}$/);

    const rbApplyCtx = makeCtx(temp, env, cluster);
    expect(
      await run(rbApplyCtx, "rollback", "--to", TEST_K8S_IMAGE_PREV, "--approve", rbHash ?? ""),
      rbApplyCtx.errors,
    ).toBe(0);

    // 7. rotate listing + rotate app (--plan-only then --approve)
    const rotListCtx = makeCtx(temp, env, cluster);
    expect(await run(rotListCtx, "rotate"), rotListCtx.errors).toBe(0);
    expect(rotListCtx.output).toContain("app");

    const newSecret = fakeSecret("stripe-live-key", "k8s-cli-rotated");
    await writeFile(path.join(temp.root, ".opscrew-test.env"), `STRIPE_KEY=${newSecret}\n`, "utf8");
    const rotPlanCtx = makeCtx(temp, env, cluster);
    expect(await run(rotPlanCtx, "rotate", "app", "--plan-only"), rotPlanCtx.errors).toBe(0);
    const rotHash = rotPlanCtx.output.match(/([0-9a-f]{64})/)?.[1];
    expect(rotHash).toMatch(/^[0-9a-f]{64}$/);

    const rotApplyCtx = makeCtx(temp, env, cluster);
    expect(
      await run(rotApplyCtx, "rotate", "app", "--approve", rotHash ?? ""),
      rotApplyCtx.errors,
    ).toBe(0);
    expect(rotApplyCtx.output).toContain("Rotated");
    expect(rotApplyCtx.output).not.toContain(newSecret);

    // 8. destroy --undo-host refused, destroy --plan-only works, destroy --confirm shop deletes labeled workloads only
    const badDestroyCtx = makeCtx(temp, env, cluster);
    expect(await run(badDestroyCtx, "destroy", "--undo-host")).toBe(2);
    expect(badDestroyCtx.errors).toContain("--undo-host");

    const destroyPlanCtx = makeCtx(temp, env, cluster);
    expect(await run(destroyPlanCtx, "destroy", "--plan-only"), destroyPlanCtx.errors).toBe(0);
    expect(destroyPlanCtx.output).toContain("shop-prod");
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeDefined();

    const destroyCtx = makeCtx(temp, env, cluster);
    expect(await run(destroyCtx, "destroy", "--confirm", "shop"), destroyCtx.errors).toBe(0);
    expect(destroyCtx.output).toContain("Applied Kubernetes teardown plan");
    expect(destroyCtx.output).toContain("kubectl delete -f opscrew/k8s/bootstrap-rbac.yaml");
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeUndefined();
  });
});
