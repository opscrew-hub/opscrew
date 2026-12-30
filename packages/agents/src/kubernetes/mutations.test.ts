import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createK8sClient,
  OPSCREW_APP_LABEL,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_ENV_LABEL,
  OPSCREW_FIELD_MANAGER,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
  OPSCREW_SECRET_HASH_ANNOTATION,
} from "@opscrew/connector-kubernetes";
import { exists, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  KUBERNETES_DB_MIGRATION_WARNING,
  k8sPendingRotateFile,
  k8sPlanFile,
  provisionKubernetes,
  rollback,
  rotateKubernetesSecrets,
  runDestroy,
} from "..";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  kubernetesProject,
  rollbackGitHub,
  ScriptedApprovalHandler,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_CI,
  TEST_K8S_IMAGE_PREV,
  testKubernetesPlan,
} from "../testing";

const TEST_VALUE_KEY = new Uint8Array(32).fill(0x77);

function podAnnotationOf(
  cluster: FakeK8sCluster,
  depName: string,
  key: string,
): string | undefined {
  const dep = cluster.get("apps/v1", "Deployment", depName);
  const spec = dep?.spec as Record<string, unknown> | undefined;
  const tpl = spec?.template as Record<string, unknown> | undefined;
  const meta = tpl?.metadata as Record<string, unknown> | undefined;
  const annotations = meta?.annotations as Record<string, string> | undefined;
  return annotations?.[key];
}

function webImageOf(cluster: FakeK8sCluster, depName: string): string | undefined {
  const dep = cluster.get("apps/v1", "Deployment", depName);
  const spec = dep?.spec as Record<string, unknown> | undefined;
  const tpl = spec?.template as Record<string, unknown> | undefined;
  const podSpec = tpl?.spec as Record<string, unknown> | undefined;
  const containers = podSpec?.containers as Array<Record<string, unknown>> | undefined;
  return containers?.find((c) => c.name === "web")?.image as string | undefined;
}

