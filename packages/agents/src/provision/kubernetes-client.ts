import { randomBytes as nodeRandomBytes } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseGitHubRepo } from "@opscrew/connector-github";
import {
  createK8sClient,
  createK8sTransport,
  databaseImage,
  inspectTokenExpiry,
  type K8sClient,
  type K8sConnectionConfig,
  type K8sPlan,
  type K8sResource,
  type K8sTransport,
  type K8sWaitOptions,
  type LoadK8sConfigOptions,
  loadK8sConnectionConfig,
  type PlanK8sResult,
  parseK8sPlan,
  readWorkloadContainers,
  type TokenExpiryInfo,
} from "@opscrew/connector-kubernetes";
import {
  listText,
  OpsCrewError,
  PlantedRepositoryError,
  type ProjectPaths,
  plantedRefusal,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import {
  assertPinnedImageDigest,
  firstDeployImage,
  isPlaceholderImageDigest,
  type KeptServiceImage,
  k8sDatabaseFile,
  k8sDatabaseName,
  k8sWorkloadName,
  kubernetesTarget,
  PINNED_IMAGE_DIGEST_RE,
  PIPELINES,
  type ServiceImageChanges,
  serviceImageChanges,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases, snapshotOffsiteOf } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { kubernetesDatabaseLines } from "../design/kubernetes";
import { readKubernetesConnection } from "../kubernetes/record";
import { keptImageText, movedImageLines } from "../shared/files";
import { ensureSecretFile } from "../shared/secret-files";
import { drillScheduleNotes, scratchNotes } from "./kubernetes-drills";

/** Environment variable supplying a pinned container image digest for Kubernetes provision/drift. */
export const K8S_ENV_IMAGE = "OPSCREW_K8S_IMAGE";

/**
 * Injectable collaborators for Kubernetes target commands (`provision`, `status`, `logs`,
 * `drift`, `rollback`, `rotate`, `destroy`). Tests inject an offline fake `client` or
 * `transport`; production loads kubeconfig or `OPSCREW_K8S_*` environment variables.
 */
export interface KubernetesServices {
  /** Pre-built Kubernetes client override (offline tests). */
  client?: K8sClient;
  /** The connection behind an injected `client`, whose address and CA the workflow gets (tests). */
  connection?: K8sConnectionConfig;
  /** Override kubeconfig/env loader options (tests). */
  config?: LoadK8sConfigOptions;
  /** Override HTTPS transport (offline tests). */
  transport?: K8sTransport;
  /** Random bytes for local HMAC-SHA-256 value key (tests). */
  randomBytes?: (size: number) => Uint8Array;
  /** Wait/poll controls for release Jobs and Deployment rollouts (tests). */
  wait?: K8sWaitOptions;
  /** Pinned image digest (`<repo>@sha256:<64-hex>`) override. */
  image?: string;
  /** Optional Cloudflare Tunnel token override (when not supplied by external IaC outputs). */
  tunnelToken?: string;
}

/**
 * Strictly non-secret machine-local Kubernetes metadata persisted at
 * `.opscrew/kubernetes.<env>.json` (gitignored). Never stores tokens, keys, or secret values.
 */
export const KubernetesDeploymentRecordSchema = z.strictObject({
  clusterServer: z.string().min(1),
  clusterCaSha256: z.string().regex(/^[0-9a-f]{64}$/),
  namespace: z.string().min(1),
  contextName: z.string().min(1).optional(),
  lastDeployedDigest: z.string().min(1).optional(),
  previousDigests: z.array(z.string().min(1)).optional(),
  /** The Ingress controller's public address the domain's record points at. */
  ingressAddress: z.string().min(1).optional(),
  lastPlanHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  updatedAt: z.string().min(1),
});
export type KubernetesDeploymentRecord = z.infer<typeof KubernetesDeploymentRecordSchema>;

/** `~/.opscrew/projects/<id>/kubernetes-env.key` (0600): local HMAC key for secret fingerprints. */
export function k8sValueKeyFile(paths: Pick<ProjectPaths, "projectHomeDir">): string {
  return join(paths.projectHomeDir, "kubernetes-env.key");
}

/**
 * `.opscrew/kubernetes.<env>.json` (gitignored): non-secret cluster reference metadata.
 * NEVER stores tokens, client keys, or secret values.
 */
export function kubernetesRecordFile(
  paths: Pick<ProjectPaths, "stateDir" | "environment">,
): string {
  return join(paths.stateDir, `kubernetes.${paths.environment}.json`);
}

/** `.opscrew/plans/k8s-<hash>.json`: canonical saved `K8sPlan` (zero plaintext secrets). */
export function k8sPlanFile(paths: Pick<ProjectPaths, "files">, hash: string): string {
  return join(paths.files.plansDir, `k8s-${hash.toLowerCase()}.json`);
}

/**
 * Ensures the 32-byte local HMAC key in {@link k8sValueKeyFile} (mode 0600) used to compute keyed
 * HMAC-SHA-256 secret value fingerprints and `opscrew.dev/secret-hash` annotations.
 */
export async function ensureK8sValueKey(
  deps: Pick<PhaseDeps, "paths">,
  randomBytes: (size: number) => Uint8Array = nodeRandomBytes,
): Promise<Uint8Array> {
  const file = k8sValueKeyFile(deps.paths);
  const encoded = await ensureSecretFile(
    {
      file,
      valid: (text) => {
        const bytes = Buffer.from(text, "base64");
        return bytes.length === 32 && bytes.toString("base64") === text;
      },
      damaged: {
        message: `OpsCrew's Kubernetes value key (${file}) is damaged, so it cannot verify keyed secret fingerprints. Nothing was changed.`,
        hint: "Delete the damaged key file and run `opscrew provision` again to generate a fresh key and re-approve the Kubernetes plan.",
      },
    },
    () => Buffer.from(randomBytes(32)).toString("base64"),
  );
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

/** Reads `.opscrew/kubernetes.<env>.json` if present, validating its strict non-secret schema. */
export async function readKubernetesRecord(
  paths: Pick<ProjectPaths, "stateDir" | "environment">,
): Promise<KubernetesDeploymentRecord | undefined> {
  const file = kubernetesRecordFile(paths);
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The Kubernetes state record (${file}) is not valid JSON.`,
      {
        hint: "Delete the damaged file and run `opscrew provision` to record fresh cluster metadata.",
      },
    );
  }
  const parsed = KubernetesDeploymentRecordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The Kubernetes state record (${file}) is damaged or has unexpected fields.`,
      {
        hint: "Delete the damaged file and run `opscrew provision` to record fresh cluster metadata.",
      },
    );
  }
  return parsed.data;
}

