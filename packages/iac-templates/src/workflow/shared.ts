// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
import { posix } from "node:path";
import { APP_MARKERS, moveWaitingTest, OpsCrewError } from "@opscrew/core";
import {
  APP_SERVER,
  canaryEnabled,
  cleanStorageDir,
  companionsOf,
  type DeployPlan,
  deploySecretNameOf,
  githubEnvironmentFor,
  onGitHub,
  postgresLogins,
  postgresPooler,
  releasedByUser,
  requireWebProcess,
  secretsOnServer,
  storageVolumeKey,
  storageVolumesOf,
  targetArch,
} from "@opscrew/plan-schema";
import { appRoot } from "../app-root";
import { ACTIONS, type PinArch } from "../pins";
import { usesCloudflare } from "../predicates";
import { shellQuote } from "../runtime/services";
import { type AppEnvironment, artefactsFolder, recoveryCopyPath } from "../runtime-dir";
import { isOwnSwarmPlan } from "../swarm/own";
import { homeMode } from "../tunnel";
import type { RenderContext } from "../types";
import { PIPELINE_FACTS } from "./git-host-facts";

/**
 * Shell pattern for a GHCR image pinned by digest, `ghcr.io/<owner>/<repo>[/<key>]@sha256:<hex>`.
 */
export const DIGEST_REF_PATTERN = "^ghcr\\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$";

/**
 * What a workflow appends to `ghcr.io/<owner>/<repo>`, which it lower-cases in shell
 * (`${GITHUB_REPOSITORY,,}`), for the app's image as plan-schema's `ghcrImageFor` names it:
 * `/<key>` for a further app (a key is lower case), nothing for the repository's first app.
 */
export function imageSubpath(plan: Pick<AppEnvironment, "app">): string {
  return plan.app.key === undefined ? "" : `/${plan.app.key}`;
}

/** Names of the GitHub Actions secrets the workflow reads. `opscrew provision` sets them. */
export const DEPLOY_SECRETS = {
  host: "OPSCREW_HOST",
  sshKey: "OPSCREW_SSH_PRIVATE_KEY",
  knownHosts: "OPSCREW_SSH_KNOWN_HOSTS",
  appEnv: "OPSCREW_APP_ENV",
  /** `db.env`, the env file of the Postgres service `db`: {@link serviceEnvSecret}`("db")`. */
  dbEnv: "OPSCREW_SERVICE_DB_ENV",
  /** Non-secret build values (`NAME=value` lines): build arguments, baked into the image. */
  buildEnv: "OPSCREW_BUILD_ENV",
  /** Secret build values (`NAME=value` lines): BuildKit secret mounts only, never build arguments. */
  buildSecrets: "OPSCREW_BUILD_SECRETS",
  /**
   * With origin TLS: the app's Cloudflare origin certificate (PEM), then its private key (PEM),
   * which the deploy writes to `/srv/edge/tls/<app>/origin.pem` and `origin.key`.
   */
  originTls: "OPSCREW_ORIGIN_TLS",
  /**
   * With a `shared-header` edge (Bunny.net, Gcore): 1 or 2 lines of 64 lower-case hex characters
   * (current, and previous during rotation) written to `/srv/edge/tls/<app>/origin-token.<ext>`.
   */
  edgeOriginToken: "OPSCREW_EDGE_ORIGIN_TOKEN",
  /**
   * With opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): `<username>:<bcrypt-hash>`
   * written to `/srv/edge/tls/<app>/basic-auth.<ext>` (mode 0600, never committed to git).
   */
  basicAuth: "OPSCREW_BASIC_AUTH",
  /**
   * With AWS `ec2-compose` behind CloudFront using Cloudflare DNS-01 (T3415): zone-scoped
   * `Zone:DNS:Edit` token written to `/srv/edge/tls/cloudflare-dns.env` (mode 0600, never in HCL/state).
   */
  cloudflareDnsToken: "OPSCREW_CLOUDFLARE_DNS_TOKEN",
} as const;

/**
 * The GitHub Actions secret that holds `<service>.env`, the env file a catalog service with
 * secrets reads on a server (`OPSCREW_SERVICE_MAIN_DB_ENV` for `main-db`). `opscrew provision`
 * sets it; the deploy writes it next to compose.yaml.
 */
export function serviceEnvSecret(service: string): string {
  return `OPSCREW_SERVICE_${service.toUpperCase().replaceAll("-", "_")}_ENV`;
}

/**
 * The release command's own env file with a PostgreSQL's `logins: separate` (047): the database's
 * variables with the owner's login (the catalog's `releaseVariables`), next to `app.env` on the
 * app's server, from its deploy secret. Only the `release` service reads it, after `app.env`.
 */
export const RELEASE_DB_ENV = { file: "release.db.env", secret: "OPSCREW_RELEASE_DB_ENV" } as const;

/**
 * True when an enabled PostgreSQL of the plan has `logins: separate`: the release then has its own
 * env file, {@link RELEASE_DB_ENV}.
 */
export function hasReleaseDbEnv(plan: Pick<DeployPlan, "services">): boolean {
  return plan.services.some((service) => service.enabled && postgresLogins(service));
}

/**
 * The long-running workers' own env file beside a PostgreSQL's pooler (050): the database's
 * variables on PostgreSQL itself with the runtime login (the catalog's `workerVariables`), next to
 * `app.env` on the app's server, from its deploy secret. Only the workers read it, after `app.env`.
 */
export const WORKER_DB_ENV = { file: "worker.db.env", secret: "OPSCREW_WORKER_DB_ENV" } as const;

/**
 * True when an enabled PostgreSQL of the plan has `pooler: pgbouncer`: the workers then have their
 * own env file, {@link WORKER_DB_ENV}.
 */
export function hasWorkerDbEnv(plan: Pick<DeployPlan, "services">): boolean {
  return plan.services.some((service) => service.enabled && postgresPooler(service));
}

/** The CPU architecture the image is built for: the target's ({@link targetArch}). */
export function buildArch(plan: DeployPlan): PinArch {
  return targetArch(plan.target);
}

/** True when the plan has an enabled cron job, which the `cron` service runs with supercronic. */
export function hasCronJobs(plan: DeployPlan): boolean {
  return plan.processes.cron.some((job) => job.enabled);
}

