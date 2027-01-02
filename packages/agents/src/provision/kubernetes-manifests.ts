import { join } from "node:path";
import {
  databaseImage,
  K8S_VOLUME_CLAIM,
  K8sApiError,
  type K8sClient,
  type K8sResource,
  OPSCREW_READY_IMAGE_ANNOTATION,
  OPSCREW_SECRET_HASH_ANNOTATION,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import { dockerfileUser } from "@opscrew/detect";
import {
  isPlaceholderImageDigest,
  k8sDatabaseFile,
  k8sDatabaseName,
  keptServiceImage,
  kubernetesTarget,
  type RenderedFile,
  type RenderedKubernetesBundle,
  renderKubernetesManifests,
  sameMajorImage,
  serviceImageRef,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases, type PlanService } from "@opscrew/plan-schema";
import { parse } from "yaml";
import type { PhaseDeps } from "../context";
import { renderKubernetesBootstrapFile } from "../design/kubernetes";
import {
  type KubernetesServices,
  liveAppDeployment,
  releaseRunIdFromImage,
  resolveKubernetesImage,
} from "./kubernetes-client";

/** The app's workloads as OpsCrew renders them for its image and user. */
export interface AppManifests {
  /** The app's image, or the placeholder of {@link awaitingFirstImage}. */
  readonly image: string;
  /** No image of the app exists yet: its pods wait for the deploy workflow's first run. */
  readonly awaitingFirstImage: boolean;
  readonly bundle: RenderedKubernetesBundle;
  /** Every committed file, `bootstrap-rbac.yaml` too, as {@link asCommitted} leaves them. */
  readonly files: readonly RenderedFile[];
  /** The app's Deployment in the cluster, when it has one. */
  readonly live: K8sResource | undefined;
  readonly warnings: readonly string[];
  /** Those of the databases' images a committed file names and the cluster doesn't get. */
  readonly imageWarnings: readonly string[];
  /** The image of each database there, and of every job beside it, by the database's name. */
  readonly databaseImages: Readonly<Record<string, string>>;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

const podTemplate = (live: K8sResource | undefined) => record(record(live?.spec)?.template);

/** The `opscrew.dev/secret-hash` a Deployment's pods have, which only provision and rotate change. */
export function liveSecretHash(live: K8sResource | undefined): string | undefined {
  const annotations = record(record(podTemplate(live)?.metadata)?.annotations);
  const hash = annotations?.[OPSCREW_SECRET_HASH_ANNOTATION];
  return typeof hash === "string" ? hash : undefined;
}

/** The user id a Deployment's pods run as. */
function liveUser(live: K8sResource | undefined): number | undefined {
  const user = record(record(podTemplate(live)?.spec)?.securityContext)?.runAsUser;
  return typeof user === "number" ? user : undefined;
}

/**
 * The user id the app's own Dockerfile runs it as. A cluster's pods must not run as root, and
 * Kubernetes can check that only by the number: root and a name whose number the Dockerfile
 * doesn't say are refused before any change, since the pods would never start. Without `USER` the
 * base image decides, which OpsCrew can't see: a warning says what to do.
 */
export async function dockerfileUid(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<{ uid?: number; warning?: string }> {
  const builder = plan.app.build?.builder;
  if (builder === "buildpacks" || builder === "railpack") return {};
  const path = join(plan.app.buildContext, plan.app.dockerfile).replace(/\\/g, "/");
  const text = await readTextIfExists(join(deps.paths.root, path));
  if (text === undefined) return {};
  const user = dockerfileUser(text);
  if (user === undefined) {
    return {
      warning: `${path} has no USER line OpsCrew can read, so the app runs as its base image's user. If that is root, or a user given by name, Kubernetes refuses to start its pods: add a line with a number, such as USER 10001.`,
    };
  }
  if (user.uid !== undefined && user.uid !== 0) return { uid: user.uid };
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    user.uid === 0
      ? `${path} runs the app as root, which OpsCrew doesn't allow in a cluster. Nothing was changed.`
      : `${path} runs the app as ${user.user}, but Kubernetes needs that user's number to check that it isn't root. Nothing was changed.`,
    {
      hint: "Give the user by its number in the Dockerfile's last USER line, for example USER 10001 (`docker run --rm <image> id -u` shows an existing one), commit it, then run the command again.",
    },
  );
}

/**
 * A manifest without the parts each release changes: the app image's digest, the Job's run, and the
 * cron jobs' wait for the first image, which the first deploy ends.
 */
function withoutRelease(content: string, repository: string): string {
  return content
    .replace(/\r\n/g, "\n")
    .replaceAll(/([^\s"']+)@sha256:[0-9a-f]{64}/g, (whole, name: string) =>
      name === repository ? `${name}@` : whole,
    )
    .replace(/^( {2}name: \S+)-[0-9a-f]{12}$/m, "$1")
    .replace(/^ {2}suspend: true\n/gm, "");
}

/**
 * `files` as the repository keeps them: one that differs from the committed file only in the app's
 * image stays as it is. The deploy workflow puts each new image into the cluster, never into Git.
 */
export async function asCommitted(
  deps: Pick<PhaseDeps, "paths">,
  files: readonly RenderedFile[],
  image: string,
): Promise<RenderedFile[]> {
  const repository = image.slice(0, image.indexOf("@"));
  return Promise.all(
    files.map(async (file) => {
      const onDisk = await readTextIfExists(join(deps.paths.root, file.path));
      return onDisk !== undefined &&
        withoutRelease(onDisk, repository) === withoutRelease(file.content, repository)
        ? { ...file, content: onDisk }
        : file;
    }),
  );
}

/** The database's StatefulSet in the cluster; undefined without one, or for a login that may not see it. */
export async function liveDatabase(
  client: K8sClient,
  plan: DeployPlan,
  service: PlanService,
): Promise<K8sResource | undefined> {
  const ref = { apiVersion: "apps/v1", kind: "StatefulSet", name: k8sDatabaseName(plan, service) };
  return client.getResource(kubernetesTarget(plan).namespace, ref).catch((error: unknown) => {
    // Rights from before the plan had a database don't show one: then OpsCrew made none.
    if (error instanceof K8sApiError && error.status === 403) return undefined;
    throw error;
  });
}

/** The image each of the plan's databases runs now, for a job beside it: its tools must fit the server. */
export async function runningDatabaseImages(
  client: K8sClient,
  plan: DeployPlan,
): Promise<Record<string, string>> {
  const images: Record<string, string> = {};
  for (const service of kubernetesDatabases(plan)) {
    const live = await liveDatabase(client, plan, service);
    const image = live === undefined ? undefined : databaseImage(live);
    if (image !== undefined) images[service.name] = image;
  }
  return images;
}

/**
 * The image of each database in the namespace, by 124's rules ({@link keptServiceImage}): a newer one
 * in the committed manifest takes the place of OpsCrew's, and the one the cluster runs stays when it
 * is newer than both, or of another major version. `warnings` name a committed image that is left out.
 * One the database never became ready with doesn't stay, or taking a broken change back would keep it:
 * the last one it was ready with counts then. Another major version may have changed the data once it
 * ran, so that one stays unless it never did.
 */
async function databaseImages(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  client: K8sClient,
): Promise<{ images: Record<string, string>; warnings: string[] }> {
  const images: Record<string, string> = {};
  const warnings: string[] = [];
  for (const service of kubernetesDatabases(plan)) {
    const path = k8sDatabaseFile(plan, service, "StatefulSet");
    const text = await readTextIfExists(join(deps.paths.root, path));
    const committed = text === undefined ? undefined : imageIn(text);
    const ours = serviceImageRef(service);
    const wanted = committed === undefined ? ours : keptServiceImage(committed, ours);
    const live = await liveDatabase(client, plan, service);
    const running = live === undefined ? undefined : databaseImage(live);
    let image = wanted;
    if (live !== undefined && running !== undefined) {
      const { readyWith, state } = await imageUse(client, kubernetesTarget(plan).namespace, live);
      const before = readyWith === undefined ? wanted : keptServiceImage(readyWith, wanted);
      const back = state === "unused" || (state === "ran" && sameMajorImage(running, before));
      image = back ? before : keptServiceImage(running, wanted);
    }
    images[service.name] = image;
    // The file keeps what the user wrote there, so nothing else would say that it isn't used.
    if (
      committed !== undefined &&
      committed !== image &&
      keptServiceImage(committed, image) === committed
    ) {
      warnings.push(
        `${path} names ${committed} for ${service.name}, but the cluster runs ${image}, which stays: OpsCrew never changes a database's major version by itself, nor takes a build it can't compare. Write ${image} there, so the file says what runs.`,
      );
    }
  }
  return { images, warnings };
}

/**
 * How far a database got with the image of `set`: `ready`, `ran` (it may have, without ever being
 * ready) or `unused` (its container never started). `readyWith`: the last one it was ready with.
 * Kubernetes tells the version before a change only while there was one: of a new StatefulSet both
 * revisions are the same, ready or not.
 */
async function imageUse(
  client: K8sClient,
  namespace: string,
  set: K8sResource,
): Promise<{ readyWith?: string; state: "ready" | "ran" | "unused" }> {
  const { name } = set.metadata;
  const status = (set.status ?? {}) as Record<string, unknown>;
  const { currentRevision, updateRevision, readyReplicas } = status;
  const volume = await client.getResource(namespace, { ...K8S_VOLUME_CLAIM, name });
  const readyWith = volume?.metadata.annotations?.[OPSCREW_READY_IMAGE_ANNOTATION];
  const known = readyWith === undefined ? {} : { readyWith };
  const first = currentRevision === updateRevision;
  if (first && (Number(readyReplicas ?? 0) > 0 || readyWith === databaseImage(set))) {
    return { ...known, state: "ready" };
  }
  const pod = await client.getResource(namespace, {
    apiVersion: "v1",
    kind: "Pod",
    name: `${name}-0`,
  });
  const { phase, containerStatuses = [] } = (pod?.status ?? {}) as {
    phase?: string;
    containerStatuses?: { restartCount?: number }[];
  };
  const unused =
    phase === "Pending" &&
    pod?.metadata.labels?.["controller-revision-hash"] === updateRevision &&
    containerStatuses.every(({ restartCount = 0 }) => restartCount === 0);
  return { ...known, state: unused ? "unused" : "ran" };
}

/** The image in a StatefulSet's file; undefined when it can't be read. */
function imageIn(text: string): string | undefined {
  try {
    return databaseImage(parse(text) as K8sResource);
  } catch {
    return undefined;
  }
}

/**
 * Renders the app's workloads for the image {@link resolveKubernetesImage} finds. `user`:
 * `dockerfile` takes the user from the app's Dockerfile and refuses one its pods couldn't start
 * with; `running` keeps the user the cluster's pods have, for a command that doesn't deploy the
 * code in this folder.
 */
export async function renderAppManifests(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    client: K8sClient;
    services?: KubernetesServices | undefined;
    image?: string | undefined;
    user: "dockerfile" | "running";
    /** Leaves the databases in the namespace, and their snapshots, out. */
    appOnly?: true;
  },
): Promise<AppManifests> {
  const { client, services } = input;
  const own = input.user === "dockerfile" ? await dockerfileUid(deps, plan) : undefined;
  const live = await liveAppDeployment(client, plan);
  const image = await resolveKubernetesImage(deps, plan, {
    ...(input.image !== undefined && { image: input.image }),
    ...(services !== undefined && { services }),
    live,
  });
  const awaitingFirstImage = isPlaceholderImageDigest(image);
  const runAsUser = own === undefined ? liveUser(live) : own.uid;
  const databases = input.appOnly === true ? undefined : await databaseImages(deps, plan, client);
  const bundle = renderKubernetesManifests(plan, {
    image,
    ...(databases !== undefined && { databaseImages: databases.images }),
    releaseRunId: releaseRunIdFromImage(image),
    ...(awaitingFirstImage && { awaitingFirstImage: true }),
    ...(runAsUser !== undefined && { runAsUser }),
    ...(input.appOnly === true && { appOnly: true }),
  });
  const files = await asCommitted(
    deps,
    [...bundle.files, renderKubernetesBootstrapFile(plan)],
    image,
  );
  // Defense-in-depth: a hash made from secrets never goes to Git.
  const leaks = files.find((file) => file.content.includes(OPSCREW_SECRET_HASH_ANNOTATION));
  if (leaks !== undefined) {
    throw new OpsCrewError(
      "INTERNAL",
      `Refusing to write ${leaks.path}: committed Kubernetes manifests must omit ${OPSCREW_SECRET_HASH_ANNOTATION}.`,
    );
  }
  return {
    image,
    awaitingFirstImage,
    bundle,
    files,
    live,
    imageWarnings: databases?.warnings ?? [],
    databaseImages: databases?.images ?? {},
    warnings: [
      ...bundle.warnings,
      ...(databases?.warnings ?? []),
      ...(own?.warning === undefined ? [] : [own.warning]),
    ],
  };
}