/**
 * Atomically writes strictly non-secret metadata to `.opscrew/kubernetes.<env>.json`. One that says
 * nothing new keeps its time, so it changes no recovery copy.
 */
export async function writeKubernetesRecord(
  paths: Pick<ProjectPaths, "stateDir" | "environment">,
  record: KubernetesDeploymentRecord,
): Promise<void> {
  const validated = KubernetesDeploymentRecordSchema.parse(record);
  const before = await readKubernetesRecord(paths).catch(() => undefined);
  if (
    before !== undefined &&
    isDeepStrictEqual({ ...validated, updatedAt: before.updatedAt }, before)
  ) {
    return;
  }
  await writeFileAtomic(kubernetesRecordFile(paths), `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
}

/** Saves a canonical `K8sPlan` (zero plaintext secrets) under `.opscrew/plans/k8s-<hash>.json`. */
export async function saveK8sPlan(
  paths: Pick<ProjectPaths, "files">,
  plan: K8sPlan,
  hash: string,
): Promise<string> {
  const file = k8sPlanFile(paths, hash);
  await writeFileAtomic(file, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** Reads a previously saved `K8sPlan` by its SHA-256 hash, or returns `undefined`. */
export async function readSavedK8sPlan(
  paths: Pick<ProjectPaths, "files">,
  hash: string,
): Promise<K8sPlan | undefined> {
  const text = await readTextIfExists(k8sPlanFile(paths, hash));
  if (text === undefined) return undefined;
  return parseK8sPlan(JSON.parse(text));
}

/** Resolved Kubernetes client plus non-secret connection metadata. */
export interface ResolvedK8sClient {
  readonly client: K8sClient;
  /** The address, CA and login behind `client`; absent only for one a test injects. */
  readonly connection?: K8sConnectionConfig;
  readonly contextName?: string;
  readonly tokenExpiry?: TokenExpiryInfo;
}

/**
 * Extracts a deterministic 12-character hex suffix from a pinned image digest
 * (`<repo>@sha256:<64-hex>`) for naming immutable `batch/v1` release Jobs (B3); zeros before the
 * app's first image exists.
 */
export function releaseRunIdFromImage(image: string): string {
  const pinned = isPlaceholderImageDigest(image) ? image : assertPinnedImageDigest(image);
  const idx = pinned.indexOf("@sha256:");
  return pinned.slice(idx + 8, idx + 20);
}

/** Parses owner/repo coordinates from a generic git remote URL (GitHub, GitLab, SSH, HTTPS). */
function parseGenericGitRemote(remote: string): { owner: string; repo: string } | undefined {
  const github = parseGitHubRepo(remote);
  if (github !== undefined) return github;
  const trimmed = remote.trim().replace(/\.git$/i, "");
  // SSH form: git@gitlab.com:owner/repo (a group may hold others) or ssh://git@host/owner/repo
  const scp = /^[^@\s]+@[^:/\s]+:([^\s:]+)\/([^/\s]+)$/.exec(trimmed);
  if (scp?.[1] && scp[2]) return { owner: scp[1], repo: scp[2] };
  try {
    const parsed = new URL(trimmed);
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    if (segments.length >= 2) {
      const repo = segments[segments.length - 1];
      const owner = segments.slice(0, -1).join("/");
      if (owner && repo) return { owner, repo };
    }
  } catch {
    // Ignore non-URL strings.
  }
  return undefined;
}

/** The repository's `{ owner, repo }` from the local git `origin` remote, never a made-up one (B1). */
async function repositoryFromRemote(
  deps: Pick<PhaseDeps, "paths" | "runner">,
): Promise<{ owner: string; repo: string }> {
  // Undefined without Git on this computer.
  const res = await deps.runner
    .run("git", ["remote", "get-url", "origin"], { cwd: deps.paths.root })
    .catch(() => undefined);
  const planted = plantedRefusal(res?.stderr ?? "");
  if (planted !== undefined) throw new PlantedRepositoryError(planted);
  const parsed = res?.exitCode === 0 ? parseGenericGitRemote(res.stdout) : undefined;
  if (parsed !== undefined) return parsed;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "Could not determine the repository's owner and name from the git origin remote, so OpsCrew doesn't know the image the deploy workflow will build.",
    {
      hint: "Configure a git `origin` remote or pass a full pinned image digest with `--image <registry>/<owner>/<repo>@sha256:<64-hex>`.",
    },
  );
}

/** The app's web (or primary) Deployment as the cluster has it, when it does. */
export async function liveAppDeployment(
  client: K8sClient,
  plan: Pick<DeployPlan, "app" | "target">,
): Promise<K8sResource | undefined> {
  return client.getResource(kubernetesTarget(plan).namespace, {
    apiVersion: "apps/v1",
    kind: "Deployment",
    name: k8sWorkloadName(plan.app.name, "web"),
  });
}

/** The image a Deployment's `web` container runs, when it is a real one. */
export function deployedImage(live: K8sResource | undefined): string | undefined {
  const image = readWorkloadContainers(live).find(({ name }) => name === "web")?.image;
  return image !== undefined &&
    PINNED_IMAGE_DIGEST_RE.test(image) &&
    !isPlaceholderImageDigest(image)
    ? image
    : undefined;
}

/**
 * The image OpsCrew renders the app's workloads with:
 * 1. The user's `--image`, else the injected `services.image`, else `OPSCREW_K8S_IMAGE`; an
 *    all-zero digest there is refused.
 * 2. The one the cluster runs, which the deploy workflow set last.
 * 3. The last one recorded in `.opscrew/kubernetes.<env>.json`.
 * 4. Before the app's first image exists, {@link firstDeployImage} of the image the workflow
 *    builds: the pods wait for it.
 */
export async function resolveKubernetesImage(
  deps: Pick<PhaseDeps, "env" | "paths" | "runner">,
  plan: DeployPlan,
  options: {
    image?: string;
    services?: KubernetesServices;
    /** The app's Deployment in the cluster ({@link liveAppDeployment}). */
    live?: K8sResource | undefined;
  } = {},
): Promise<string> {
  const candidates: Array<string | undefined> = [
    options.image?.trim() || undefined,
    options.services?.image?.trim() || undefined,
    deps.env[K8S_ENV_IMAGE]?.trim() || undefined,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined) return assertPinnedImageDigest(candidate);
  }
  const live = deployedImage(options.live);
  if (live !== undefined) return live;

  const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
  if (
    record?.lastDeployedDigest !== undefined &&
    PINNED_IMAGE_DIGEST_RE.test(record.lastDeployedDigest) &&
    !isPlaceholderImageDigest(record.lastDeployedDigest)
  ) {
    return record.lastDeployedDigest;
  }
  const repository = await repositoryFromRemote(deps);
  return firstDeployImage(PIPELINES[plan.cicd.provider].image(plan, repository));
}

/**
 * Connects to the Kubernetes API using either an injected test client, or kubeconfig /
 * `OPSCREW_K8S_*` environment variables. Registers bearer tokens with `deps.redactor`, warns
 * via `deps.reporter.warn` when a time-bounded ServiceAccount JWT is expired or expiring soon,
 * and refuses if the connected cluster server or CA fingerprint does not match the recorded
 * `.opscrew/kubernetes.<env>.json` cluster (L4).
 */
export async function resolveK8sClient(
  deps: Pick<PhaseDeps, "env" | "redactor" | "reporter" | "clock"> & {
    paths?: PhaseDeps["paths"];
  },
  plan: Pick<DeployPlan, "target">,
  services?: KubernetesServices,
): Promise<ResolvedK8sClient> {
  const target = kubernetesTarget(plan);
  let resolved: ResolvedK8sClient;
  if (services?.client !== undefined) {
    resolved = {
      client: services.client,
      ...(services.connection !== undefined && { connection: services.connection }),
    };
  } else {
    // The context the user named in the interview, never whichever one kubectl selects now.
    const context =
      deps.paths === undefined ? undefined : (await readKubernetesConnection(deps.paths))?.context;
    const config = await loadK8sConnectionConfig({
      env: deps.env,
      ...(context === undefined ? {} : { context }),
      ...(services?.config ?? {}),
    });
    let tokenExpiry: TokenExpiryInfo | undefined;
    if (config.auth.kind === "bearer") {
      deps.redactor.addLiteral(config.auth.token, "OPSCREW_K8S_TOKEN");
      tokenExpiry = inspectTokenExpiry(config.auth.token, {
        now: deps.clock.now(),
        namespace: target.namespace,
      });
      if (tokenExpiry.warning !== undefined) {
        deps.reporter.warn(deps.redactor.redact(tokenExpiry.warning));
      }
    }
    const transport = services?.transport ?? createK8sTransport(config);
    const client = createK8sClient(transport, { redactor: deps.redactor });
    resolved = {
      client,
      connection: config,
      ...(config.contextName !== undefined && { contextName: config.contextName }),
      ...(tokenExpiry !== undefined && { tokenExpiry }),
    };
  }

  // L4: Verify connected clusterServer and clusterCaSha256 match .opscrew/kubernetes.<env>.json.
  if (deps.paths !== undefined) {
    const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
    if (
      record !== undefined &&
      (record.clusterServer !== resolved.client.clusterServer ||
        record.clusterCaSha256 !== resolved.client.clusterCaSha256)
    ) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Connected Kubernetes cluster (${resolved.client.clusterServer}, CA ${resolved.client.clusterCaSha256.slice(0, 12)}) does not match the recorded cluster in .opscrew/kubernetes.${deps.paths.environment}.json (${record.clusterServer}, CA ${record.clusterCaSha256.slice(0, 12)}). Nothing was changed.`,
        {
          hint: `Switch back to the recorded kubeconfig context or OPSCREW_K8S_SERVER/OPSCREW_K8S_CA_DATA. If you intentionally moved to a new cluster, delete .opscrew/kubernetes.${deps.paths.environment}.json and re-provision.`,
        },
      );
    }
  }

  return resolved;
}