/**
 * The Compose services of the enabled workers on `server` (all enabled workers on `APP_SERVER`,
 * plus `cron` when a cron job is enabled; on a copy server, only workers placed there, never `cron`).
 */
export function processServices(plan: DeployPlan, server: string = APP_SERVER): string[] {
  return [
    ...plan.processes.workers
      .filter(
        (worker) =>
          worker.enabled &&
          (server === APP_SERVER ? true : (worker.servers?.includes(server) ?? false)),
      )
      .map((worker) => worker.name),
    ...(server === APP_SERVER && hasCronJobs(plan) ? ["cron"] : []),
  ];
}

/** How long `cron` gets to finish its jobs when it stops (its `stop_grace_period`), in seconds. */
export const CRON_STOP_SECONDS = 10;

/** The longest a stop of {@link processServices} on the app's own server takes, in seconds. */
export function processStopSeconds(plan: DeployPlan): number {
  return Math.max(
    ...plan.processes.workers.filter((one) => one.enabled).map((one) => one.stopGraceSeconds),
    hasCronJobs(plan) ? CRON_STOP_SECONDS : 0,
  );
}

/** The folder in the app's folder for scaling controllers' runtime files (ADR 0042 D4, D6, D7). */
export const CONTROLLERS_DIR = ".controllers";

/**
 * Per scaled worker on `app` (feature 100), a file of its name with the servers whose copy may run,
 * one per line, `app` included. Without the file every copy of the worker runs.
 */
export const ACTIVE_WORKERS_DIR = `${CONTROLLERS_DIR}/active-workers`;

/** The enabled workers of `server` whose copies the controller starts and stops (feature 100). */
export function scaledWorkers(plan: DeployPlan, server: string = APP_SERVER): string[] {
  const scaled = new Set((plan.scaling?.workerAutoscale?.workers ?? []).map((w) => w.worker));
  return processServices(plan, server).filter((name) => scaled.has(name));
}

/**
 * The Compose services of enabled companion containers (`plan.companions`, Feature 070).
 * Companions always run on `APP_SERVER`.
 */
export function companionServices(plan: DeployPlan, server: string = APP_SERVER): string[] {
  return server === APP_SERVER ? companionsOf(plan).map((companion) => companion.name) : [];
}

/**
 * The architecture the image gets supercronic for: the image's, when the plan has an enabled cron
 * job; otherwise undefined. The seal and the generated Dockerfile's runtime stage add it.
 */
export function supercronicArch(plan: DeployPlan): PinArch | undefined {
  return hasCronJobs(plan) ? buildArch(plan) : undefined;
}

/**
 * The characters the path of a folder in the app's image that OpsCrew names in the image build,
 * the workflow's scripts and Compose's short mount syntax may have (SQLite's folder, the kept
 * folder, the web root).
 */
const IMAGE_FOLDER = /^\/[A-Za-z0-9._/-]+$/;

/**
 * `folder`, a folder of the app's image named by `field` in the plan and called `title` in plain
 * text.
 * @throws OpsCrewError `INVALID_INPUT` when its path has a character other than
 * {@link IMAGE_FOLDER}'s; `hint` says what to do.
 */
export function imageFolder(
  plan: DeployPlan,
  folder: string,
  o: { title: string; field: string; hint: string },
): string {
  if (IMAGE_FOLDER.test(folder)) return folder;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${o.title} ${folder} (${o.field} in ${planFilePath(plan)}) has a character OpsCrew cannot use there: only letters, digits, ".", "_", "-" and "/" work.`,
    { hint: o.hint },
  );
}

/**
 * Resolves `dir` to an absolute folder in the app's image: an absolute `dir` (with `own-dockerfile`)
 * is normalized directly; a relative `dir` becomes `appRoot(plan)/<dir>`. Both require a known app
 * folder (`appRoot(plan)`) so the seal returns to the image's working folder and never hides the
 * app's code.
 * @throws OpsCrewError `INVALID_INPUT` when OpsCrew does not know the folder the app runs in (the
 * user's own Dockerfile without a `WORKDIR` detection could read), or when an absolute `dir`
 * resolves to `/`.
 */
function keptFolder(plan: DeployPlan, dir: string, what: string): { folder: string; root: string } {
  const root = appRoot(plan);
  if (root === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The app keeps ${what} on a persistent volume, but OpsCrew does not know the folder the app runs in: the last stage of your Dockerfile (${plan.app.dockerfile}) has no WORKDIR with an absolute path.`,
      {
        hint: `Add a WORKDIR with an absolute path to the last stage of ${plan.app.dockerfile} (for example WORKDIR /app), then run \`opscrew analyze\` and \`opscrew design\` again.`,
      },
    );
  }
  if (dir.startsWith("/")) {
    const clean = cleanStorageDir(dir);
    if (clean === "/") {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `The app keeps ${what} at /, which is the container's root filesystem and cannot be mounted as a persistent volume.`,
        {
          hint: "Move the data into a folder of its own, for example /var/lib/app/data, then run `opscrew analyze` and `opscrew design` again.",
        },
      );
    }
    return { folder: clean, root };
  }
  return { folder: posix.join(root, dir).replace(/\/$/, ""), root };
}

/**
 * The SQLite database's folder in the app's image (`storage.sqlite.dir`, absolute or under
 * `appRoot(plan)`), which the volume `sqlite` keeps; undefined without `storage.sqlite`.
 * @throws OpsCrewError `INVALID_INPUT` when OpsCrew does not know the folder the app runs in, when
 * the folder is `/`, the app's own folder, or an ancestor containing it (the volume would hide its
 * code), or when its path has a character other than {@link IMAGE_FOLDER}'s, which the seal's
 * `RUN`, its `printf` and Compose's short mount syntax cannot hold.
 */
