/**
 * `opscrew db retire-source [<db>]` (feature 045, T4508): removes retained pre-cutover PostgreSQL
 * clusters, rehearsal folders, and dump archives after a `pgvector` generation cutover has been
 * verified live.
 *
 * Safety guarantees (Constitution I & IV):
 * - Refuses before any approval or deletion if the database has no recorded generation, if any
 *   local or server rebuild checkpoint or `postgres-rebuild` deploy pause is still open, or if the
 *   new generation is not verified live (running container mounting the exact generation folder on
 *   a pgvector image that this or an earlier release pinned, and passing `pg_isready`).
 * - Read-only scan measures every retained folder/archive and its exact byte size while excluding
 *   the live generation folder, any path mounted by a running container, and the source fence
 *   marker file.
 * - Requires a SHA-256 hash-bound `remote-exec` approval with `allowDestroy: true` and typed
 *   confirmation of the database name (`service.name`), re-verifies live state after approval, and
 *   removes only the exact approved child names inside an isolated `--network none --read-only`
 *   container.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { appDir, IMAGES, shellQuote } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  AppNameSchema,
  type DeployPlan,
  isCloudTarget,
  onGitHub,
  type PlanService,
  postgresGenerationFolder,
  readArtifact,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { againCommand } from "../replica/rebuild";
import { withoutData } from "../retarget/server-ops";
import { readStrict } from "../rotate/values-pending";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { deployPauseOf } from "../shared/deploy-pause";
import { requireGitRepo } from "../shared/github";
import { refuseDatabaseOnCloud } from "../shared/managed-cloud";
import { hasDeployment, serverRemote } from "../shared/server-address";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import { setupGitHub } from "./credentials";
import { bytesText } from "./postgres-rebuild";
import { hostCheckpoint } from "./postgres-rebuild-checkpoint";
import { PG17_DATA_DIR, pgvectorImage } from "./postgres-rebuild-host";
import { pendingPostgresRelease } from "./postgres-rebuild-stage";
import type { ProvisionServices } from "./types";

const RETIRE_PLAN_VERSION = 1;
const RETIRE_COMMAND = "npx opscrew db retire-source";
const NAME = /^[a-z][a-z0-9-]*$/;
const HEX = /^[0-9a-f]{64}$/;
const SCAN_MS = 120_000;
const REMOVE_MS = 300_000;
const STDERR_LIMIT = 300;

/** What `opscrew db retire-source [<db>]` takes. */
export interface RetirePostgresSourceOptions {
  /** The database (`opscrew db retire-source <db>`); needed only when several were migrated. */
  db?: string;
  /** Injected remotes and GitHub adapter for tests (each defaults to the real one). */
  services?: ProvisionServices;
}

/** One retained rebuild folder or archive discovered on the server. */
export const RetainedArtifactSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().startsWith("/"),
  kind: z.enum(["dir", "file"]),
  sizeBytes: z.number().int().nonnegative(),
});
export type RetainedArtifact = z.infer<typeof RetainedArtifactSchema>;

/** Read-only live generation + retained artifacts scan result. */
export const RetireScanSchema = z.strictObject({
  containers: z.number().int().nonnegative(),
  container: z.string().regex(HEX).optional(),
  image: z.string().min(1).optional(),
  dataMount: z.string().optional(),
  ready: z.enum(["yes", "no"]).optional(),
  activeMounts: z.array(z.string()),
  artifacts: z.array(RetainedArtifactSchema),
});
export type RetireScan = z.infer<typeof RetireScanSchema>;

/** Result of `retirePostgresSource`. */
export interface RetirePostgresSourceResult {
  service: string;
  generation: string;
  liveFolder: string;
  hash?: string;
  retired: RetainedArtifact[];
  totalBytes: number;
  alreadyClean?: boolean;
}

/**
 * Selects the migrated PostgreSQL service that `db` names, or the only one with a recorded
 * `deployment.postgresDataGenerations` entry when `db` is omitted.
 */