/** The size a volume's claim asks for. */
const claimSize = (claim: K8sResource | undefined) =>
  (claim?.spec as { resources?: { requests?: { storage?: string } } } | undefined)?.resources
    ?.requests?.storage;

/** What stays of databases whose objects go, by name, and what it holds. */
export const keptText = (kept: PlanK8sResult["kept"]): string =>
  `${listText(kept.map(({ kind, name }) => `${kind}/${name}`))}. The volume has the database's data and the Secret its passwords.`;

/** That a volume may also hold the data a restore set aside; empty when none does. */
export const setAsideText = (setAside: PlanK8sResult["setAside"]): string[] =>
  setAside.map(
    ({ volume, data }) =>
      `The volume "${volume}" may also hold the data from before a restore that didn't end, as "${data}".`,
  );

/**
 * What a plan does to the images of the databases in the namespace: each one that moves with both
 * versions, and each one that stays on an image OpsCrew doesn't know (124's rules).
 */
export function databaseImageChanges(
  diffs: PlanK8sResult["diffs"],
  plan: DeployPlan,
): ServiceImageChanges {
  const before: Record<string, string> = {};
  const after: Record<string, string> = {};
  for (const service of kubernetesDatabases(plan)) {
    const name = k8sDatabaseName(plan, service);
    const diff = diffs.find(({ ref }) => ref.kind === "StatefulSet" && ref.name === name);
    const [was, is] = [diff?.before, diff?.after].map((set) => set && databaseImage(set));
    if (was !== undefined) before[service.name] = was;
    if (is !== undefined) after[service.name] = is;
  }
  return serviceImageChanges(before, after);
}