export function sqliteFolder(plan: DeployPlan): string | undefined {
  const dir = plan.storage?.sqlite?.dir;
  if (dir === undefined) return undefined;
  const label = dir.startsWith("/") ? dir : `${dir}/`;
  const { folder, root } = keptFolder(plan, dir, `its SQLite database in ${label}`);
  const ownFolder =
    "Move the database into a folder of its own, for example data/ (data/app.sqlite3), change the app's database path to it, then run `opscrew analyze` and `opscrew design` again.";
  if (folder === root || root.startsWith(`${folder}/`)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      folder === root
        ? `storage.sqlite.dir in ${planFilePath(plan)} is the app's own folder (${folder}), so the SQLite volume would hide the app's code from its image.`
        : `storage.sqlite.dir in ${planFilePath(plan)} (${folder}) contains the app's own folder (${root}), so the SQLite volume would hide the app's code from its image.`,
      { hint: ownFolder },
    );
  }
  return imageFolder(plan, folder, {
    title: "The SQLite folder",
    field: "storage.sqlite.dir",
    hint: "Rename the database's folder (for example to data/), change the app's database path to it, then run `opscrew analyze` and `opscrew design` again.",
  });
}

/**
 * The kept folder in the app's image (`storage.files.dir`, absolute or under `appRoot(plan)`),
 * which the volume `files` keeps; undefined without `storage.files`.
 * @throws OpsCrewError `INVALID_INPUT` as {@link sqliteFolder} does: an app folder OpsCrew does
 * not know, the app's own folder, an ancestor containing it, `/`, or a character the seal and
 * Compose cannot hold.
 */
export function filesFolder(plan: DeployPlan): string | undefined {
  const dir = plan.storage?.files?.dir;
  if (dir === undefined) return undefined;
  const label = dir.startsWith("/") ? dir : `${dir}/`;
  const { folder, root } = keptFolder(plan, dir, `the folder ${label}`);
  if (folder === root || root.startsWith(`${folder}/`)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      folder === root
        ? `storage.files.dir in ${planFilePath(plan)} is the app's own folder (${folder}), so the kept-files volume would hide the app's code from its image.`
        : `storage.files.dir in ${planFilePath(plan)} (${folder}) contains the app's own folder (${root}), so the kept-files volume would hide the app's code from its image.`,
      {
        hint: "Name a folder of its own for the files the app writes (for example storage/ or /var/lib/app/data), then run `opscrew analyze` and `opscrew design` again.",
      },
    );
  }
  return imageFolder(plan, folder, {
    title: "The kept folder",
    field: "storage.files.dir",
    hint: "Rename the folder (for example to storage/), change the app's paths to it, then run `opscrew analyze` and `opscrew design` again.",
  });
}

/** One resolved `storage.volumes` mount for Compose, Portainer, and image builds (feature 069). */
export interface StorageVolumeFolder {
  name: string;
  key: string;
  dir: string;
  folder: string;
  purpose?: string;
}

/**
 * The resolved folders in the app's image for `storage.volumes` (each absolute or under
 * `appRoot(plan)`), paired with its collision-free Compose volume key (`vol_<name_underscored>`).
 * @throws OpsCrewError `INVALID_INPUT` as {@link filesFolder} does for any volume whose folder is
 * unknown, contains the app's own folder, or has characters Compose/Dockerfile cannot hold.
 */
export function storageVolumeFolders(plan: DeployPlan): StorageVolumeFolder[] {
  return storageVolumesOf(plan).map((volume, index) => {
    const label = volume.dir.startsWith("/") ? volume.dir : `${volume.dir}/`;
    const { folder, root } = keptFolder(plan, volume.dir, `volume ${volume.name} in ${label}`);
    if (folder === root || root.startsWith(`${folder}/`)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        folder === root
          ? `storage.volumes[${index}].dir (${volume.name}) in ${planFilePath(plan)} is the app's own folder (${folder}), so the volume would hide the app's code from its image.`
          : `storage.volumes[${index}].dir (${volume.name}) in ${planFilePath(plan)} (${folder}) contains the app's own folder (${root}), so the volume would hide the app's code from its image.`,
        {
          hint: "Name a folder of its own for each volume (for example media/ or /var/lib/app/media), then run `opscrew design` again.",
        },
      );
    }
    const checked = imageFolder(plan, folder, {
      title: `The volume ${volume.name}`,
      field: `storage.volumes[${index}].dir`,
      hint: "Rename the folder (for example to media/), update the app's paths, then run `opscrew design` again.",
    });
    return {
      name: volume.name,
      key: storageVolumeKey(volume.name),
      dir: volume.dir,
      folder: checked,
      ...(volume.purpose === undefined ? {} : { purpose: volume.purpose }),
    };
  });
}

/**
 * The `runs-on` of the job that builds the image: with `environment.build` `runner`, the
 * environment's self-hosted runner ({@link runnerLabel}), whose architecture is the target's;
 * otherwise a GitHub-hosted runner, an arm64 one for arm64 servers (and arm64 Portainer
 * environments), with no emulation.
 */
export function buildRunner(plan: DeployPlan): string {
  if (buildsOnRunner(plan)) return `[self-hosted, ${runnerLabel(plan)}]`;
  return buildArch(plan) === "arm64" ? "ubuntu-24.04-arm" : "ubuntu-latest";
}

/** Each CPU type as users read it, and what `uname -m` prints on it. */
const CPU_TYPES: Record<PinArch, { name: string; machines: string }> = {
  amd64: { name: "x86-64", machines: "x86_64 | amd64" },
  arm64: { name: "ARM64", machines: "aarch64 | arm64" },
};

/**
 * The shell line that stops an image build on a runner without the server's CPU type: the image is
 * built for the runner's own, with no emulation. For the builds whose runner the platform picks;
 * GitHub's runners ({@link buildRunner}) and a runner machine are known to match. `fix` says what
 * to do, given the CPU type's name.
 */
export function cpuCheck(plan: DeployPlan, fix: (cpu: string) => string): string {
  const { name, machines } = CPU_TYPES[buildArch(plan)];
  const message = `The server is ${name} and this runner is not, so the image it builds would not run there. ${fix(name)}`;
  return `case "$(uname -m)" in ${machines}) ;; *) echo ${shellQuote(message)} >&2; exit 1 ;; esac`;
}

/** True when the image is built on the environment's own runner (`environment.build` `runner`). */
export function buildsOnRunner(plan: DeployPlan): boolean {
  return plan.environment?.build === "runner";
}

/** The plan's health path with a leading `/`. */
export function healthPath(plan: DeployPlan, what = "the health route"): string {
  const path = requireWebProcess(plan, what).healthPath;
  return path.startsWith("/") ? path : `/${path}`;
}