export function chooseMigratedPostgres(
  plan: DeployPlan,
  db: string | undefined,
): { service: PlanService; generation: string } {
  const generations = plan.deployment.postgresDataGenerations ?? {};
  const migrated = plan.services
    .filter((service) => service.enabled && service.kind === "postgres")
    .flatMap((service) => {
      const generation = generations[service.name];
      return generation === undefined ? [] : [{ service, generation }];
    });
  if (db !== undefined) {
    const found = migrated.find((entry) => entry.service.name === db);
    if (found !== undefined) return found;
    const exists = plan.services.some(
      (service) => service.enabled && service.kind === "postgres" && service.name === db,
    );
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      exists
        ? `${db} has no migrated PostgreSQL data generation recorded in opscrew/plan.yaml, so there is no retained source to retire. Nothing was changed.`
        : `${db} is not an enabled PostgreSQL service in opscrew/plan.yaml. Nothing was changed.`,
      {
        hint:
          migrated.length > 0
            ? `Name one of ${migrated.map((entry) => entry.service.name).join(", ")}.`
            : "Run `opscrew db retire-source` only after a PostgreSQL image rebuild cutover has finished.",
      },
    );
  }
  const [only, ...more] = migrated;
  if (only !== undefined && more.length === 0) return only;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    only === undefined
      ? "No PostgreSQL service in opscrew/plan.yaml has a migrated data generation to retire. Nothing was changed."
      : `More than one PostgreSQL service has a migrated generation (${migrated.map((entry) => entry.service.name).join(", ")}). Nothing was changed.`,
    {
      hint:
        only === undefined
          ? "Run `opscrew db retire-source` only after a PostgreSQL image rebuild cutover has finished."
          : `Name the database, for example \`${RETIRE_COMMAND} ${only.service.name}\`.`,
    },
  );
}

/** The parent directory scanned for retained artifacts, and whether the generation uses private layout. */
export function retireScanRoot(
  app: string,
  service: string,
  generation: string,
): { scanRoot: string; isPrivate: boolean; liveFolder: string } {
  const liveFolder = postgresGenerationFolder(app, service, generation);
  const isPrivate = generation.startsWith("private-");
  const scanRoot = isPrivate ? `/srv/data/.opscrew-rebuild.${app}.${service}` : `/srv/data/${app}`;
  return { scanRoot, isPrivate, liveFolder };
}

/**
 * Whether `childName` inside `scanRoot` is an allowed retained artifact name (and NEVER the live
 * generation, NEVER the `<service>` fence marker, NEVER a dot-traversal).
 */
export function isAllowedRetainedName(
  service: string,
  childName: string,
  isPrivate: boolean,
): boolean {
  if (childName.includes("/") || childName === "." || childName === "..") return false;
  if (isPrivate) {
    if (childName.startsWith("live-")) return false;
    return (
      childName === "data" ||
      childName === "source.dump" ||
      childName === "receipt" ||
      childName === "identity" ||
      childName === "container" ||
      childName === "archive.sha256" ||
      /^(?:cutover|window|returned)-[0-9a-f]{64}$/.test(childName)
    );
  }
  if (childName === service) return false;
  if (childName.startsWith(`${service}.pgvector-17-`)) return false;
  return (
    childName === `${service}.pgvector-17` ||
    childName === `.opscrew-rebuild-${service}.dump` ||
    new RegExp(`^${service}\\.original-[0-9a-f]{64}$`).test(childName)
  );
}

/**
 * Read-only scan script: verifies the running container of `service`, checks `pg_isready`, lists
 * all bind mounts of all running containers, and measures every allowlisted retained artifact in
 * `scanRoot` using an isolated readonly container with `DAC_OVERRIDE` (so `0700` postgres-owned
 * directories are measured accurately without host root).
 */