/** That a database stays on an image OpsCrew doesn't know, and how to take it further by hand. */
export const keptDatabaseImageText = (kept: KeptServiceImage, plan: DeployPlan): string =>
  keptImageText(
    kept,
    "in your cluster",
    `write ${kept.ours} into ${k8sDatabaseFile(plan, { name: kept.service }, "StatefulSet")} and run \`kubectl set image statefulset/${k8sDatabaseName(plan, { name: kept.service })} '*=${kept.ours}' -n ${kubernetesTarget(plan).namespace}\``,
  );

/**
 * What a plan means for the databases in the namespace (D3, D10, FR-12505): each one's volume, a
 * restart, a bigger volume, and what stays though the plan dropped it.
 */
function databaseNotes(planResult: PlanK8sResult, plan: DeployPlan): string[] {
  const { diffs, kept } = planResult;
  const databases = kubernetesDatabases(plan);
  const images = databaseImageChanges(diffs, plan);
  const notes = [
    ...movedImageLines(images.moved, "when this plan is applied"),
    ...images.kept.map((kept) => keptDatabaseImageText(kept, plan)),
  ];
  for (const service of databases) {
    const name = k8sDatabaseName(plan, service);
    const of = (kind: string) =>
      diffs.find(
        ({ ref, change }) => ref.kind === kind && ref.name === name && change === "update",
      );
    if (
      !images.moved.some((moved) => moved.service === service.name) &&
      of("StatefulSet")?.changedPaths.some((path) => path.startsWith("spec.template"))
    ) {
      notes.push(
        `This restarts the database ${service.name}: the app can't reach it until it runs again, usually within a minute. Its data stays.`,
      );
    }
    if (planResult.plan.newVolumes?.includes(name) === true) {
      notes.push(`The volume of ${service.name} is new: the database starts empty.`);
    }
    const claim = of("PersistentVolumeClaim");
    const [before, after] = [claimSize(claim?.before), claimSize(claim?.after)];
    if (before !== undefined && after !== undefined && before !== after) {
      notes.push(
        `The volume of ${service.name} grows from ${before} to ${after}. It can't shrink again.`,
      );
    }
  }
  if (databases.length > 0 && planResult.plan.action === "apply") {
    const offsite = snapshotOffsiteOf(plan);
    notes.push(
      ...kubernetesDatabaseLines(kubernetesTarget(plan), databases, plan.snapshots),
      ...drillScheduleNotes(plan, planResult.plan),
      `The deploy pipeline's login can change the database and delete its volume, as OpsCrew's own can. Whoever takes the pipeline over can delete the data${offsite === undefined ? "" : `, and its copies too, since the key of their place is in the namespace${offsite.provider === "s3" ? ": turn on versioning in your bucket" : ""}`}.`,
    );
  }
  if (databases.length === 0 || planResult.plan.action !== "apply") {
    notes.push(...scratchNotes(planResult.plan));
  }
  if (kept.length > 0) {
    notes.push(
      `Stays${planResult.plan.action === "destroy" ? "" : ", though the plan has no place for it"}: ${keptText(kept)}`,
      ...setAsideText(planResult.setAside),
    );
  }
  return notes;
}