/** The GitHub secret that holds the preview gate's token, before the environment's prefix. */
export const PREVIEW_GATE_SECRET = "OPSCREW_PREVIEW_GATE_TOKEN";

/**
 * The name of the GitHub Actions secret that holds `name` (one of {@link DEPLOY_SECRETS}' names,
 * {@link serviceEnvSecret}'s, or the tunnel's and Portainer's, each `OPSCREW_…`) for the plan's app
 * and environment: `name` after the app's environment's prefix ({@link deploySecretNameOf}) in
 * place of `OPSCREW_`. That is today's name for the first app's prod, `OPSCREW_<ENV>_…`
 * (`OPSCREW_STAGING_HOST`) for its other environments, also inside their GitHub environments, and
 * `OPSCREW_<KEY>_…` and `OPSCREW_<KEY>_<ENV>_…` for a further app. GitHub falls back from an
 * environment secret to a repository secret of the same name, so a missing staging secret never
 * resolves to prod's.
 */
export function deploySecretName(plan: DeployPlan, name: string): string {
  return deploySecretNameOf(plan.app.key, plan.environment?.name, name);
}

/**
 * Optional Actions secret carrying a `write:package` / `read:package` token for private Forgejo or
 * Gitea container registries when the automatic `GITHUB_TOKEN` cannot access packages.
 */
export const FORGE_REGISTRY_TOKEN_SECRET = "OPSCREW_REGISTRY_TOKEN";

/**
 * What stays at the Git host beside the job's own token when the deploy secrets are on the app's server
 * (FR-12206), as the first app's prod names it: the build values that aren't secret, which the image
 * shows anyway, and the token the build pushes the image to a registry with.
 */
const GIT_HOST_SECRETS: readonly string[] = [DEPLOY_SECRETS.buildEnv, FORGE_REGISTRY_TOKEN_SECRET];

/**
 * Where the deploy secret `name` (`DEPLOY_SECRETS.appEnv`, before the environment's prefix) of
 * `plan`'s environment is: on the app's server (`environment.secrets: server`, feature 122), or at the
 * Git host. Everything that reads or writes one asks here.
 */
export function deploySecretSource(plan: DeployPlan, name: string): "server" | "git-host" {
  return secretsOnServer(plan) && !GIT_HOST_SECRETS.includes(name) ? "server" : "git-host";
}

/**
 * `${{ secrets.<name> }}` for the plan's environment ({@link deploySecretName}).
 * @throws Error for a secret the plan keeps on the app's server: its pipeline never names one.
 */
export function secret(plan: DeployPlan, name: string): string {
  if (deploySecretSource(plan, name) === "server") {
    throw new Error(`The deploy reads ${name} from the app's server, not from the Git host.`);
  }
  return `\${{ secrets.${deploySecretName(plan, name)} }}`;
}

/** The plan's environment name: `prod` for the plan without one. */
export function environmentName(plan: Pick<AppEnvironment, "environment">): string {
  return plan.environment?.name ?? "prod";
}

/**
 * The form of the image tag `tag` that `environment`'s build pushes: `tag` itself for prod,
 * `<tag>-<env>` for any other environment. Two environments that follow the same branch build each
 * commit separately, at the same time, and a shared tag would move to the later build. So each
 * environment has its own commit tag (`<commit>`, `tag` a commit or the shell or GitHub Actions
 * expression of one), seal intermediate (`build-<commit>`) and Buildpacks cache (`buildcache`).
 */
export function environmentTag(tag: string, environment: string): string {
  return environment === "prod" ? tag : `${tag}-${environment}`;
}

/**
 * ` --app <key>` for a further app, which every command that acts on one of its environments names
 * as it names `--env`; nothing for the repository's first app.
 */
export function appFlag(plan: Pick<AppEnvironment, "app">): string {
  return plan.app.key === undefined ? "" : ` --app ${plan.app.key}`;
}

/**
 * The environment a command names with `--env`: its own outside prod, and `prod` for prod when the
 * app has other `environments`; none for a prod-only app.
 */
export function commandEnvironment(
  plan: DeployPlan,
  environments: readonly string[] | undefined,
): string | undefined {
  return plan.environment?.name ?? ((environments?.length ?? 0) > 1 ? "prod" : undefined);
}

/**
 * `opscrew <command>` for the plan's app and environment: a further app's `--app <key>`
 * ({@link appFlag}), then `--env <name>` outside prod, and `--env prod` for prod when the app has
 * other `environments` (a bare command then asks which one, or stops in scripts), so every command
 * acts on that environment only.
 */
export function opscrew(
  plan: DeployPlan,
  command: string,
  environments?: readonly string[],
): string {
  const env = commandEnvironment(plan, environments);
  return `opscrew ${command}${appFlag(plan)}${env === undefined ? "" : ` --env ${env}`}`;
}

/** `opscrew provision` for the plan's app and environment ({@link opscrew}). */
export function provisionCommand(plan: DeployPlan): string {
  return opscrew(plan, "provision");
}

/**
 * `opscrew runner start --env <env>` for the plan's environment, prod's included, with a further
 * app's {@link appFlag}.
 */
export function runnerStartCommand(plan: AppEnvironment): string {
  return `opscrew runner start${appFlag(plan)} --env ${environmentName(plan)}`;
}

/** `opscrew promote --to <env>` for the plan's environment, with a further app's {@link appFlag}. */
export function promoteCommand(plan: AppEnvironment): string {
  return `opscrew promote${appFlag(plan)} --to ${environmentName(plan)}`;
}

/** True when the environment is deployed only by `opscrew promote`, from a digest. */
export function promoted(plan: DeployPlan): boolean {
  return plan.environment?.deploySource.from === "promote";
}

/**
 * The branch whose pushes build the images of the promoted environment `plan`
 * (`ctx.builderBranch`).
 * @throws OpsCrewError `INTERNAL` when the render was given none.
 */
export function builderBranchOf(
  plan: DeployPlan,
  ctx: Pick<RenderContext, "builderBranch">,
): string {
  if (ctx.builderBranch !== undefined) return ctx.builderBranch;
  throw new OpsCrewError(
    "INTERNAL",
    `OpsCrew rendered the files of the ${environmentName(plan)} environment, which is promoted, without the branch that builds its images.`,
    { hint: "This is a bug in OpsCrew; please report it." },
  );
}