export function retireScanScript(app: string, service: string, generation: string): string {
  if (!AppNameSchema.safeParse(app).success || !NAME.test(service)) {
    throw new Error(`Not an app or service name: ${JSON.stringify([app, service])}`);
  }
  const { scanRoot, isPrivate } = retireScanRoot(app, service, generation);
  const matcher = isPrivate
    ? [
        'case "$base" in',
        "  live-*) continue ;;",
        "  data|source.dump|receipt|identity|container|archive.sha256) ;;",
        "  cutover-*|window-*|returned-*) ;;",
        "  *) continue ;;",
        "esac",
      ].join("\n")
    : [
        'case "$base" in',
        `  ${shellQuote(`${service}.pgvector-17`)}|${shellQuote(`.opscrew-rebuild-${service}.dump`)}|${shellQuote(`${service}.original-`)}*) ;;`,
        "  *) continue ;;",
        "esac",
      ].join("\n");
  const innerScan = [
    "set -eu",
    "for entry in /scan/* /scan/.*; do",
    '  [ -e "$entry" ] || continue',
    '  [ ! -L "$entry" ] || continue',
    `  base="\${entry#/scan/}"`,
    '  [ "$base" != "." ] && [ "$base" != ".." ] || continue',
    matcher,
    '  if [ -d "$entry" ]; then kind=dir; else kind=file; fi',
    '  bytes="$(du -sb "$entry" | awk \'{ print $1 }\')"',
    '  printf "artifact=%s|%s|%s\\n" "$base" "$kind" "$bytes"',
    "done",
  ].join("\n");

  return [
    "set -eu",
    `ids="$(docker ps --no-trunc -q --filter label=com.docker.compose.project=${app} --filter label=com.docker.compose.service=${service})" || exit 3`,
    `n="$(printf '%s\\n' "$ids" | grep -c . || true)"`,
    'echo "containers=$n"',
    '[ "$n" = 1 ] || exit 0',
    'id="$ids"',
    'echo "container=$id"',
    `img="$(docker inspect -f '{{.Config.Image}}' "$id")" || exit 3`,
    'echo "image=$img"',
    `mount="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "${PG17_DATA_DIR}"}}{{.Type}}:{{.Source}}{{end}}{{end}}' "$id")" || exit 3`,
    'echo "dataMount=$mount"',
    'if docker exec "$id" pg_isready -q -h 127.0.0.1 -U app -d app >/dev/null 2>&1; then echo ready=yes; else echo ready=no; fi',
    'running="$(docker ps -q)" || exit 3',
    'if [ -n "$running" ]; then',
    `  docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}activeMount={{.Source}}{{println}}{{end}}{{end}}' $running || exit 3`,
    "fi",
    `if [ -d ${shellQuote(scanRoot)} ] && [ ! -L ${shellQuote(scanRoot)} ]; then`,
    `  docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges --mount ${shellQuote(`type=bind,source=${scanRoot},target=/scan,readonly`)} --entrypoint sh ${shellQuote(IMAGES.busybox.ref)} -c ${shellQuote(innerScan)} || exit 3`,
    "fi",
  ].join("\n");
}

function scanError(service: string, why: string): OpsCrewError {
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not inspect ${service} on the app's server to plan source retirement: ${why}. Nothing was changed.`,
    {
      hint: `Check that ${service} runs (\`docker compose ps ${service}\` in the app's folder on the server), then run the command again.`,
    },
  );
}

/** Parses stdout from {@link retireScanScript}, filtering strictly with {@link isAllowedRetainedName}. */
export function parseRetireScan(
  app: string,
  service: string,
  generation: string,
  stdout: string,
): RetireScan {
  const { scanRoot, isPrivate } = retireScanRoot(app, service, generation);
  const single = new Map<string, string>();
  const activeMounts: string[] = [];
  const artifacts: RetainedArtifact[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const at = line.indexOf("=");
    if (at <= 0) throw scanError(service, "its output was not what OpsCrew expects");
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    if (key === "activeMount") {
      if (value.length > 0) activeMounts.push(value);
    } else if (key === "artifact") {
      const parts = value.split("|");
      if (parts.length !== 3) throw scanError(service, "its output was not what OpsCrew expects");
      const [name, kind, rawBytes] = parts;
      if (
        name === undefined ||
        (kind !== "dir" && kind !== "file") ||
        rawBytes === undefined ||
        !/^\d+$/.test(rawBytes)
      ) {
        throw scanError(service, "its output was not what OpsCrew expects");
      }
      if (!isAllowedRetainedName(service, name, isPrivate)) continue;
      artifacts.push({
        name,
        path: `${scanRoot}/${name}`,
        kind,
        sizeBytes: Number(rawBytes),
      });
    } else if (single.has(key)) {
      throw scanError(service, "its output was not what OpsCrew expects");
    } else {
      single.set(key, value);
    }
  }
  const containersRaw = single.get("containers") ?? "";
  if (!/^\d+$/.test(containersRaw)) {
    throw scanError(service, "its output was not what OpsCrew expects");
  }
  const containers = Number(containersRaw);
  if (containers !== 1) {
    return { containers, activeMounts: [], artifacts: [] };
  }
  artifacts.sort((a, b) => a.path.localeCompare(b.path));
  const parsed = RetireScanSchema.safeParse({
    containers,
    container: single.get("container"),
    image: single.get("image"),
    dataMount: single.get("dataMount"),
    ready: single.get("ready"),
    activeMounts: [...new Set(activeMounts)].sort(),
    artifacts,
  });
  if (!parsed.success) throw scanError(service, "its output was not what OpsCrew expects");
  return parsed.data;
}

