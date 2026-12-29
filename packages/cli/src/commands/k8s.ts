import { readFile } from "node:fs/promises";
import path from "node:path";
import { releaseRunIdFromImage } from "@opscrew/agents";
import {
  applyCiImageUpdate,
  assertNamespaceRbac,
  assertNoGitOps,
  createK8sClient,
  createK8sTransport,
  type K8sClient,
  type K8sResource,
  loadK8sConnectionConfig,
  OPSCREW_CI_FIELD_MANAGER,
  readWorkloadContainers,
  runReleaseJob,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
import { assertPinnedImageDigest } from "@opscrew/iac-templates";
import { type Command, Option } from "commander";
import { parse as parseYaml } from "yaml";
import type { CliContext } from "../context";
import { servicesOf } from "../deps";

interface CiDeployFlags {
  namespace: string;
  app: string;
  env: string;
  image: string;
  mode: "deploy" | "rollback";
  fieldManager: string;
  forceImageOnly?: boolean;
  workloads: string;
  releaseJob?: string;
}

interface ParsedWorkload {
  readonly apiVersion: "apps/v1" | "batch/v1";
  readonly kind: "Deployment" | "CronJob";
  readonly name: string;
  readonly container: string;
}

/** Parses comma-separated `Deployment/<name>=<container>` / `CronJob/<name>=<container>` specs. */
function parseWorkloads(raw: string): ParsedWorkload[] {
  const entries = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (entries.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "--workloads must list at least one workload as Deployment/<name>=<container> or CronJob/<name>=<container>.",
    );
  }
  return entries.map((entry) => {
    const match = /^([^/=\s]+)\/([^/=\s]+)=([^/=\s]+)$/.exec(entry);
    if (match === null) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Invalid workload specifier "${entry}": expected <Deployment|CronJob>/<name>=<container>.`,
      );
    }
    const [, kind, name, container] = match as unknown as [string, string, string, string];
    if (kind === "Deployment") {
      return { apiVersion: "apps/v1", kind: "Deployment", name, container };
    }
    if (kind === "CronJob") {
      return { apiVersion: "batch/v1", kind: "CronJob", name, container };
    }
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Unsupported Kubernetes workload kind "${kind}" in --workloads: expected Deployment or CronJob.`,
    );
  });
}

async function loadReleaseJobManifest(
  cwd: string,
  releaseJobPath: string,
  namespace: string,
  image: string,
): Promise<K8sResource> {
  const resolved = path.isAbsolute(releaseJobPath)
    ? releaseJobPath
    : path.resolve(cwd, releaseJobPath);
  let raw: string;
  try {
    raw = await readFile(resolved, "utf8");
  } catch (cause) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Could not read release Job manifest at ${releaseJobPath}.`,
      { cause },
    );
  }
  const parsed = parseYaml(raw) as K8sResource | null;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    parsed.apiVersion !== "batch/v1" ||
    parsed.kind !== "Job" ||
    typeof parsed.metadata?.name !== "string"
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Release Job manifest at ${releaseJobPath} must be a valid batch/v1 Job YAML object.`,
    );
  }

  const job = structuredClone(parsed);
  const runId = releaseRunIdFromImage(image);
  const baseName = job.metadata.name.replace(/-[0-9a-f]{12}$/, "");
  const suffix = `-${runId}`;
  const maxBase = Math.max(1, 63 - suffix.length);
  job.metadata.name = `${baseName.slice(0, maxBase).replace(/-+$/, "")}${suffix}`;
  job.metadata.namespace = namespace;

  // Stamp the exact pinned target image onto every container of the release Job.
  const spec = job.spec as Record<string, unknown> | undefined;
  const tpl = spec?.template as Record<string, unknown> | undefined;
  const podSpec = tpl?.spec as Record<string, unknown> | undefined;
  const containers = podSpec?.containers;
  if (Array.isArray(containers)) {
    for (const c of containers) {
      if (typeof c === "object" && c !== null) {
        (c as Record<string, unknown>).image = image;
      }
    }
  }
  return job;
}

async function resolveCiK8sClient(ctx: CliContext): Promise<K8sClient> {
  const k8sServices = servicesOf(ctx).provision?.kubernetes;
  if (k8sServices?.client !== undefined) return k8sServices.client;
  const config = await loadK8sConnectionConfig({
    env: ctx.env,
    ...(k8sServices?.config ?? {}),
  });
  if (config.auth.kind === "bearer") {
    ctx.redactor.addLiteral(config.auth.token, "OPSCREW_K8S_TOKEN");
  }
  const transport = k8sServices?.transport ?? createK8sTransport(config);
  return createK8sClient(transport, { redactor: ctx.redactor });
}