describe("Kubernetes mutations: rollback, rotate, destroy (T11111)", () => {
  describe("rollback", () => {
    it("reclaims containers[].image from opscrew-ci under k8s-apply, preserves secret-hash, and warns about external DB migrations", async () => {
      const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const { deps, cluster, github: fake, handler: approvals } = await kubernetesProject({ plan });
      const github = rollbackGitHub(fake);
      const sleep = async () => undefined;
      // 1. Initial provision on TEST_K8S_IMAGE_PREV, then provision on TEST_K8S_IMAGE, then CI deploy to TEST_K8S_IMAGE_CI.
      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE_PREV,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });
      const initialSecretHash = podAnnotationOf(
        cluster,
        "shop-web",
        OPSCREW_SECRET_HASH_ANNOTATION,
      );
      expect(initialSecretHash).toMatch(/^[0-9a-f]{64}$/);

      // Simulate CI deploy updating containers[].image with fieldManager=opscrew-ci.
      cluster.simulateCiImageDeploy("shop-web", "web", TEST_K8S_IMAGE_CI);
      expect(webImageOf(cluster, "shop-web")).toBe(TEST_K8S_IMAGE_CI);

      // List versions before rollback.
      const listed = await rollback(deps, {
        list: true,
        services: {
          github,
          kubernetes: { client: cluster.createClient(deps.redactor) },
        },
      });
      expect(listed.kind).toBe("list");
      if (listed.kind === "list") {
        expect(listed.versions[0]?.digest).toBe(TEST_K8S_IMAGE_CI);
      }

      // Roll back to TEST_K8S_IMAGE_PREV via k8s-apply.
      const patchCountBefore = cluster.patchCalls.length;
      const result = await rollback(deps, {
        to: TEST_K8S_IMAGE_PREV,
        services: {
          github,
          sleep,
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      expect(result.kind).toBe("rolled-back");
      if (result.kind === "rolled-back") {
        expect(result.target.digest).toBe(TEST_K8S_IMAGE_PREV);
        expect(result.from?.digest).toBe(TEST_K8S_IMAGE_CI);
        expect(result.paused).toBe(true);
      }
      // The next push must not undo the rollback: its deploys wait for `--resume`.
      const pause = JSON.parse(github.variables.get("OPSCREW_DEPLOY_PAUSED") ?? "{}");
      expect(Object.values(pause)).toEqual([
        expect.objectContaining({
          reason: "rollback",
          image: TEST_K8S_IMAGE_PREV.slice(TEST_K8S_IMAGE_PREV.indexOf("@") + 1),
        }),
      ]);
      expect(deps.reporter.text()).toContain("--resume");
      const again = await rollback(deps, {
        resume: true,
        services: { github, sleep, kubernetes: { client: cluster.createClient(deps.redactor) } },
      });
      expect(again).toMatchObject({ kind: "resumed", wasPaused: true });
      expect(github.variables.size).toBe(0);

      // Image reclaimed to TEST_K8S_IMAGE_PREV, secret-hash untouched, Secret not pruned!
      expect(webImageOf(cluster, "shop-web")).toBe(TEST_K8S_IMAGE_PREV);
      expect(podAnnotationOf(cluster, "shop-web", OPSCREW_SECRET_HASH_ANNOTATION)).toBe(
        initialSecretHash,
      );
      expect(cluster.get("v1", "Secret", "shop-env")).toBeDefined();

      // The whole manifest: an apply with only the image would remove OpsCrew's other fields.
      const rollbackPatches = cluster.patchCalls.slice(patchCountBefore);
      const liveForcePatch = rollbackPatches.find(
        (p) =>
          p.query?.dryRun === undefined &&
          p.query?.force === true &&
          p.query?.fieldManager === OPSCREW_FIELD_MANAGER,
      );
      expect(liveForcePatch).toBeDefined();
      expect(liveForcePatch?.body.spec).toMatchObject({
        selector: { matchLabels: expect.any(Object) },
        template: { spec: { containers: [{ name: "web", image: TEST_K8S_IMAGE_PREV }] } },
      });

      // Approval request was k8s-apply and carried the external DB migration warning.
      const rollbackApproval = approvals.requests.findLast(({ kind }) => kind === "k8s-apply");
      expect(rollbackApproval?.details).toContain("deploys pause until");
      expect(rollbackApproval?.details).toContain(KUBERNETES_DB_MIGRATION_WARNING);
      expect(deps.reporter.text()).toContain(KUBERNETES_DB_MIGRATION_WARNING);
    });

    it("refuses --database snapshot on Kubernetes targets", async () => {
      const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const deps = await createTestPhaseDeps();
      await writeArtifact("plan", deps.paths.files.plan, plan);

      await expect(
        rollback(deps, {
          to: TEST_K8S_IMAGE_PREV,
          database: "snapshot",
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });

    it("does not override another manager's non-image fields during rollback", async () => {
      const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const { deps, cluster, github: fake } = await kubernetesProject({ plan });
      const github = rollbackGitHub(fake);
      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      // Wrap transport so force=false Deployment patch returns a 409 conflict on a non-image field.
      const baseTransport = cluster.createTransport();
      const conflictingTransport = {
        ...baseTransport,
        async request(req: Parameters<typeof baseTransport.request>[0]) {
          if (
            req.method === "PATCH" &&
            req.path.includes("/deployments/shop-web") &&
            req.query?.force !== true
          ) {
            return {
              status: 409,
              headers: {},
              body: JSON.stringify({
                reason: "Conflict",
                message:
                  'Apply failed with 1 conflict: conflict with "platform-team" on .spec.template.spec.containers[name="web"].resources',
                details: {
                  causes: [
                    {
                      reason: "FieldManagerConflict",
                      field: '.spec.template.spec.containers[name="web"].resources',
                    },
                  ],
                },
              }),
            };
          }
          return baseTransport.request(req);
        },
      };

      await expect(
        rollback(deps, {
          to: TEST_K8S_IMAGE_PREV,
          services: {
            github,
            kubernetes: {
              client: createK8sClient(conflictingTransport, { redactor: deps.redactor }),
            },
          },
        }),
      ).rejects.toThrow(/field-manager conflict/i);
      expect(github.variables.size).toBe(0);
    });

    /** A rollback to the previous image whose cluster answers with `answer` where it gives one. */
    async function failingRollback(
      answer: (
        req: Parameters<ReturnType<FakeK8sCluster["createTransport"]>["request"]>[0],
        state: { paused: boolean; image: string | undefined },
      ) => object | undefined,
      status = 500,
    ) {
      const plan = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const { deps, cluster, github: fake, services } = await kubernetesProject({ plan });
      const github = rollbackGitHub(fake);
      await provisionKubernetes(deps, plan, {
        services: { kubernetes: { ...services.kubernetes, image: TEST_K8S_IMAGE } },
      });
      const working = cluster.createTransport();
      const failing: typeof working = {
        ...working,
        request: async (req) => {
          const body = answer(req, {
            paused: github.variables.size > 0,
            image: webImageOf(cluster, "shop-web"),
          });
          return body === undefined
            ? working.request(req)
            : { status, headers: {}, body: JSON.stringify(body) };
        },
      };
      const error = await rollback(deps, {
        to: TEST_K8S_IMAGE_PREV,
        services: {
          github,
          sleep: async () => undefined,
          kubernetes: { client: createK8sClient(failing, { redactor: deps.redactor }) },
        },
      }).then(
        () => undefined,
        (cause: unknown) => cause as Error & { hint?: string },
      );
      return { error, github, image: webImageOf(cluster, "shop-web") };
    }

    it("puts the pause back when the cluster refuses the rollback before its first change", async () => {
      const { error, github, image } = await failingRollback((req, { paused }) =>
        paused && req.path.endsWith("/selfsubjectaccessreviews")
          ? { message: "etcd is down" }
          : undefined,
      );
      expect(error?.message).toContain("deploy pause back as it was");
      expect(github.variables.size).toBe(0);
      expect(image).toBe(TEST_K8S_IMAGE);
    });

    it("keeps deploys paused once a rollback began, and says which image the app has", async () => {
      // The first write gets an error: the cluster may have taken it or not.
      const early = await failingRollback((req) =>
        req.method === "PATCH" && req.query?.dryRun === undefined
          ? { message: "etcd is down" }
          : undefined,
      );
      expect(early.error?.message).toContain(
        `The rollback had begun: the app's Deployment now has the image ${TEST_K8S_IMAGE}.`,
      );
      expect(early.github.variables.size).toBe(1);

      // The image is set, and its pod doesn't get ready.
      const late = await failingRollback(
        (req, { image }) =>
          image === TEST_K8S_IMAGE_PREV &&
          req.method === "GET" &&
          req.path.endsWith("/deployments/shop-web")
            ? {
                apiVersion: "apps/v1",
                kind: "Deployment",
                metadata: { name: "shop-web", namespace: "shop-prod", generation: 2 },
                spec: { template: { spec: { containers: [{ name: "web", image }] } } },
                status: {
                  observedGeneration: 2,
                  conditions: [
                    {
                      type: "Progressing",
                      status: "False",
                      reason: "ProgressDeadlineExceeded",
                    },
                  ],
                },
              }
            : undefined,
        200,
      );
      expect(late.error?.message).toContain("exceeded its progress deadline");
      expect(late.error?.message).toContain(`now has the image ${TEST_K8S_IMAGE_PREV}.`);
      expect(late.error?.message).toContain("deploys stay paused");
      expect(late.error?.hint).toContain("`opscrew status");
      expect(late.error?.hint).toContain(`--to ${TEST_K8S_IMAGE_PREV}`);
      expect(late.github.variables.size).toBe(1);
    });

    it("says that it can't pause GitLab's deploys", async () => {
      const base = testKubernetesPlan({ namespace: "shop-prod", deployed: true });
      const plan = DeployPlanSchema.parse({
        ...base,
        cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
      });
      const { deps, services, handler } = await kubernetesProject({ plan });
      await provisionKubernetes(deps, plan, {
        services: { kubernetes: { ...services.kubernetes, image: TEST_K8S_IMAGE } },
      });
      const result = await rollback(deps, {
        to: TEST_K8S_IMAGE_PREV,
        services: { github: null, kubernetes: services.kubernetes },
      });
      expect(result).toMatchObject({ kind: "rolled-back", paused: false });
      expect(handler.requests.at(-1)?.details).toContain("can't pause deploys on GitLab");
      await expect(rollback(deps, { resume: true })).rejects.toThrow(/never paused/);
    });
  });

  describe("rotate", () => {
    it("updates Secrets in memory, bumps keyed opscrew.dev/secret-hash under k8s-apply, preserves opscrew-ci image, and leaks zero secrets", async () => {
      const oldSecret = fakeSecret("stripe-live-key", "old");
      const newSecret = fakeSecret("stripe-live-key", "new");
      const plan = testKubernetesPlan({ namespace: "shop-prod" });
      const approvals = new ScriptedApprovalHandler(() => true);
      const deps = await createTestPhaseDeps({ approvalHandler: approvals });
      await writeArtifact("plan", deps.paths.files.plan, plan);

      const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });
      const hashBefore = podAnnotationOf(cluster, "shop-web", OPSCREW_SECRET_HASH_ANNOTATION);

      // Simulate CI deploy owning containers[].image before rotation.
      cluster.simulateCiImageDeploy("shop-web", "web", TEST_K8S_IMAGE_CI);

      const rotated = await rotateKubernetesSecrets(deps, plan, {
        appSecrets: { API_SECRET: newSecret, PREV_REF: oldSecret },
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      expect(rotated.applied).toBe(true);
      expect(rotated.secretsRotated).toEqual(["shop-env"]);
      expect(rotated.rolledDeployments).toEqual(["shop-web"]);
      expect(rotated.secretHash).not.toBe(hashBefore);

      // Deployment annotation updated to trigger RollingUpdate, while opscrew-ci image stays intact!
      expect(podAnnotationOf(cluster, "shop-web", OPSCREW_SECRET_HASH_ANNOTATION)).toBe(
        rotated.secretHash,
      );
      expect(webImageOf(cluster, "shop-web")).toBe(TEST_K8S_IMAGE_CI);
      expect(
        cluster
          .get("apps/v1", "Deployment", "shop-web")
          ?.metadata.managedFields?.some((m) => m.manager === OPSCREW_CI_FIELD_MANAGER),
      ).toBe(true);

      // Secret updated in cluster memory with new base64-encoded value.
      const liveSecret = cluster.get("v1", "Secret", "shop-env");
      const secretData = liveSecret?.data as Record<string, string> | undefined;
      const decoded = Buffer.from(secretData?.API_SECRET ?? "", "base64").toString("utf8");
      expect(decoded).toBe(newSecret);

      // Zero plaintext secrets in saved K8sPlan, approval details, or reporter logs!
      const savedPlanText = await readFile(k8sPlanFile(deps.paths, rotated.planHash), "utf8");
      expect(savedPlanText).not.toContain(newSecret);
      expect(savedPlanText).not.toContain(oldSecret);
      const rotateApproval = approvals.requests.at(-1);
      expect(rotateApproval?.kind).toBe("k8s-apply");
      expect(rotateApproval?.details).not.toContain(newSecret);
      expect(deps.reporter.text()).not.toContain(newSecret);
    });
  });

  describe("destroy", () => {
    it("deletes ONLY OpsCrew-labeled resources under allowDestroy + typed confirmation and NEVER deletes the Namespace or user objects", async () => {
      const plan = testKubernetesPlan({ namespace: "shop-prod" });
      const approvals = new ScriptedApprovalHandler(() => true);
      const deps = await createTestPhaseDeps({ approvalHandler: approvals });
      await writeArtifact("plan", deps.paths.files.plan, plan);

      const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      // Add a user-owned ConfigMap (no OpsCrew ownership labels) and a Namespace object.
      cluster.put({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: "user-owned-cm", namespace: "shop-prod" },
      });
      cluster.put({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: "shop-prod" },
      });

      let confirmCalled = false;
      const result = await runDestroy(deps, {
        confirm: async (preview) => {
          confirmCalled = true;
          expect(preview.provider).toBe("kubernetes");
          expect(preview.name).toBe("shop");
          expect(preview.confirmPrompt).toContain("Namespace");
          return true;
        },
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      expect(confirmCalled).toBe(true);
      expect(result.k8sPlan).toMatch(/^[0-9a-f]{64}$/);
      expect(result.destroyed.length).toBeGreaterThan(0);
      expect(result.destroyed.map(({ address }) => address)).toContain("Secret/shop-env");

      // Every OpsCrew-labeled resource is deleted.
      expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeUndefined();
      expect(cluster.get("v1", "Service", "shop-web")).toBeUndefined();
      expect(cluster.get("v1", "Secret", "shop-env")).toBeUndefined();

      // User-owned ConfigMap and the Namespace itself MUST survive untouched!
      expect(cluster.get("v1", "ConfigMap", "user-owned-cm")).toBeDefined();
      expect(cluster.get("v1", "Namespace", "shop-prod")).toBeDefined();
      expect(
        cluster.deleteCalls.some(
          (c) =>
            c.path.includes("/namespaces/shop-prod") && !c.path.includes("/namespaces/shop-prod/"),
        ),
      ).toBe(false);

      // Approval requested k8s-apply with allowDestroy + confirmPhrase = app name.
      const destroyApproval = approvals.requests.at(-1);
      expect(destroyApproval?.kind).toBe("k8s-apply");
      expect(destroyApproval?.allowDestroy).toBe(true);
      expect(destroyApproval?.confirmPhrase).toBe("shop");
      // The login goes by name; the namespace is named apart, with what goes with it.
      const left = result.remaining.join("\n");
      expect(left).toContain(
        "kubectl -n shop-prod delete rolebinding,role,serviceaccount opscrew-deployer",
      );
      expect(left).toContain("kubectl delete namespace shop-prod");
      expect(left).toContain("also deletes all of that, stored data included");
      // The bootstrap file has the Namespace in it, so nothing may delete from a file.
      expect(
        await readFile(join(deps.paths.root, "opscrew/k8s/bootstrap-rbac.yaml"), "utf8"),
      ).toMatch(/^kind: Namespace$/m);
      expect(`${left}\n${deps.reporter.text()}`).not.toMatch(
        /kubectl[^`]*delete[^`]*(-f|bootstrap)/,
      );
    });

    it("keeps OpsCrew's login and the namespace while another environment or app uses them", async () => {
      const cases: { name: string; staging?: boolean; live?: string; users: string }[] = [
        {
          name: "staging of this app",
          staging: true,
          users: "shop-staging (staging) still uses them",
        },
        {
          name: "an app of another repository",
          live: "blog",
          users: "blog (prod) still uses them",
        },
        {
          name: "both",
          staging: true,
          live: "blog",
          users: "blog (prod), shop-staging (staging) still use",
        },
      ];
      for (const { name, staging, live, users } of cases) {
        const plan = testKubernetesPlan({ namespace: "shop-prod" });
        const deps = await createTestPhaseDeps({
          approvalHandler: new ScriptedApprovalHandler(() => true),
        });
        await writeArtifact("plan", deps.paths.files.plan, plan);
        if (staging === true) {
          await writeArtifact(
            "plan",
            resolveProjectPaths(deps.paths.root, { env: deps.env, environment: "staging" }).files
              .plan,
            {
              ...plan,
              environment: { name: "staging", deploySource: { from: "main" }, runner: "github" },
              app: { ...plan.app, name: "shop-staging" },
              cicd: { ...plan.cicd, workflowPath: ".github/workflows/opscrew-deploy-staging.yml" },
              infra: { ...plan.infra, dir: "opscrew/infra/staging" },
            },
          );
        }
        const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
        for (const [app, apiVersion, kind] of [
          ["shop", "apps/v1", "Deployment"],
          ...(live === undefined ? [] : [[live, "batch/v1", "CronJob"]]),
        ] as const) {
          cluster.put({
            apiVersion: apiVersion as string,
            kind: kind as string,
            metadata: {
              name: `${app}-web`,
              namespace: "shop-prod",
              labels: {
                [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
                [OPSCREW_APP_LABEL]: app as string,
                [OPSCREW_ENV_LABEL]: "prod",
              },
            },
          });
        }
        const result = await runDestroy(deps, {
          confirm: async () => true,
          services: {
            kubernetes: {
              client: cluster.createClient(deps.redactor),
              wait: { intervalMs: 1, timeoutMs: 5_000 },
            },
          },
        });
        const left = result.remaining.join("\n");
        expect(left, name).toContain(users);
        expect(left, name).not.toContain("kubectl");
      }
    });

    it("deletes nothing when confirmation is declined", async () => {
      const plan = testKubernetesPlan({ namespace: "shop-prod" });
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      await writeArtifact("plan", deps.paths.files.plan, plan);

      const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      await expect(
        runDestroy(deps, {
          confirm: async () => false,
          services: {
            kubernetes: { client: cluster.createClient(deps.redactor) },
          },
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });

      expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeDefined();
      expect(cluster.deleteCalls).toHaveLength(0);
    });
  });

  describe("rotate with generated secrets and Cloudflare tunnel (L3, B1-R2, B2-R2, S3)", () => {
    it("keeps the staged values after a refusal, so the --approve its hint names still works", async () => {
      const plan = testKubernetesPlan({
        namespace: "shop-prod",
        env: [{ name: "SESSION_SECRET", source: "generated", secret: true }],
      });
      const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
      let fill = 0x20;
      let refuse = false;
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => !refuse),
      });
      await writeArtifact("plan", deps.paths.files.plan, plan);
      // No Git remote here and an image without an owner: neither is needed.
      const services = {
        kubernetes: {
          client: cluster.createClient(deps.redactor),
          image: `shop@sha256:${"4".repeat(64)}`,
          randomBytes: (size: number) => new Uint8Array(size).fill(fill++ & 0xff),
          wait: { intervalMs: 1, timeoutMs: 5_000 },
        },
      };
      await provisionKubernetes(deps, plan, { services });
      const before = cluster.get("v1", "Secret", "shop-env")?.data;

      refuse = true;
      const refused = await rotateKubernetesSecrets(deps, plan, { services }).catch(
        (error: unknown) => error,
      );
      const hint = (refused as { hint?: string }).hint ?? "";
      const hash = /--approve ([0-9a-f]{64})/.exec(hint)?.[1];
      expect(hash, String(refused)).toBeDefined();
      expect(cluster.get("v1", "Secret", "shop-env")?.data).toEqual(before);

      refuse = false;
      const rotated = await rotateKubernetesSecrets(deps, plan, {
        services,
        approveHash: hash ?? "",
      });
      expect(rotated.applied).toBe(true);
      expect(cluster.get("v1", "Secret", "shop-env")?.data).not.toEqual(before);
      expect(await exists(k8sPendingRotateFile(deps.paths))).toBe(false);
    });

    it("stages non-constant generated values across --plan-only -> --approve, persists them so next provision keeps them, and reads live tunnel Secret without OPSCREW_TUNNEL_TOKEN", async () => {
      const tunnelToken = fakeSecret("cloudflare-token", "l3-rotate");
      const plan = testKubernetesPlan({
        namespace: "shop-prod",
        dnsProvider: "cloudflare",
        domain: "shop.example.com",
        tunnel: "cloudflare",
        env: [
          {
            name: "SESSION_SECRET",
            source: "generated",
            secret: true,
          },
        ],
      });
      // Initial provision uses OPSCREW_TUNNEL_TOKEN to create `<app>-cloudflared-token`.
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => true),
        env: { OPSCREW_TUNNEL_TOKEN: tunnelToken },
      });
      await writeArtifact("plan", deps.paths.files.plan, plan);
      const cluster = new FakeK8sCluster({ namespace: "shop-prod" });

      await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });
      const hashBefore = podAnnotationOf(cluster, "shop-web", OPSCREW_SECRET_HASH_ANNOTATION);
      const secretBefore = (cluster.get("v1", "Secret", "shop-env")?.data as Record<string, string>)
        ?.SESSION_SECRET;

      // S3: Drop OPSCREW_TUNNEL_TOKEN from env — rotate MUST read `<app>-cloudflared-token` from
      // the live cluster Secret automatically without requiring manual env configuration.
      const rotateDeps = { ...deps, env: {} };

      // B2-R2: Use a NON-CONSTANT counter-based randomBytes generator so every uncached call
      // produces distinct bytes — `--plan-only` → `--approve <hash>` MUST still reproduce the
      // exact same `k8sPlanHash` via the local mode-0600 staged pending file!
      let counter = 1;
      const nonConstantRandomBytes = (size: number) => {
        const fill = (0x20 + counter++) & 0xff;
        return new Uint8Array(size).fill(fill);
      };

      const planned = await rotateKubernetesSecrets(rotateDeps, plan, {
        planOnly: true,
        services: {
          kubernetes: {
            client: cluster.createClient(rotateDeps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: nonConstantRandomBytes,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });
      expect(planned.applied).toBe(false);
      expect(planned.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await exists(k8sPendingRotateFile(rotateDeps.paths))).toBe(true);

      const rotated = await rotateKubernetesSecrets(rotateDeps, plan, {
        approveHash: planned.planHash,
        services: {
          kubernetes: {
            client: cluster.createClient(rotateDeps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: nonConstantRandomBytes,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });

      expect(rotated.applied).toBe(true);
      expect(rotated.planHash).toBe(planned.planHash);
      expect(rotated.secretsRotated).toEqual(["shop-cloudflared-token", "shop-env"]);
      expect(rotated.secretHash).not.toBe(hashBefore);
      // Pending staging file is deleted immediately after applyK8s succeeds.
      expect(await exists(k8sPendingRotateFile(rotateDeps.paths))).toBe(false);

      const secretAfterRotate = (
        cluster.get("v1", "Secret", "shop-env")?.data as Record<string, string>
      )?.SESSION_SECRET;
      expect(secretAfterRotate).not.toBe(secretBefore);

      // B1-R2: A subsequent `provisionKubernetes` MUST preserve the rotated `SESSION_SECRET`
      // (and keep the same `opscrew.dev/secret-hash`) instead of reverting to the pre-rotation value!
      const { result: reprovisioned } = await provisionKubernetes(deps, plan, {
        services: {
          kubernetes: {
            client: cluster.createClient(deps.redactor),
            image: TEST_K8S_IMAGE,
            randomBytes: () => TEST_VALUE_KEY,
            wait: { intervalMs: 1, timeoutMs: 5_000 },
          },
        },
      });
      expect(reprovisioned.k8sApplied).toBe(true);
      const secretAfterReprovision = (
        cluster.get("v1", "Secret", "shop-env")?.data as Record<string, string>
      )?.SESSION_SECRET;
      expect(secretAfterReprovision).toBe(secretAfterRotate);
      expect(podAnnotationOf(cluster, "shop-web", OPSCREW_SECRET_HASH_ANNOTATION)).toBe(
        rotated.secretHash,
      );
    });
  });
});
