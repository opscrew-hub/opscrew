import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  readKubernetesHealth,
  releaseRunIdFromImage,
  snapshotBeforeClusterRelease,
} from "@opscrew/agents";
import {
  applyCiImageUpdate,
  assertNamespaceRbac,
  assertNoGitOps,
  assertNotHeld,
  assertOwnResources,
  type ClusterTokenSource,
  cloudClusterLogin,
  createK8sClient,
  createK8sTransport,
  K8S_CLOUD_LOGINS,
  K8S_ENV_TOKEN,
  type K8sClient,
  type K8sCloudLogin,
  type K8sResource,
  loadK8sConnectionConfig,
  OPSCREW_CI_FIELD_MANAGER,
  readWorkloadContainers,
  runReleaseJob,
  startWaitingCronJobs,
} from "@opscrew/connector-kubernetes";
import type { FetchLike } from "@opscrew/contracts";
import { fetchGitHubOidcToken, OpsCrewError, systemClock, writeFileAtomic } from "@opscrew/core";
import {
  assertPinnedImageDigest,
  isPlaceholderImageDigest,
  K8S_OIDC_AUDIENCE,
  K8S_OIDC_TOKEN,
  K8S_OIDC_VARS,
} from "@opscrew/iac-templates";
import { type Command, Option } from "commander";
import { parse as parseYaml } from "yaml";
import type { CliContext } from "../context";
import { servicesOf } from "../deps";
import { collect } from "../ui/deploy";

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
  snapshotJob?: string;
  login?: K8sCloudLogin;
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

/** The `Job` in the file `jobPath`, a `title` (`release Job`), for `namespace`. */
async function readJobManifest(
  cwd: string,
  jobPath: string,
  namespace: string,
  title: string,
): Promise<K8sResource> {
  const resolved = path.isAbsolute(jobPath) ? jobPath : path.resolve(cwd, jobPath);
  let raw: string;
  try {
    raw = await readFile(resolved, "utf8");
  } catch (cause) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Could not read ${title} manifest at ${jobPath}.`,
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
      `${title[0]?.toUpperCase()}${title.slice(1)} manifest at ${jobPath} must be a valid batch/v1 Job YAML object.`,
    );
  }
  return { ...parsed, metadata: { ...parsed.metadata, namespace } };
}

async function loadReleaseJobManifest(
  cwd: string,
  releaseJobPath: string,
  namespace: string,
  image: string,
): Promise<K8sResource> {
  const job = await readJobManifest(cwd, releaseJobPath, namespace, "release Job");
  const runId = releaseRunIdFromImage(image);
  const baseName = job.metadata.name.replace(/-[0-9a-f]{12}$/, "");
  const suffix = `-${runId}`;
  const maxBase = Math.max(1, 63 - suffix.length);
  job.metadata.name = `${baseName.slice(0, maxBase).replace(/-+$/, "")}${suffix}`;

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

/**
 * The CI job's OIDC token: the one GitLab put in the job, else one GitHub Actions gives for the
 * audience the generated workflow names.
 */
async function jobOidcToken(ctx: CliContext, fetch: FetchLike): Promise<string> {
  const given = ctx.env[K8S_OIDC_TOKEN]?.trim();
  if (given) return given;
  const audience = ctx.env[K8S_OIDC_AUDIENCE]?.trim();
  if (audience) {
    const { token } = await fetchGitHubOidcToken({
      env: ctx.env,
      audience,
      fetch,
      onSecret: (value, name) => ctx.redactor.addLiteral(value, name ?? K8S_OIDC_TOKEN),
    });
    return token;
  }
  throw new OpsCrewError(
    "CREDENTIALS_MISSING",
    `Neither ${K8S_OIDC_TOKEN} nor ${K8S_OIDC_AUDIENCE} is set, so OpsCrew can't log in to the cluster.`,
    { hint: "The generated pipeline sets one of them; run this from there." },
  );
}