/** Verifies the new generation is live and safe, refusing before any approval or deletion otherwise. */
export function verifyLiveGeneration(scan: RetireScan, service: string, liveFolder: string): void {
  if (scan.containers !== 1 || scan.container === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The new generation of ${service} is not verified live (${scan.containers} running containers found instead of 1). OpsCrew deletes nothing until the new generation is verified live. Nothing was changed.`,
    );
  }
  if (scan.image === undefined || pgvectorImage(scan.image) === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service} is not running OpsCrew's pinned pgvector image (${IMAGES.pgvector.ref}). OpsCrew deletes nothing until the new generation is verified live. Nothing was changed.`,
    );
  }
  if (scan.dataMount !== `bind:${liveFolder}`) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service} does not mount its verified generation folder (${liveFolder}) at ${PG17_DATA_DIR}. OpsCrew deletes nothing until the new generation is verified live. Nothing was changed.`,
    );
  }
  if (scan.ready !== "yes") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The new generation of ${service} did not pass pg_isready. OpsCrew deletes nothing until the new generation is verified live. Nothing was changed.`,
    );
  }
  for (const artifact of scan.artifacts) {
    if (artifact.path === liveFolder) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Refused: candidate path ${artifact.path} matches the live generation folder. Nothing was changed.`,
      );
    }
    const mounted = scan.activeMounts.some(
      (mount) =>
        mount === artifact.path ||
        mount.startsWith(`${artifact.path}/`) ||
        artifact.path.startsWith(`${mount}/`),
    );
    if (mounted) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Refused: retained path ${artifact.path} is currently mounted by a running container. Nothing was changed.`,
      );
    }
  }
}

export interface RetirePlan {
  service: string;
  generation: string;
  liveFolder: string;
  container: string;
  artifacts: RetainedArtifact[];
  totalBytes: number;
  lines: string[];
  hash: string;
}

/** Builds the deterministic SHA-256 hash-bound source-retirement plan. */
export function buildRetirePlan(input: {
  plan: DeployPlan;
  environment: string;
  service: string;
  generation: string;
  liveFolder: string;
  container: string;
  /** The image the live container runs, as {@link verifyLiveGeneration} accepted it. */
  image: string;
  artifacts: readonly RetainedArtifact[];
  isPrivate: boolean;
}): RetirePlan {
  const artifacts = [...input.artifacts].sort((a, b) => a.path.localeCompare(b.path));
  const totalBytes = artifacts.reduce((sum, item) => sum + item.sizeBytes, 0);
  const lines = [
    `Retire retained PostgreSQL rebuild artifacts for ${input.service} of ${input.plan.app.name} (generation ${input.generation}).`,
    `Verified live database: container ${input.container.slice(0, 12)} running ${input.image}, mounting ${input.liveFolder} at ${PG17_DATA_DIR} (pg_isready passed).`,
    "Retained folders and archives to remove permanently:",
    ...artifacts.map(
      (item) =>
        `  - ${item.path} (${item.kind === "dir" ? "folder" : "archive/file"}, ${bytesText(item.sizeBytes)} / ${item.sizeBytes} bytes)`,
    ),
    `Total disk space to reclaim: ${bytesText(totalBytes)} (${totalBytes} bytes).`,
    `Untouched: live generation ${input.liveFolder}${input.isPrivate ? " and the fenced host-owned original directory" : ` and the source fence marker /srv/data/${input.plan.app.name}/${input.service}`}.`,
    "This deletion is permanent: after retiring the retained source cluster and archives, you cannot roll back to the pre-cutover cluster.",
  ];
  const hash = sha256Hex(
    canonicalJson({
      kind: "postgres-retire-source",
      version: RETIRE_PLAN_VERSION,
      app: input.plan.app.name,
      environment: input.environment,
      server: APP_SERVER,
      service: input.service,
      generation: input.generation,
      liveFolder: input.liveFolder,
      container: input.container,
      artifacts: artifacts.map((item) => ({
        name: item.name,
        path: item.path,
        kind: item.kind,
        sizeBytes: item.sizeBytes,
      })),
      lines,
    }),
  );
  return {
    service: input.service,
    generation: input.generation,
    liveFolder: input.liveFolder,
    container: input.container,
    artifacts,
    totalBytes,
    lines,
    hash,
  };
}