/**
 * The jobs whose outputs `image` (`<name>@<digest>`) and `tag` (`<name>:<commit tag>`, see
 * {@link environmentTag}) the deploy takes, one of which runs: for an environment that follows a
 * branch, `build` (a push, or a run started by hand) or `verify` (a dispatch with a digest,
 * {@link DEPLOYS_DIGEST}); for a promoted environment, `verify`.
 */
export function imageJobs(plan: DeployPlan): readonly ("build" | "verify")[] {
  return promoted(plan) ? ["verify"] : ["build", "verify"];
}

/** `${{ needs.<job>.outputs.<output> || … }}` over {@link imageJobs}: a skipped job's is empty. */
export function imageOutput(plan: DeployPlan, output: "image" | "tag"): string {
  return `\${{ ${imageJobs(plan)
    .map((id) => `needs.${id}.outputs.${output}`)
    .join(" || ")} }}`;
}

/** The deploy workflow's `workflow_dispatch` inputs of a rollback, which `opscrew rollback` gives. */
export const ROLLBACK_INPUTS = { digest: "digest", tag: "tag", rollback: "rollback" } as const;

/** The deploy workflow's `workflow_dispatch` inputs of a canary start (`scaling.canary.enabled`). */
export const CANARY_INPUTS = { mode: "mode", percent: "canary_percent" } as const;

/** True when `plan` runs canary rollouts on server targets (not localhost or Portainer). */
export function canaryOnServer(plan: DeployPlan): boolean {
  return (
    canaryEnabled(plan) &&
    plan.target.provider !== "portainer" &&
    plan.target.provider !== "localhost"
  );
}

/**
 * True in a rollback dispatch (an expression). A dispatch makes the input a boolean, and a push
 * has `inputs` `{}` (research R6, S3), so it is never compared with `'true'`.
 */
export const ROLLING_BACK = `inputs.${ROLLBACK_INPUTS.rollback}`;

/**
 * True, in an environment that follows a branch, in a dispatch that names the image to deploy (an
 * expression): a rollback's, or one with a digest alone, which `opscrew retarget` gives once a
 * move copied the app's data to its new server (FR-3027). Neither builds, and both deploy while the
 * environment's deploys are paused; a push and a run started by hand without inputs have no digest.
 */
export const DEPLOYS_DIGEST = `${ROLLING_BACK} || inputs.${ROLLBACK_INPUTS.digest}`;

/** The deploy workflow's `workflow_dispatch` input of a values-only rollout (FR-7713). */
export const VALUES_ONLY_INPUT = "values_only";

/**
 * True when the deploy workflow takes {@link VALUES_ONLY_INPUT}: a server's on GitHub Actions that
 * follows its branch. Portainer's, an own Docker Swarm's, a promoted environment's, and Forgejo's
 * and Gitea's (whose
 * `opscrew values set --redeploy` starts a full deploy) don't.
 */
export function valuesOnlyRollout(plan: DeployPlan): boolean {
  return (
    !promoted(plan) &&
    plan.target.provider !== "portainer" &&
    !isOwnSwarmPlan(plan) &&
    onGitHub(plan.cicd)
  );
}

/**
 * True when a values-only rollout could deploy a release the server's crash-loop rollback took back
 * (#557): the rollout takes the image `opscrew-<env>` names, which that rollback doesn't move.
 */
export function valuesOnlyMayGoBack(plan: DeployPlan): boolean {
  return valuesOnlyRollout(plan) && plan.scaling?.crashLoopRollback !== undefined;
}

/**
 * True, in an environment that follows a branch, in a run that deploys a digest without a build
 * (an expression): {@link DEPLOYS_DIGEST}, or a values-only rollout given the running image's
 * digest by the `changes` job, when the image reads nothing changed since its commit. A workflow
 * without {@link valuesOnlyRollout} has neither that input nor that output, so its part is empty
 * there. Only {@link DEPLOYS_DIGEST} deploys while the environment is paused: a values-only rollout
 * waits, as a push does.
 */
export const GIVES_DIGEST = `${DEPLOYS_DIGEST} || (inputs.${VALUES_ONLY_INPUT} && needs.changes.outputs.digest)`;

/** The digest the `verify` job of an environment that follows a branch checks (an expression). */
export const DIGEST_TO_VERIFY = `\${{ inputs.${ROLLBACK_INPUTS.digest} || needs.changes.outputs.digest }}`;

/** A step's `MODE`: `rollback` in a rollback dispatch, otherwise `deploy`. */
export const MODE_ENV = `    MODE: \${{ ${ROLLING_BACK} && 'rollback' || 'deploy' }}`;

/** A step's `MODE`, including `canary` when `scaling.canary.enabled` is true. */
export function modeEnv(plan: DeployPlan): string {
  if (!canaryOnServer(plan)) return MODE_ENV;
  return `    MODE: \${{ ${ROLLING_BACK} && 'rollback' || (inputs.${CANARY_INPUTS.mode} == 'canary' && 'canary' || 'deploy') }}`;
}

/**
 * The GitHub environment the deploy job runs in, the app's environment's own
 * ({@link githubEnvironmentFor}: `production` for the first app's prod, `<env>`, `<key>-production`
 * or `<key>-<env>`): when its secrets live there, and for prod also before provision has checked
 * what the repository supports; none with prefixed secrets. With the secrets on the app's server it
 * stays, since a reviewer or a branch rule the user set on it still guards the deploy.
 */
export function githubEnvironment(plan: DeployPlan): string | undefined {
  if (!PIPELINE_FACTS[plan.cicd.provider].secretsByEnvironment) {
    return undefined;
  }
  const environment = plan.environment;
  if (environment?.secrets === "prefixed") return undefined;
  if (
    environment?.name !== undefined &&
    environment.secrets !== "environment" &&
    environment.secrets !== "server"
  ) {
    return undefined;
  }
  return githubEnvironmentFor(plan.app.key, environment?.name);
}

/** The label of the environment's self-hosted runner, `opscrew-<app>-<env>`. */
export function runnerLabel(plan: DeployPlan): string {
  // A named environment's app name is already `<app>-<env>`.
  return `opscrew-${plan.app.name}${plan.environment?.name === undefined ? "-prod" : ""}`;
}