/** The login to a managed cluster, traded for the job's OIDC token: a token for each request. */
async function cloudLogin(ctx: CliContext, login: K8sCloudLogin): Promise<ClusterTokenSource> {
  const services = servicesOf(ctx);
  const fetch = services.fetch ?? ((url, init) => globalThis.fetch(url, init));
  return cloudClusterLogin({
    login,
    oidcToken: await jobOidcToken(ctx, fetch),
    env: ctx.env,
    variables: K8S_OIDC_VARS,
    fetch,
    now: () => (services.clock ?? systemClock).now(),
    registerSecret: (value, name) => ctx.redactor.addLiteral(value, name),
  });
}

async function resolveCiK8sClient(ctx: CliContext, login?: K8sCloudLogin): Promise<K8sClient> {
  const k8sServices = servicesOf(ctx).provision?.kubernetes;
  if (k8sServices?.client !== undefined) return k8sServices.client;
  const token = login === undefined ? undefined : await cloudLogin(ctx, login);
  const loaded = await loadK8sConnectionConfig({
    env: token === undefined ? ctx.env : { ...ctx.env, [K8S_ENV_TOKEN]: token() },
    ...(k8sServices?.config ?? {}),
  });
  if (loaded.auth.kind === "bearer") {
    ctx.redactor.addLiteral(loaded.auth.token, "OPSCREW_K8S_TOKEN");
  }
  // A release command may run longer than one token of EKS's lasts.
  const config =
    token === undefined ? loaded : { ...loaded, auth: { kind: "login" as const, token } };
  const transport = k8sServices?.transport ?? createK8sTransport(config);
  return createK8sClient(transport, { redactor: ctx.redactor });
}

interface CheckFlags {
  namespace: string;
  app: string;
  env: string;
  database: string[];
  out?: string;
  login?: K8sCloudLogin;
}

const loginOption = () =>
  new Option(
    "--login <cloud>",
    "Log in to the managed cluster with the CI job's own OIDC token",
  ).choices([...K8S_CLOUD_LOGINS]);

/**
 * `opscrew k8s check`: what the scheduled check's job reads of an app in the user's cluster, only
 * reading. It writes the problems to `--out` for check.mjs, which reports them, and prints them.
 */
function registerCheck(k8s: Command, ctx: CliContext): void {
  k8s
    .command("check")
    .description(
      "Read whether an app's pods and databases are ready and its scheduled jobs' last runs succeeded (used by OpsCrew's scheduled check)",
    )
    .requiredOption("--namespace <namespace>", "The app's namespace")
    .requiredOption("--app <name>", "Application name")
    .requiredOption("--env <environment>", "Environment name")
    .option(
      "--database <name>",
      "A database that must run in the namespace; give it once for each",
      collect,
      [],
    )
    .option("--out <file>", "Write what was found to this file, as JSON")
    .addOption(loginOption())
    .action(async (flags: CheckFlags) => {
      const client = await resolveCiK8sClient(ctx, flags.login);
      const health = await readKubernetesHealth(
        client,
        {
          namespace: flags.namespace,
          app: flags.app,
          environment: flags.env,
          databases: flags.database,
        },
        servicesOf(ctx).provision?.kubernetes?.wait,
      );
      const lines = [...health.problems, ...health.facts].map((l) => ctx.redactor.redact(l));
      for (const line of lines) ctx.stdout(`${line}\n`);
      if (flags.out !== undefined) {
        const problems = health.problems.map((line) => ctx.redactor.redact(line));
        await writeFileAtomic(
          path.resolve(ctx.cwd, flags.out),
          `${JSON.stringify({ version: 1, problems })}\n`,
        );
      }
    });
}

/**
 * `opscrew k8s ci-deploy` (ADR 0046, FR-11110, B2):
 * Runs inside GitHub Actions / GitLab CI with namespace-scoped credentials (OIDC or SA token):
 * 1. Re-verifies single-namespace RBAC, absence of Argo CD / Flux markers, that OpsCrew made
 *    the workloads for this app and environment, and that no restore holds the app.
 * 2. Reads the currently deployed image digest for `previous_image=...` output.
 * 3. In `deploy` mode with `--snapshot-job`, takes the snapshot of the databases first, unless the
 *    image stays the same or is the app's first. One that fails stops the deploy.
 * 4. In `deploy` mode with `--release-job`, runs the release `Job` to completion BEFORE touching
 *    any Deployment or CronJob (skipped in `rollback` mode).
 * 5. Updates ONLY `containers[].image` via SSA (`fieldManager=opscrew-ci&force=true`), never
 *    pruning resources and never overwriting `fieldManager=opscrew`-owned fields.
 * 6. On the first deploy, starts the cron jobs OpsCrew created suspended until an image exists.
 */