/**
 * `opscrew k8s ci-deploy` (ADR 0046, FR-11110, B2):
 * Runs inside GitHub Actions / GitLab CI with namespace-scoped credentials (OIDC or SA token):
 * 1. Re-verifies single-namespace RBAC and absence of Argo CD / Flux markers.
 * 2. Reads the currently deployed image digest for `previous_image=...` output.
 * 3. In `deploy` mode with `--release-job`, runs the release `Job` to completion BEFORE touching
 *    any Deployment or CronJob (skipped in `rollback` mode).
 * 4. Updates ONLY `containers[].image` via SSA (`fieldManager=opscrew-ci&force=true`), never
 *    pruning resources and never overwriting `fieldManager=opscrew`-owned fields.
 */
export function register(program: Command, ctx: CliContext): void {
  const k8s = program
    .command("k8s")
    .description("Kubernetes cluster deployment helpers (used by OpsCrew CI workflows)");

  k8s
    .command("ci-deploy")
    .description(
      "Update only containers[].image on OpsCrew-managed Kubernetes workloads using Server-Side Apply (fieldManager=opscrew-ci)",
    )
    .requiredOption("--namespace <namespace>", "Target Kubernetes namespace")
    .requiredOption("--app <name>", "Application name")
    .requiredOption("--env <environment>", "Environment name")
    .requiredOption("--image <repo@sha256:digest>", "Pinned container image digest")
    .addOption(
      new Option("--mode <mode>", "Execution mode: deploy runs release Job; rollback skips it")
        .choices(["deploy", "rollback"])
        .default("deploy"),
    )
    .option(
      "--field-manager <manager>",
      `SSA field manager (must be ${OPSCREW_CI_FIELD_MANAGER})`,
      OPSCREW_CI_FIELD_MANAGER,
    )
    .option("--force-image-only", "Confirm minimal image-only SSA patch with force=true (required)")
    .requiredOption(
      "--workloads <list>",
      "Comma-separated Deployment/<name>=<container> or CronJob/<name>=<container> entries",
    )
    .option(
      "--release-job <path>",
      "Path to rendered release-job.yaml (executed in deploy mode only; skipped on rollback)",
    )
    .action(async (flags: CiDeployFlags) => {
      const image = assertPinnedImageDigest(flags.image.trim());
      if (flags.fieldManager !== OPSCREW_CI_FIELD_MANAGER) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `--field-manager must be "${OPSCREW_CI_FIELD_MANAGER}" for CI image updates (got "${flags.fieldManager}").`,
          { hint: `Pass --field-manager ${OPSCREW_CI_FIELD_MANAGER}.` },
        );
      }
      if (flags.forceImageOnly !== true) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          "--force-image-only is required for `opscrew k8s ci-deploy` so CI patches only containers[].image.",
        );
      }
      const workloads = parseWorkloads(flags.workloads);
      const client = await resolveCiK8sClient(ctx);
      const wait = servicesOf(ctx).provision?.kubernetes?.wait;

      // 1. Re-verify single-namespace RBAC and GitOps absence before any mutation.
      await assertNamespaceRbac(client, flags.namespace);
      await assertNoGitOps(client, flags.namespace);

      // 2. Capture the previously deployed image digest from the primary Deployment.
      const primary = workloads.find((w) => w.kind === "Deployment") ?? workloads[0];
      let previousImage = "";
      if (primary !== undefined) {
        const live = await client.getResource(flags.namespace, {
          apiVersion: primary.apiVersion,
          kind: primary.kind,
          name: primary.name,
        });
        const liveContainer = readWorkloadContainers(live).find(
          (c) => c.name === primary.container,
        );
        if (liveContainer?.image !== undefined) {
          previousImage = liveContainer.image;
        }
      }

      // 3. In deploy mode, run the release Job to completion before patching workloads.
      if (flags.mode === "deploy" && flags.releaseJob !== undefined) {
        const jobManifest = await loadReleaseJobManifest(
          ctx.cwd,
          flags.releaseJob,
          flags.namespace,
          image,
        );
        const jobResult = await runReleaseJob(client, flags.namespace, jobManifest, wait);
        ctx.stdout(
          ctx.redactor.redact(
            `Release Job ${jobResult.jobName} completed in ${jobResult.durationMs}ms.\n`,
          ),
        );
      }

      // 4. Patch ONLY containers[].image for each listed workload via fieldManager=opscrew-ci.
      for (const workload of workloads) {
        await applyCiImageUpdate(client, {
          namespace: flags.namespace,
          target: {
            apiVersion: workload.apiVersion,
            kind: workload.kind,
            name: workload.name,
          },
          containers: [{ name: workload.container, image }],
          ...(wait !== undefined && { wait }),
        });
        ctx.stdout(
          ctx.redactor.redact(
            `Updated ${workload.kind}/${workload.name} (${workload.container}) in namespace ${flags.namespace} [${flags.app}/${flags.env}].\n`,
          ),
        );
      }

      // Machine-readable line parsed by GitHub Actions / GitLab CI for rollback metadata.
      ctx.stdout(ctx.redactor.redact(`previous_image=${previousImage}\n`));
    });
}