/**
 * True when the deploy job runs on the environment's self-hosted runner (`environment.runner`
 * `server`, `local` or `host`) rather than on GitHub's machines. With `none` there is no such runner.
 */
export function selfHosted(plan: DeployPlan): boolean {
  return (plan.environment?.runner ?? "github") !== "github" && !releasedByUser(plan);
}

/**
 * True when the deploy job runs on the machine it deploys to: the server's runner or the local
 * runner (`environment.runner` `server` or `local`). A runner machine (`host`) deploys over SSH,
 * as GitHub's machines do.
 */
export function deploysInPlace(plan: DeployPlan): boolean {
  const runner = plan.environment?.runner;
  return runner === "server" || runner === "local";
}

/**
 * True when the deploy job runs on a runner machine (`environment.runner` `host`). It runs other
 * environments' jobs as the same user and keeps its home folder, so the job keeps its SSH files
 * and Docker settings in its own temp folder (`$RUNNER_TEMP`, which the runner empties after each
 * job), and its user has no sudo.
 */
export function onRunnerMachine(plan: DeployPlan): boolean {
  return plan.environment?.runner === "host";
}

/**
 * Bash lines that stop the step with `message` as the run's error when `condition` (a bash
 * condition, such as `[[ … ]]` or `! command`) holds. `message` goes between double quotes.
 */
export function refuse(condition: string, message: string): string[] {
  return [`if ${condition}; then`, `  echo "::error::${message}"`, "  exit 1", "fi"];
}

/** Stops a step whose `$IMAGE` is not a GHCR digest reference. */
export const CHECK_IMAGE = refuse(
  `[[ ! "$IMAGE" =~ ${DIGEST_REF_PATTERN} ]]`,
  "The build job did not report the image digest; re-run the workflow.",
);

export function block(lines: readonly string[], indent: number): string[] {
  const pad = " ".repeat(indent);
  return lines.map((line) => (line.length > 0 ? `${pad}${line}` : ""));
}

/** Indents `script` as the body of a step's `run: |`. */
export function run(script: readonly string[]): string[] {
  return ["  run: |", ...block(script, 4)];
}

/** The step that logs in to GitHub Container Registry with the job's token. */
/**
 * Script lines that give the job's later steps the daemon of the current Docker context
 * (`DOCKER_HOST` through `$GITHUB_ENV`), so docker reaches Docker Desktop's on macOS also with
 * other Docker settings than the user's or without its default socket. Harmless on Linux and
 * Windows, where the context names the usual daemon.
 */
export const DOCKER_CONTEXT_HOST = [
  "docker_host=\"$(docker context inspect --format '{{.Endpoints.docker.Host}}')\"",
  'echo "DOCKER_HOST=$docker_host" >> "$GITHUB_ENV"',
];

export const GHCR_LOGIN = [
  "- name: Log in to GitHub Container Registry",
  `  uses: ${ACTIONS.login}`,
  "  with:",
  "    registry: ghcr.io",
  "    username: ${{ github.actor }}",
  "    password: ${{ secrets.GITHUB_TOKEN }}",
];

/**
 * The first lines of a promoted environment's header comment: what starts the workflow and where
 * its image comes from ({@link builderBranchOf}). The renderer goes on with what it does with the
 * image.
 */
export function promotedAbout(
  plan: DeployPlan,
  ctx: Pick<RenderContext, "builderBranch">,
): string[] {
  const source = plan.environment?.deploySource;
  return [
    `# \`${promoteCommand(plan)}\` starts this workflow with the digest of an image the ${source?.from === "promote" ? source.source : ""}`,
    `# environment runs. It checks that a push to ${builderBranchOf(plan, ctx)} in this repository built that image, then`,
  ];
}

/**
 * The `workflow_dispatch` trigger of a server or Portainer environment, with a digest, the image's
 * commit tag and `rollback` ({@link ROLLBACK_INPUTS}). For a promoted environment (`promotion`),
 * `opscrew promote` and `opscrew rollback` dispatch it with the digest and the commit tag
 * ({@link environmentTag} of the environment that built the image, which may be the source's own
 * source), required. For one that follows a branch they are optional: without inputs it builds and
 * deploys the branch, `opscrew rollback` gives it an earlier image's, which it deploys without
 * a build, and `opscrew retarget` the digest alone of the image a move's new server holds
 * ({@link DEPLOYS_DIGEST}), whose commit tag is then its build's. A rollback sets `rollback`.
 * With `valuesOnly` ({@link valuesOnlyRollout}), `opscrew values set --redeploy` sets
 * {@link VALUES_ONLY_INPUT} to deploy the running image when the code it reads is unchanged.
 */
function imageDispatch(promotion: boolean, canary = false, valuesOnly = false): string[] {
  const fills = promotion
    ? "`opscrew promote` or `opscrew rollback` fills it in."
    : "`opscrew rollback` fills it in.";
  const input = (name: string, description: string, by = fills) => [
    `      ${name}:`,
    `        description: ${description} ${by}`,
    `        required: ${promotion}`,
    "        type: string",
    ...(promotion ? [] : ['        default: ""']),
  ];
  return [
    "  workflow_dispatch:",
    "    inputs:",
    ...(promotion
      ? input(ROLLBACK_INPUTS.digest, "The image to deploy, by its digest (sha256:…);")
      : input(
          ROLLBACK_INPUTS.digest,
          "For a rollback or a move, the image to deploy without a build, by its digest (sha256:…);",
          "`opscrew rollback` or `opscrew retarget` fills it in.",
        )),
    ...input(
      ROLLBACK_INPUTS.tag,
      promotion
        ? "The image's commit tag (<commit>, or <commit>-<env> when another environment than prod built it);"
        : "For a rollback, the image's commit tag (<commit>, or <commit>-<env> outside prod; without it, its build's);",
    ),
    `      ${ROLLBACK_INPUTS.rollback}:`,
    "        description: Deploy the image without running the release command, for a rollback; `opscrew rollback` sets it.",
    "        required: false",
    "        type: boolean",
    "        default: false",
    ...(valuesOnly
      ? [
          `      ${VALUES_ONLY_INPUT}:`,
          "        description: Roll out the environment's values with the image it runs, or build a new one if the code changed since; `opscrew values set --redeploy` sets it.",
          "        required: false",
          "        type: boolean",
          "        default: false",
        ]
      : []),
    ...(canary
      ? [
          `      ${CANARY_INPUTS.mode}:`,
          "        description: Set to canary to start a canary rollout; `opscrew canary start` sets it.",
          "        required: false",
          "        type: string",
          '        default: "deploy"',
          `      ${CANARY_INPUTS.percent}:`,
          "        description: Initial canary traffic percentage (1-99); `opscrew canary start` sets it.",
          "        required: false",
          "        type: string",
          '        default: ""',
        ]
      : []),
  ];
}