export function register(program: Command, ctx: CliContext): void {
  const k8s = program
    .command("k8s")
    .description("Kubernetes cluster deployment helpers (used by OpsCrew CI workflows)");
  registerCheck(k8s, ctx);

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
    .option(
      "--snapshot-job <path>",
      "Path to rendered snapshot-job.yaml: the snapshot before the release (deploy mode only; skipped for the first image and an unchanged one)",
    )
    .addOption(loginOption())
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
      let client = await resolveCiK8sClient(ctx, flags.login);
      const wait = servicesOf(ctx).provision?.kubernetes?.wait;

      const owner = { app: flags.app, environment: flags.env };

      // 1. Re-verify single-namespace RBAC, GitOps absence, whose workloads these are and that no
      //    restore holds the app before any mutation, the release command's too.
      await assertNamespaceRbac(client, flags.namespace);
      await assertNoGitOps(client, flags.namespace);
      await assertOwnResources(client, flags.namespace, owner, workloads);
      await assertNotHeld(client, flags.namespace, owner, "nothing was deployed");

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
        // Before the first deploy the app has no image to roll back to.
        if (liveContainer?.image !== undefined && !isPlaceholderImageDigest(liveContainer.image)) {
          previousImage = liveContainer.image;
        }
      }

      // Each Job may use up most of the login's hour, and the rollouts wait for the new pods. The job
      // can still log in: GitHub gives a new token, and GitLab's lasts as long as the job may.
      const relogin = async () => {
        if (flags.login !== undefined) client = await resolveCiK8sClient(ctx, flags.login);
      };

      // 3. In deploy mode, the snapshot before anything changes.
      if (flags.mode === "deploy" && flags.snapshotJob !== undefined) {
        const taken = await snapshotBeforeClusterRelease(client, {
          namespace: flags.namespace,
          job: await readJobManifest(ctx.cwd, flags.snapshotJob, flags.namespace, "snapshot Job"),
          image,
          previous: previousImage === "" ? undefined : previousImage,
          again: "deploy again",
          say: (line) => ctx.stdout(ctx.redactor.redact(`${line}\n`)),
          wait,
        });
        if (taken !== undefined) {
          ctx.stdout(ctx.redactor.redact(`${taken}\n`));
          await relogin();
        }
      }

      // 4. In deploy mode, run the release Job to completion before patching workloads.
      if (flags.mode === "deploy" && flags.releaseJob !== undefined) {
        const jobManifest = await loadReleaseJobManifest(
          ctx.cwd,
          flags.releaseJob,
          flags.namespace,
          image,
        );
        // A restore may have begun while the snapshot was taken, or while this waited for its turn.
        await assertNotHeld(client, flags.namespace, owner, "nothing was deployed");
        const jobResult = await runReleaseJob(client, flags.namespace, jobManifest, wait);
        ctx.stdout(
          ctx.redactor.redact(
            `Release Job ${jobResult.jobName} completed in ${jobResult.durationMs}ms.\n`,
          ),
        );
        await relogin();
      }

      // A restore may have begun while the Jobs ran.
      await assertNotHeld(client, flags.namespace, owner, "the app's pods were not changed");

      // 5. Patch ONLY containers[].image for each listed workload via fieldManager=opscrew-ci.
      for (const workload of workloads) {
        await applyCiImageUpdate(client, {
          namespace: flags.namespace,
          owner,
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

      // 6. After the app's first image, start the cron jobs that call the app.
      const started = await startWaitingCronJobs(client, {
        namespace: flags.namespace,
        ...owner,
      });
      for (const name of started) ctx.stdout(`Started the schedule of CronJob/${name}.\n`);

      // Machine-readable line parsed by GitHub Actions / GitLab CI for rollback metadata.
      ctx.stdout(ctx.redactor.redact(`previous_image=${previousImage}\n`));
    });
}