/**
 * Generates the isolated removal script for ONLY the exact approved child names in `scanRoot`.
 * Acquires `.start.lock`, re-verifies the live container & mount & `pg_isready`, verifies none of
 * the target paths is mounted by a running container, removes only the approved child names inside
 * an isolated `--network none --read-only` container with `DAC_OVERRIDE`, and verifies all removed
 * paths are absent while `liveFolder` and `pg_isready` remain healthy.
 */
export function retireRemoveScript(input: {
  plan: DeployPlan;
  service: string;
  generation: string;
  container: string;
  /** The approved plan's: the script stops when the container runs another one. */
  image: string;
  artifacts: readonly RetainedArtifact[];
}): string {
  const { plan, service, generation, container, image, artifacts } = input;
  if (
    !AppNameSchema.safeParse(plan.app.name).success ||
    !NAME.test(service) ||
    !HEX.test(container)
  ) {
    throw new Error("Invalid PostgreSQL source-retirement identity.");
  }
  const { scanRoot, isPrivate, liveFolder } = retireScanRoot(plan.app.name, service, generation);
  for (const item of artifacts) {
    if (
      !isAllowedRetainedName(service, item.name, isPrivate) ||
      item.path !== `${scanRoot}/${item.name}`
    ) {
      throw new Error(`Refused to remove non-allowlisted path: ${JSON.stringify(item.path)}`);
    }
  }
  const names = artifacts.map((item) => item.name);
  const innerRemove = [
    "set -eu",
    'for name in "$@"; do',
    '  case "$name" in (*/*|.|..) exit 1 ;; esac',
    ...(isPrivate
      ? ['  case "$name" in (live-*) exit 1 ;; esac']
      : [`  [ "$name" != ${shellQuote(service)} ] || exit 1`]),
    '  target="/target/$name"',
    '  [ ! -L "$target" ] || exit 1',
    '  if [ -e "$target" ]; then rm -rf -- "$target"; fi',
    '  [ ! -e "$target" ] && [ ! -L "$target" ] || exit 1',
    "done",
  ].join("\n");

  const mountChecks = artifacts.map(
    (item) =>
      `! printf '%s\\n' "$active_mounts" | grep -Fqx ${shellQuote(item.path)} || { echo 'A retained path is mounted by a running container.' >&2; exit 1; }`,
  );

  return [
    "set -eu",
    `cd ${shellQuote(appDir(plan))}`,
    "exec 7>.start.lock",
    "flock -n 7 || { echo 'Another deployment or snapshot owns the application lock.' >&2; exit 1; }",
    `ids="$(docker ps --no-trunc -q --filter label=com.docker.compose.project=${plan.app.name} --filter label=com.docker.compose.service=${service})" || exit 1`,
    `[ "$ids" = ${shellQuote(container)} ] || { echo 'The live PostgreSQL container changed after approval.' >&2; exit 1; }`,
    `[ "$(docker inspect -f '{{.Config.Image}}' ${shellQuote(container)})" = ${shellQuote(image)} ] || exit 1`,
    `[ "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "${PG17_DATA_DIR}"}}{{.Type}}:{{.Source}}{{end}}{{end}}' ${shellQuote(container)})" = ${shellQuote(`bind:${liveFolder}`)} ] || exit 1`,
    `docker exec ${shellQuote(container)} pg_isready -q -h 127.0.0.1 -U app -d app || exit 1`,
    `[ -d ${shellQuote(scanRoot)} ] && [ ! -L ${shellQuote(scanRoot)} ] && [ "$(readlink -f ${shellQuote(scanRoot)})" = ${shellQuote(scanRoot)} ] || exit 1`,
    'running="$(docker ps -q)" || exit 1',
    `active_mounts="$(if [ -n "$running" ]; then docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}{{println}}{{end}}{{end}}' $running; fi)"`,
    ...mountChecks,
    `docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges --mount ${shellQuote(`type=bind,source=${scanRoot},target=/target`)} --entrypoint sh ${shellQuote(IMAGES.busybox.ref)} -c ${shellQuote(innerRemove)} sh ${names.map(shellQuote).join(" ")}`,
    `[ -d ${shellQuote(liveFolder)} ] || exit 1`,
    `docker exec ${shellQuote(container)} pg_isready -q -h 127.0.0.1 -U app -d app || exit 1`,
    `printf 'retired %s\\n' ${names.length}`,
  ].join("\n");
}