/** The trigger by hand with no inputs, of a site that follows its branch. */
export const DISPATCH_BY_HAND = ["  workflow_dispatch: {}"];

/**
 * True when the run is on the branch the environment deploys from (an expression): `cicd.branch`,
 * whose pushes deploy it and on which OpsCrew's dispatches start it, or for a promoted environment
 * the repository's default branch, on which `opscrew promote` starts it. A run started by hand on
 * any other branch would build that branch's files and deploy them with the environment's secrets
 * (a repository's secrets reach every branch, and GitHub Free gives a private repository's
 * environments no branch rules), so the jobs that build, deploy or hold its secrets run only here.
 */
export function onDeployBranch(plan: DeployPlan): string {
  if (promoted(plan)) {
    return "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
  }
  // A quote in an expression's string is written twice.
  return `github.ref == '${`refs/heads/${plan.cicd.branch}`.replaceAll("'", "''")}'`;
}

/**
 * The `if:` of a deploy workflow's job that builds, deploys or holds the environment's secrets:
 * {@link onDeployBranch}, and `condition` (an expression) when given.
 */
export function deployBranchIf(plan: DeployPlan, condition?: string): string {
  const guard = onDeployBranch(plan);
  return `\${{ ${condition === undefined ? guard : `${guard} && (${condition})`} }}`;
}

/**
 * The job that fails a run on another branch than {@link onDeployBranch}'s with a message that
 * says where to start it, as every other job is skipped there.
 */
function otherBranchJob(plan: DeployPlan): string[] {
  const env = environmentName(plan);
  const text = promoted(plan)
    ? `This workflow deploys ${env} only from the repository's default branch, and this run is on $GITHUB_REF_NAME, so nothing was deployed. Start it with \\\`${promoteCommand(plan)}\\\`, which runs it there.`
    : `This workflow deploys ${env} only from the branch $BRANCH, and this run is on $GITHUB_REF_NAME, so nothing was built or deployed. Start it on $BRANCH (Run workflow, then Use workflow from $BRANCH), or push to $BRANCH.`;
  return job({
    id: "branch",
    name: "Refuse a run on another branch",
    if: `\${{ !(${onDeployBranch(plan)}) }}`,
    permissions: [],
    steps: [
      "- name: Say why this run does not deploy",
      ...(promoted(plan) ? [] : ["  env:", `    BRANCH: ${JSON.stringify(plan.cicd.branch)}`]),
      ...run([`echo "::error::${text}"`, "exit 1"]),
    ],
  });
}

/**
 * The deploy workflow's name in GitHub → Actions: `OpsCrew deploy`, then a further app's key, then
 * `(<env>)` outside prod (`OpsCrew deploy`, `OpsCrew deploy (staging)`, `OpsCrew deploy docs`,
 * `OpsCrew deploy docs (staging)`).
 */
export function workflowName(plan: AppEnvironment): string {
  const key = plan.app.key;
  const env = plan.environment?.name;
  return `OpsCrew deploy${key === undefined ? "" : ` ${key}`}${env === undefined ? "" : ` (${env})`}`;
}

/**
 * The plan of the app's environment `environment` (the plan's own unless given) in the
 * repository: `plan.yaml` in its {@link artefactsFolder} (`opscrew/plan.yaml` for the first app's
 * prod).
 */
export function planFilePath(plan: AppEnvironment, environment?: string): string {
  return `${artefactsFolder(plan, environment)}/plan.yaml`;
}

/**
 * The runbook of the plan's app's environment in the repository: `RUNBOOK.md` in its
 * {@link artefactsFolder} (`opscrew/RUNBOOK.md` for the first app's prod).
 */
export function runbookFilePath(plan: AppEnvironment): string {
  return `${artefactsFolder(plan)}/RUNBOOK.md`;
}

/**
 * ssh's keep-alive in every connection a deploy pipeline opens: a release command or an image pull
 * can print nothing for minutes, and a router in between would forget a connection that carries
 * nothing (Azure's after 4 minutes). An answer missing for 5 minutes ends the connection, so a
 * shorter outage doesn't cut a migration's deploy short.
 */
export const SSH_KEEP_ALIVE = "-o ServerAliveInterval=30 -o ServerAliveCountMax=10";

/** The release command's and down migrations' output, in the app's folder. */
export const RELEASE_LOG = "release.log";

/**
 * The marker a move to this server leaves in the app's folder (FR-3027). While the app's data is
 * still on the server it moves from, it is empty, and the start script brings up only the image
 * and the services; once the move's maintenance window copied the data, it says
 * {@link MOVE_COPIED}, and the start script deploys the app on that data. The move removes it once
 * the app answers there.
 */
export const MOVE_WAITING = APP_MARKERS.move.file;

/**
 * What {@link MOVE_WAITING} says once the move copied the app's data, or from the start when it
 * copies none: then until the switch.
 */
export const MOVE_COPIED = "copied";

/**
 * Shared POSIX sh predicate (true while a move's marker holds the app: it exists and does not say
 * {@link MOVE_COPIED}). Reused by `switch.ts` (`moveWaiting`, `moveRollbackRefusal`) and
 * `game-agent.ts` (`gameAgentUploadLines`) so both branches cannot drift. Contains no single
 * quotes so it embeds safely inside SSH single-quoted commands.
 */
export const MOVE_HELD_TEST = moveWaitingTest();

/**
 * Stable comment sentinel emitted inside the deploy-time move-hold block for Docker game workflows
 * so callers can detect the deploy-time hold without fragile string matching.
 */
export const MOVE_HOLD_SENTINEL = "# opscrew:move-hold v1";

/**
 * Where a log that can quote data stays: `stays on the server in %s/<log> …`, a printf format
 * whose `%s` is the app's folder.
 */