/** Formats a plain-English summary of a {@link PlanK8sResult} (zero secret values). */
export function describeK8sPlan(planResult: PlanK8sResult, plan: DeployPlan): string {
  const target = kubernetesTarget(plan);
  const lines: string[] = [
    `Kubernetes ${planResult.plan.action} plan for ${plan.app.name} (namespace "${target.namespace}", cluster ${planResult.plan.clusterServer}):`,
  ];

  const symbols: Record<PlanK8sResult["diffs"][number]["change"], string> = {
    create: "+",
    update: "~",
    unchanged: "=",
    delete: "-",
    "reclaim-image": "↺",
  };

  const meaningful = planResult.diffs.filter((d) => d.change !== "unchanged");
  if (meaningful.length === 0) {
    lines.push("  (no manifest changes)");
  } else {
    for (const diff of meaningful) {
      const sym = symbols[diff.change];
      const detail =
        diff.changedPaths.length > 0 && diff.change !== "create" && diff.change !== "delete"
          ? ` (${diff.changedPaths.slice(0, 6).join(", ")}${diff.changedPaths.length > 6 ? ", …" : ""})`
          : "";
      lines.push(`  ${sym} ${diff.ref.kind}/${diff.ref.name}${detail}`);
    }
  }

  if (planResult.plan.releaseJob !== undefined) {
    lines.push(
      `  ▶ Release Job: ${planResult.plan.releaseJob.metadata.name} (runs to completion before patching Deployments/CronJobs)`,
    );
  }

  if (planResult.plan.secrets.length > 0) {
    const summary = planResult.plan.secrets
      .map((s) => `${s.name} (${s.keys.length} key${s.keys.length === 1 ? "" : "s"})`)
      .join(", ");
    lines.push(`  Secrets (keyed fingerprints only, sent in memory over TLS): ${summary}`);
  }

  if (planResult.preservedCiImages.length > 0) {
    for (const preserved of planResult.preservedCiImages) {
      lines.push(
        `  Preserving opscrew-ci image on ${preserved.ref.kind}/${preserved.ref.name} (container "${preserved.containerName}")`,
      );
    }
  }

  for (const note of databaseNotes(planResult, plan)) lines.push(`  ${note}`);

  if (planResult.warnings.length > 0) {
    for (const warning of planResult.warnings) {
      lines.push(`  Warning: ${warning}`);
    }
  }

  lines.push(`Plan hash: ${planResult.hash}`);
  return lines.join("\n");
}
