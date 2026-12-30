import { join } from "node:path";
import {
  type K8sClient,
  type K8sResource,
  OPSCREW_SECRET_HASH_ANNOTATION,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import { dockerfileUser } from "@opscrew/detect";
import {
  isPlaceholderImageDigest,
  type RenderedFile,
  type RenderedKubernetesBundle,
  renderKubernetesManifests,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { renderKubernetesBootstrapFile } from "../design/kubernetes";
import {
  type KubernetesServices,
  liveAppDeployment,
  releaseRunIdFromImage,
  resolveKubernetesImage,
  resolveKubernetesRepoCoords,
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
  const github = await resolveKubernetesRepoCoords(deps, plan, services, image);
  const runAsUser = own === undefined ? liveUser(live) : own.uid;
  const separateLogin = Object.keys(services?.releaseDbSecrets ?? {}).length > 0;
  const bundle = renderKubernetesManifests(
    plan,
    { github },
    {
      image,
      releaseRunId: releaseRunIdFromImage(image),
      ...(awaitingFirstImage && { awaitingFirstImage: true }),
      ...(runAsUser !== undefined && { runAsUser }),
      ...(separateLogin && { separateReleaseDbLogin: true }),
    },
  );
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
    warnings: [...bundle.warnings, ...(own?.warning === undefined ? [] : [own.warning])],
  };
}