export function serverLogNote(plan: AppEnvironment, log: string): string {
  return `stays on the server in %s/${log} (it can quote data from the database, so it is not printed here; ${runbookFilePath(plan)} has the SSH command).`;
}

/**
 * printf's format `text` (`%s` for each argument, `%%` for a percent sign) as one shell word,
 * ending the line.
 */
export function printfFormat(text: string): string {
  return shellQuote(`${text}\\n`);
}

/** `printf` with `text` as its format ({@link printfFormat}), its arguments to follow. */
export function said(text: string): string {
  return `printf ${printfFormat(text)}`;
}

/**
 * The workflow's header comment (`about`), triggers, default permissions and concurrency. An
 * environment that follows the branch deploys on each push to it that changes one of `paths`
 * (the filter `pushPaths` makes from what the run reads) or the environment's recovery copy
 * ({@link recoveryCopyPath}, which a change to the app's values updates: `opscrew values set`'s
 * pull request deploys them when merged), and by hand; a promoted one only
 * through a dispatch. `dispatch` is the `workflow_dispatch` trigger: by default a server's or
 * Portainer's, which takes an image's digest and commit tag, for a promotion or a rollback
 * ({@link imageDispatch}). Each
 * environment's runs queue in a group of their own (the first app's prod's `opscrew-deploy`, any
 * other's `opscrew-deploy-<app name>`, which is unique in the repository), so one environment never
 * deploys twice at once. A running deploy is never cancelled; of the runs waiting behind it, GitHub
 * keeps only the newest. The first job, `branch`, fails a run started on another branch than the
 * environment's ({@link onDeployBranch}), whose other jobs are skipped.
 */
export function workflowStart(
  plan: DeployPlan,
  about: readonly string[],
  paths: readonly string[],
  dispatch: readonly string[] = imageDispatch(
    promoted(plan),
    canaryOnServer(plan),
    valuesOnlyRollout(plan),
  ),
): string[] {
  const first = plan.app.key === undefined && plan.environment?.name === undefined;
  return [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    ...about,
    `name: ${workflowName(plan)}`,
    "",
    "on:",
    ...(promoted(plan)
      ? []
      : [
          "  push:",
          `    branches: [${JSON.stringify(plan.cicd.branch)}]`,
          "    # A push starts it only when it changes one of these paths, which the run reads.",
          "    paths:",
          ...[...paths, recoveryCopyPath(plan)].map((path) => `      - ${JSON.stringify(path)}`),
        ]),
    ...dispatch,
    "",
    "permissions:",
    "  contents: read",
    "",
    "concurrency:",
    `  group: opscrew-deploy${first ? "" : `-${plan.app.name}`}`,
    "  cancel-in-progress: false",
    "",
    "jobs:",
    ...otherBranchJob(plan),
    "",
  ];
}

/** A job of the workflow: its id, the jobs it needs, the token's permissions and its steps. */
export interface Job {
  id: string;
  name: string;
  /** One job's id, or a list (a list of one is rendered as its id). */
  needs?: string | readonly string[];
  /** The job's condition (`if:`); it always runs when absent. */
  if?: string;
  /** `contents: read`, …; nothing else is granted, and none is `permissions: {}`. */
  permissions: readonly string[];
  /** `name: ${{ … }}` lines. */
  outputs?: readonly string[];
  /**
   * The GitHub environment: its name, or with its `url` (the deployment's "View deployment") or
   * `deployment: false` (its secrets only, no deployment).
   */
  environment?: string | { name: string; url?: string; deployment?: false };
  runsOn?: string;
  /** Ends the job after so many minutes; GitHub's own limit (6 hours) when absent. */
  timeoutMinutes?: number;
  /** The shell of every `run:` step (`defaults.run.shell`); GitHub's default when absent. */
  shell?: string;
  steps: readonly string[];
}

/** A job's `environment:` lines ({@link Job}'s `environment`); none without one. */
function environmentLines(environment: Job["environment"]): string[] {
  if (environment === undefined) return [];
  if (typeof environment === "string") return [`    environment: ${environment}`];
  return [
    "    environment:",
    `      name: ${environment.name}`,
    ...(environment.url === undefined ? [] : [`      url: ${environment.url}`]),
    ...(environment.deployment === false ? ["      deployment: false"] : []),
  ];
}

/** Renders `job` as YAML lines under `jobs:`. */
export function job(j: Job): string[] {
  const needs =
    typeof j.needs === "string" || j.needs === undefined
      ? j.needs
      : j.needs.length === 1
        ? j.needs[0]
        : `[${j.needs.join(", ")}]`;
  return [
    `  ${j.id}:`,
    `    name: ${j.name}`,
    ...(needs === undefined ? [] : [`    needs: ${needs}`]),
    ...(j.if === undefined ? [] : [`    if: ${j.if}`]),
    `    runs-on: ${j.runsOn ?? "ubuntu-latest"}`,
    ...(j.timeoutMinutes === undefined ? [] : [`    timeout-minutes: ${j.timeoutMinutes}`]),
    ...environmentLines(j.environment),
    ...(j.shell === undefined ? [] : ["    defaults:", "      run:", `        shell: ${j.shell}`]),
    ...(j.permissions.length === 0
      ? ["    permissions: {}"]
      : ["    permissions:", ...block(j.permissions, 6)]),
    ...(j.outputs === undefined ? [] : ["    outputs:", ...block(j.outputs, 6)]),
    "    steps:",
    ...block(j.steps, 6),
  ];
}

/** True for a DNS-only app on a server at home: its health check reaches the edge directly. */
export function homeDnsOnly(plan: DeployPlan): boolean {
  return homeMode(plan) && !(usesCloudflare(plan) && plan.dns.proxied);
}

/** In the app's folder on a server: where a deploy's upload arrives (`uploads.ts`). */
export const UPLOAD_DIR = ".upload";

/** {@link UPLOAD_DIR} of the app's folder `dir`. */
export function uploadDir(dir: string): string {
  return `${dir}/${UPLOAD_DIR}`;
}

/**
 * The end of a command whose output becomes `.env` in the app's folder: whole, or not at all. A
 * full disk ends the script there, also where `set -e` would go on (before a `&&`).
 */
export const INTO_ENV = "> .env.tmp && mv -f .env.tmp .env || exit 1";