async function runScan(
  remote: RemoteExec,
  app: string,
  service: string,
  generation: string,
  redact: (text: string) => string,
): Promise<RetireScan> {
  const result = await remote.run("sh -s", {
    input: `${retireScanScript(app, service, generation)}\n`,
    timeoutMs: SCAN_MS,
  });
  if (result.timedOut === true) {
    throw scanError(service, "it did not finish within 2 minutes");
  }
  if (result.exitCode !== 0) {
    const detail = redact(withoutData(result.stderr).trim()).slice(0, STDERR_LIMIT);
    throw scanError(service, detail === "" ? `exit code ${result.exitCode}` : detail);
  }
  return parseRetireScan(app, service, generation, result.stdout);
}

/**
 * `opscrew db retire-source [<db>]`: retires retained pre-cutover PostgreSQL folders and archives
 * after verifying the new generation is live and no rebuild checkpoint or deploy pause is open.
 */
export async function retirePostgresSource(
  deps: PhaseDeps,
  options: RetirePostgresSourceOptions = {},
): Promise<RetirePostgresSourceResult> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  refuseDatabaseOnCloud(plan, "retire a database's old copy");
  if (!hasDeployment(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The plan records no deployment yet. Nothing was changed.",
    );
  }
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Retiring retained PostgreSQL rebuild sources covers only a cloud server OpsCrew created or your own Linux server with Docker Compose (not ${plan.target.provider}). Nothing was changed.`,
    );
  }
  if (plan.move !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A move of ${plan.move.service} is in progress. Finish the move before retiring retained PostgreSQL sources. Nothing was changed.`,
    );
  }

  const { service, generation } = chooseMigratedPostgres(plan, options.db);
  if (service.server !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service.name} runs on extra server ${service.server}, and PostgreSQL source retirement covers the app server only. Nothing was changed.`,
    );
  }
  const kept = (await readStrict(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  if (kept.postgresDataGenerations?.[service.name] !== generation) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This machine has no matching verified PostgreSQL data generation recorded for ${service.name} in local generated values. OpsCrew deletes nothing until the cutover generation has been verified locally. Nothing was changed.`,
      {
        hint: `Run \`${RETIRE_COMMAND}\` from the machine that completed the PostgreSQL cutover (or recover the environment's local generated values first).`,
      },
    );
  }

  const again = await againCommand(deps, RETIRE_COMMAND, options.db);
  const checkNoOpenRebuild = async (remote: RemoteExec) => {
    const localPending = await pendingPostgresRelease(deps);
    if (localPending !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A PostgreSQL rebuild checkpoint is still open on this machine (${localPending.service}). Finish or cancel the rebuild with \`npx opscrew provision\` before retiring retained source artifacts. Nothing was changed.`,
      );
    }
    const remotePending = await hostCheckpoint(remote, plan);
    if (remotePending !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A PostgreSQL rebuild checkpoint is still open on the server (${remotePending.service}). Finish or cancel the rebuild with \`npx opscrew provision\` before retiring retained source artifacts. Nothing was changed.`,
      );
    }
    if (onGitHub(plan.cicd)) {
      const git = await requireGitRepo(deps);
      const github = await setupGitHub(deps, git, options.services ?? {});
      const pause = await deployPauseOf(github, plan);
      if (pause?.reason === "postgres-rebuild") {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "A PostgreSQL rebuild deploy pause is still open in GitHub. Finish or cancel the rebuild so deployments resume before retiring retained source artifacts. Nothing was changed.",
        );
      }
    }
  };

  const remote = options.services?.postgresRebuildRemote
    ? await options.services.postgresRebuildRemote(plan)
    : await serverRemote(deps, plan, APP_SERVER);
  await checkNoOpenRebuild(remote);

  const { isPrivate, liveFolder } = retireScanRoot(plan.app.name, service.name, generation);
  deps.reporter.step(
    `Checking ${service.name}'s live generation and scanning retained rebuild artifacts (read-only)`,
  );
  const scan = await runScan(remote, plan.app.name, service.name, generation, (text) =>
    deps.redactor.redact(text),
  );
  verifyLiveGeneration(scan, service.name, liveFolder);

  if (scan.artifacts.length === 0) {
    deps.reporter.info(
      `No retained PostgreSQL rebuild folders or archives remain for ${service.name}. The live generation at ${liveFolder} is intact. Nothing was changed.`,
    );
    return {
      service: service.name,
      generation,
      liveFolder,
      retired: [],
      totalBytes: 0,
      alreadyClean: true,
    };
  }

  const { container, image } = scan;
  if (container === undefined || image === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The new generation of ${service.name} is not verified live. Nothing was changed.`,
    );
  }
  const retirePlan = buildRetirePlan({
    plan,
    environment: deps.paths.environment,
    service: service.name,
    generation,
    liveFolder,
    container,
    image,
    artifacts: scan.artifacts,
    isPrivate,
  });

  const decision = await deps.approvals.request({
    kind: "remote-exec",
    title: `Retire retained PostgreSQL rebuild folders and archives for ${service.name}`,
    details: [
      ...retirePlan.lines,
      `Typing ${service.name} approves it.`,
      `Source retirement hash: ${retirePlan.hash}`,
    ].join("\n"),
    planHash: retirePlan.hash,
    allowDestroy: true,
    confirmPhrase: service.name,
  });
  if (!decision.approved) {
    throw typedApprovalRefused(
      `Retained rebuild artifacts for ${service.name} were not removed`,
      decision.reason,
      again,
      service.name,
      retirePlan.hash,
    );
  }
  await deps.approvals.assertApprovedRemoteExec(retirePlan.hash);

  // Re-verify no open checkpoint/pause and re-scan before deleting anything.
  await checkNoOpenRebuild(remote);
  const freshScan = await runScan(remote, plan.app.name, service.name, generation, (text) =>
    deps.redactor.redact(text),
  );
  verifyLiveGeneration(freshScan, service.name, liveFolder);
  const { container: freshContainer, image: freshImage } = freshScan;
  if (freshContainer === undefined || freshImage === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The new generation of ${service.name} is not verified live. Nothing was changed.`,
    );
  }
  const freshPlan = buildRetirePlan({
    plan,
    environment: deps.paths.environment,
    service: service.name,
    generation,
    liveFolder,
    container: freshContainer,
    image: freshImage,
    artifacts: freshScan.artifacts,
    isPrivate,
  });
  if (freshPlan.hash !== retirePlan.hash) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The live container or retained rebuild artifacts for ${service.name} changed after approval. Run \`${again} --plan-only\` to generate a fresh plan. Nothing was changed.`,
    );
  }

  deps.reporter.step(
    `Removing ${retirePlan.artifacts.length} retained rebuild artifact${retirePlan.artifacts.length === 1 ? "" : "s"} for ${service.name}`,
  );
  const removeResult = await remote.run("sh -s", {
    input: `${retireRemoveScript({
      plan,
      service: service.name,
      generation,
      container: retirePlan.container,
      image,
      artifacts: retirePlan.artifacts,
    })}\n`,
    timeoutMs: REMOVE_MS,
  });
  if (
    removeResult.timedOut === true ||
    removeResult.exitCode !== 0 ||
    removeResult.stdout.trim() !== `retired ${retirePlan.artifacts.length}`
  ) {
    const detail = deps.redactor
      .redact(withoutData(removeResult.stderr).trim())
      .slice(0, STDERR_LIMIT);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Retiring retained rebuild artifacts for ${service.name} failed${detail ? `: ${detail}` : ""}.`,
      {
        hint: `Run \`${again} --plan-only\` to inspect which artifacts remain on the server.`,
      },
    );
  }

  await deps.audit.append({
    kind: "phase",
    actor: "opscrew",
    action: `retire retained PostgreSQL rebuild artifacts for ${service.name}`,
    phase: "provision",
    target: `server ${APP_SERVER}`,
    detail: `removed ${retirePlan.artifacts.length} path(s), ${bytesText(retirePlan.totalBytes)} reclaimed, hash ${retirePlan.hash}`,
  });

  deps.reporter.info(
    `Retired ${retirePlan.artifacts.length} retained rebuild artifact${retirePlan.artifacts.length === 1 ? "" : "s"} for ${service.name} (${bytesText(retirePlan.totalBytes)} reclaimed). The live generation at ${liveFolder} is intact.`,
  );
  return {
    service: service.name,
    generation,
    liveFolder,
    hash: retirePlan.hash,
    retired: retirePlan.artifacts,
    totalBytes: retirePlan.totalBytes,
  };
}
