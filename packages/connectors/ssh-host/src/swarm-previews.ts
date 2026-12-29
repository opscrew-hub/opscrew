// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts and Go templates for Docker CLI on remote host.
/**
 * Own Docker Swarm pull-request previews host-plan adapter over SSH (Feature 113, T11312,
 * FR-11314, ADR 0026, ADR 0045 addendum).
 *
 * Security & Constitution I/IV invariants:
 * - Hash-bound plan (`SwarmPreviewsHostPlan`, `swarmPreviewsPlanHash`) binds cluster ID,
 *   dataNodeId, app, strict `opscrew-<app>-pr-` stack prefix, max previews, lifetime, memory cap,
 *   every recipe file's SHA-256, the root-owned helper SHA-256, the SHA-256 manifest digest,
 *   sorted preview value key names (NEVER values), and GC systemd unit digests.
 * - Both `install` (ADR 0026 standing approval granting CI bounded create/update/delete rights)
 *   and `remove` require `approvedHash`, `allowDestroy: true`, and typed `confirmApp === plan.app`.
 * - Every mutating remote script starts with `SWARM_GUARD` verifying active Swarm manager,
 *   approved cluster ID, and approved `dataNodeId`.
 * - Preview values (`values.env`) flow strictly on stdin (base64-encoded), validated against
 *   `plan.valueNames` before anything is sent, and never appear in plans, argv, or logs.
 * - Teardown strips the forced-command key FIRST, removes the GC timer, and removes ONLY stacks
 *   strictly matching `^opscrew-<app>-pr-[1-9][0-9]{0,5}$` — never production or other stacks.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, isPlanHash, OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";
import { PublicKeyLineSchema } from "./types";

/** Schema version of {@link SwarmPreviewsHostPlan}. */
export const SWARM_PREVIEWS_PLAN_VERSION = 1;

/** Root-owned forced-command helper path on the Own Swarm manager. */
export const SWARM_PREVIEW_HELPER_PATH = "/usr/local/libexec/opscrew-swarm-preview";

/** Root-owned directory storing approved per-app SHA-256 recipe manifests. */
export const SWARM_PREVIEW_MANIFEST_DIR = "/etc/opscrew/swarm-previews";

const SWARM_PREVIEW_APP_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const SWARM_STACK_PREFIX_RE = /^opscrew-[a-z0-9][a-z0-9-]{0,30}-pr-$/;
const SWARM_PREVIEW_STACK_RE = /^opscrew-[a-z0-9][a-z0-9-]{0,30}-pr-[1-9][0-9]{0,5}$/;
const SWARM_EDGE_NET_RE = /^opscrew-[a-z0-9][a-z0-9-]{0,30}-preview-edge$/;
const SWARM_NODE_RE = /^[a-z0-9]{25}$/;
const SWARM_UNIT_RE = /^opscrew-swarm-preview-gc-[a-z0-9][a-z0-9-]{0,30}\.(service|timer)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REPOSITORY_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const RECIPE_REL_PATH_RE = /^(?:settings\.env|template\/[A-Za-z0-9._/-]+)$/;
const MAX_RECIPE_FILE_BYTES = 64 * 1024;
const MAX_VALUES_BYTES = 64 * 1024;

const SWARM_GUARD = (clusterId: string, dataNodeId: string) =>
  [
    "_info=\"$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}')\"",
    `if [ "$_info" != ${shellQuote(`active true ${clusterId} ${dataNodeId}`)} ]; then`,
    '  echo "This server is no longer the pinned manager node for the approved Swarm." >&2',
    "  exit 3",
    "fi",
  ].join("\n");

/** Command invoked on the Own Swarm manager for preview operations of `app`. */
export function swarmPreviewCommand(app: string): string {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm preview app name "${app}".`);
  }
  return `${SWARM_PREVIEW_HELPER_PATH} ${app}`;
}

/** Forced-command `authorized_keys` line for Own Swarm PR previews (ADR 0026, ADR 0045). */
export function swarmPreviewKeyLine(publicKey: string, repository: string, app: string): string {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm preview app name "${app}".`);
  }
  if (!REPOSITORY_RE.test(repository)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid GitHub repository "${repository}".`);
  }
  const key = PublicKeyLineSchema.parse(publicKey).trim().split(/\s+/).slice(0, 2).join(" ");
  return `restrict,command="${SWARM_PREVIEW_HELPER_PATH} ${app}" ${key} opscrew-swarm-preview:${repository}:${app}`;
}

function validateSafeRecipePath(rel: string): void {
  if (
    !RECIPE_REL_PATH_RE.test(rel) ||
    rel.includes("..") ||
    rel.startsWith("/") ||
    rel.endsWith("/") ||
    rel === "values.env" ||
    rel.includes("/.")
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Swarm preview recipe file name "${rel}" is not valid.`,
    );
  }
}

/** Read-only inspection facts of Own Swarm pull-request previews on a manager host. */
export interface SwarmPreviewsHostFacts {
  active: boolean;
  controlAvailable: boolean;
  clusterId?: string;
  nodeId?: string;
  /** Active stacks strictly matching `opscrew-<app>-pr-<N>`. */
  previewStacks: string[];
  /** All other stacks currently present on the Swarm (e.g., production stacks). */
  otherStacks: string[];
  hasHelper: boolean;
  hasManifest: boolean;
  hasGcTimer: boolean;
}

/**
 * Inspects an Own Swarm manager read-only for existing preview stacks (`opscrew-<app>-pr-<N>`),
 * non-preview stacks (for production-isolation checks), and installed preview helper/manifest/GC.
 */
export async function inspectSwarmPreviewsHost(
  remote: RemoteExec,
  app: string,
): Promise<SwarmPreviewsHostFacts> {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm preview app name "${app}".`);
  }
  const manifest = `${SWARM_PREVIEW_MANIFEST_DIR}/${app}.sha256`;
  const gcTimer = `/etc/systemd/system/opscrew-swarm-preview-gc-${app}.timer`;
  const script = [
    'echo "---SWARM---"',
    "docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}' 2>/dev/null || true",
    'echo "---STACKS---"',
    "docker stack ls --format '{{.Name}}' 2>/dev/null || true",
    'echo "---FILES---"',
    `[ -f ${shellQuote(SWARM_PREVIEW_HELPER_PATH)} ] && echo "HELPER=1" || echo "HELPER=0"`,
    `[ -f ${shellQuote(manifest)} ] && echo "MANIFEST=1" || echo "MANIFEST=0"`,
    `[ -f ${shellQuote(gcTimer)} ] && echo "GC_TIMER=1" || echo "GC_TIMER=0"`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 20_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not inspect Own Swarm previews on the manager (exit code ${res.exitCode}).`,
    );
  }
  const section = (name: string) => {
    const marker = `---${name}---`;
    const idx = res.stdout.indexOf(marker);
    if (idx < 0) return "";
    const rest = res.stdout.slice(idx + marker.length);
    const next = rest.indexOf("\n---");
    return (next < 0 ? rest : rest.slice(0, next)).trim();
  };
  const infoParts = section("SWARM").split(/\s+/).filter(Boolean);
  const active = infoParts[0] === "active";
  const controlAvailable = infoParts[1] === "true";
  const clusterId = infoParts[2] || undefined;
  const nodeId = infoParts[3] || undefined;

  const prefix = `opscrew-${app}-pr-`;
  const exactRe = new RegExp(`^opscrew-${app}-pr-[1-9][0-9]{0,5}$`);
  const allStacks = section("STACKS")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const previewStacks = allStacks.filter((s) => s.startsWith(prefix) && exactRe.test(s)).sort();
  const otherStacks = allStacks.filter((s) => !previewStacks.includes(s)).sort();

  const filesOut = section("FILES");
  return {
    active,
    controlAvailable,
    ...(clusterId === undefined ? {} : { clusterId }),
    ...(nodeId === undefined ? {} : { nodeId }),
    previewStacks,
    otherStacks,
    hasHelper: filesOut.includes("HELPER=1"),
    hasManifest: filesOut.includes("MANIFEST=1"),
    hasGcTimer: filesOut.includes("GC_TIMER=1"),
  };
}

/** Hash-bound host plan to install or remove Own Swarm pull-request previews (ADR 0026, ADR 0045). */
export const SwarmPreviewsHostPlanSchema = z.discriminatedUnion("action", [
  z.strictObject({
    schemaVersion: z.literal(SWARM_PREVIEWS_PLAN_VERSION),
    action: z.literal("install"),
    app: z.string().regex(SWARM_PREVIEW_APP_RE),
    stackPrefix: z.string().regex(SWARM_STACK_PREFIX_RE),
    edgeNetwork: z.string().regex(SWARM_EDGE_NET_RE),
    clusterId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    dataNodeId: z.string().regex(SWARM_NODE_RE),
    repository: z.string().regex(REPOSITORY_RE),
    cap: z.int().min(1).max(20),
    lifetimeDays: z.int().min(1).max(30),
    memoryCapMb: z.int().min(64),
    domain: z.string().regex(DOMAIN_RE),
    publicKey: PublicKeyLineSchema,
    helperSha256: z.string().regex(SHA256_RE),
    manifestSha256: z.string().regex(SHA256_RE),
    recipeFiles: z.record(z.string(), z.string().regex(SHA256_RE)),
    valueNames: z.array(z.string().regex(ENV_KEY_RE)),
    gcServiceName: z.string().regex(SWARM_UNIT_RE),
    gcServiceSha256: z.string().regex(SHA256_RE),
    gcTimerName: z.string().regex(SWARM_UNIT_RE),
    gcTimerSha256: z.string().regex(SHA256_RE),
    deleteData: z.literal(true),
  }),
  z.strictObject({
    schemaVersion: z.literal(SWARM_PREVIEWS_PLAN_VERSION),
    action: z.literal("remove"),
    app: z.string().regex(SWARM_PREVIEW_APP_RE),
    stackPrefix: z.string().regex(SWARM_STACK_PREFIX_RE),
    edgeNetwork: z.string().regex(SWARM_EDGE_NET_RE),
    clusterId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
    dataNodeId: z.string().regex(SWARM_NODE_RE),
    gcServiceName: z.string().regex(SWARM_UNIT_RE),
    gcTimerName: z.string().regex(SWARM_UNIT_RE),
    activePreviewStacks: z.array(z.string().regex(SWARM_PREVIEW_STACK_RE)),
    deleteData: z.literal(true),
  }),
]);
export type SwarmPreviewsHostPlan = z.output<typeof SwarmPreviewsHostPlanSchema>;

export interface PlanSwarmPreviewsInstallInput {
  app: string;
  clusterId: string;
  dataNodeId: string;
  repository: string;
  cap: number;
  lifetimeDays: number;
  memoryCapMb: number;
  domain: string;
  publicKey: string;
  helperScript: string;
  manifest: string;
  recipeFiles: Readonly<Record<string, string>>;
  valueNames: readonly string[];
  gcServiceName: string;
  gcServiceUnit: string;
  gcTimerName: string;
  gcTimerUnit: string;
}

/** Builds a deterministic, hash-bound plan to install Own Swarm PR previews on the manager. */
export function planSwarmPreviewsInstall(
  input: PlanSwarmPreviewsInstallInput,
): SwarmPreviewsHostPlan {
  if (!SWARM_PREVIEW_APP_RE.test(input.app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm preview app name "${input.app}".`);
  }
  const hashedFiles: Record<string, string> = {};
  for (const rel of Object.keys(input.recipeFiles).sort()) {
    validateSafeRecipePath(rel);
    const content = input.recipeFiles[rel] ?? "";
    if (Buffer.byteLength(content, "utf8") > MAX_RECIPE_FILE_BYTES) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Swarm preview recipe file ${rel} exceeds the 64 KiB limit.`,
      );
    }
    hashedFiles[rel] = sha256Hex(content);
  }
  if (
    !Object.hasOwn(hashedFiles, "settings.env") ||
    !Object.hasOwn(hashedFiles, "template/swarm-stack.yaml")
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Swarm preview recipe must include settings.env and template/swarm-stack.yaml.",
    );
  }
  const sortedNames = [...input.valueNames].sort();
  if (new Set(sortedNames).size !== sortedNames.length) {
    throw new OpsCrewError("INVALID_INPUT", "Preview value names contain duplicates.");
  }
  const parsed = SwarmPreviewsHostPlanSchema.safeParse({
    schemaVersion: SWARM_PREVIEWS_PLAN_VERSION,
    action: "install",
    app: input.app,
    stackPrefix: `opscrew-${input.app}-pr-`,
    edgeNetwork: `opscrew-${input.app}-preview-edge`,
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    repository: input.repository,
    cap: input.cap,
    lifetimeDays: input.lifetimeDays,
    memoryCapMb: input.memoryCapMb,
    domain: input.domain,
    publicKey: input.publicKey.trim().split(/\s+/).slice(0, 2).join(" "),
    helperSha256: sha256Hex(input.helperScript),
    manifestSha256: sha256Hex(input.manifest),
    recipeFiles: hashedFiles,
    valueNames: sortedNames,
    gcServiceName: input.gcServiceName,
    gcServiceSha256: sha256Hex(input.gcServiceUnit),
    gcTimerName: input.gcTimerName,
    gcTimerSha256: sha256Hex(input.gcTimerUnit),
    deleteData: true,
  });
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Own Swarm previews install plan: ${zodIssues(parsed.error, 4)}`,
    );
  }
  return parsed.data;
}

/** Builds a deterministic, hash-bound plan to tear down Own Swarm PR previews on the manager. */
export function planSwarmPreviewsRemove(input: {
  app: string;
  clusterId: string;
  dataNodeId: string;
  activePreviewStacks: readonly string[];
}): SwarmPreviewsHostPlan {
  if (!SWARM_PREVIEW_APP_RE.test(input.app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm preview app name "${input.app}".`);
  }
  const expectedPrefix = `opscrew-${input.app}-pr-`;
  const exactRe = new RegExp(`^opscrew-${input.app}-pr-[1-9][0-9]{0,5}$`);
  for (const stack of input.activePreviewStacks) {
    if (!stack.startsWith(expectedPrefix) || !exactRe.test(stack)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Refused out-of-prefix stack "${stack}" in Swarm preview removal plan (expected ${expectedPrefix}<number>).`,
      );
    }
  }
  const parsed = SwarmPreviewsHostPlanSchema.safeParse({
    schemaVersion: SWARM_PREVIEWS_PLAN_VERSION,
    action: "remove",
    app: input.app,
    stackPrefix: expectedPrefix,
    edgeNetwork: `opscrew-${input.app}-preview-edge`,
    clusterId: input.clusterId,
    dataNodeId: input.dataNodeId,
    gcServiceName: `opscrew-swarm-preview-gc-${input.app}.service`,
    gcTimerName: `opscrew-swarm-preview-gc-${input.app}.timer`,
    activePreviewStacks: [...new Set(input.activePreviewStacks)].sort(),
    deleteData: true,
  });
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Own Swarm previews remove plan: ${zodIssues(parsed.error, 4)}`,
    );
  }
  return parsed.data;
}

/** Canonical SHA-256 hash of a {@link SwarmPreviewsHostPlan} bound by human approval. */
export function swarmPreviewsPlanHash(plan: SwarmPreviewsHostPlan): string {
  return sha256Hex(canonicalJson(SwarmPreviewsHostPlanSchema.parse(plan)));
}

/** Validates `values.env` lines (`NAME=value`) and asserts sorted keys match `expectedNames` exactly. */
function validatePreviewValuesEnv(valuesEnv: string, expectedNames: readonly string[]): void {
  if (Buffer.byteLength(valuesEnv, "utf8") > MAX_VALUES_BYTES) {
    throw new OpsCrewError("INVALID_INPUT", "Preview values exceed the 64 KiB limit.");
  }
  const found: string[] = [];
  for (const rawLine of valuesEnv.split(/\r?\n/)) {
    if (rawLine === "") continue;
    const eq = rawLine.indexOf("=");
    if (eq <= 0) {
      throw new OpsCrewError("INVALID_INPUT", "Each preview value line must be NAME=value.");
    }
    const name = rawLine.slice(0, eq);
    if (!ENV_KEY_RE.test(name)) {
      throw new OpsCrewError("INVALID_INPUT", `Invalid preview value variable name "${name}".`);
    }
    found.push(name);
  }
  if (new Set(found).size !== found.length) {
    throw new OpsCrewError("INVALID_INPUT", "Preview values contain duplicate variable names.");
  }
  const sortedFound = [...found].sort();
  const sortedExpected = [...expectedNames].sort();
  if (
    sortedFound.length !== sortedExpected.length ||
    sortedFound.some((name, idx) => name !== sortedExpected[idx])
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The supplied preview values do not match the variable names bound in the approved plan.",
    );
  }
}

export interface ApplySwarmPreviewsOptions {
  /** SHA-256 hash of `plan` approved by the human operator (Constitution I). */
  approvedHash: string;
  /** Required for both install (ADR 0026 standing delete right) and remove. */
  allowDestroy: boolean;
  /** Typed confirmation phrase matching `plan.app`. */
  confirmApp: string;
  /** Required when `plan.action === "install"`. */
  files?: {
    helperScript: string;
    manifest: string;
    recipeFiles: Readonly<Record<string, string>>;
    gcServiceUnit: string;
    gcTimerUnit: string;
  };
  /** Preview `values.env` content streamed strictly on stdin (install only; empty string when no values). */
  valuesEnv?: string;
}

/**
 * Applies a hash-approved {@link SwarmPreviewsHostPlan} on the Own Swarm manager over SSH.
 * Refuses hash mismatch, missing `allowDestroy` / wrong `confirmApp`, tampered files, mismatched
 * value keys, or out-of-prefix stack names before executing anything remotely.
 */
export async function applySwarmPreviewsPlan(
  remote: RemoteExec,
  rawPlan: SwarmPreviewsHostPlan,
  options: ApplySwarmPreviewsOptions,
): Promise<void> {
  const plan = SwarmPreviewsHostPlanSchema.parse(rawPlan);
  const expectedPrefix = `opscrew-${plan.app}-pr-`;
  if (plan.stackPrefix !== expectedPrefix) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused out-of-prefix stackPrefix "${plan.stackPrefix}" (expected "${expectedPrefix}").`,
    );
  }
  const actualHash = swarmPreviewsPlanHash(plan);
  if (!isPlanHash(options.approvedHash) || options.approvedHash !== actualHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "Approved plan hash does not match the Own Swarm previews plan. Nothing was changed.",
    );
  }
  if (options.allowDestroy !== true || options.confirmApp !== plan.app) {
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      `Own Swarm previews ${plan.action} requires allowDestroy and typed confirmation "${plan.app}". Nothing was changed.`,
    );
  }

  const recipeDir = `${APPS_DIR}/${plan.app}/previews`;
  const manifestPath = `${SWARM_PREVIEW_MANIFEST_DIR}/${plan.app}.sha256`;
  const gcServicePath = `/etc/systemd/system/${plan.gcServiceName}`;
  const gcTimerPath = `/etc/systemd/system/${plan.gcTimerName}`;
  const keyMarker = `opscrew-swarm-preview:[^ ]*:${plan.app}$`;

  if (plan.action === "install") {
    const files = options.files;
    if (files === undefined) {
      throw new OpsCrewError("INVALID_INPUT", "Missing rendered files for Swarm previews install.");
    }
    if (sha256Hex(files.helperScript) !== plan.helperSha256) {
      throw new OpsCrewError("PLAN_HASH_MISMATCH", "Swarm preview helper script digest mismatch.");
    }
    if (sha256Hex(files.manifest) !== plan.manifestSha256) {
      throw new OpsCrewError("PLAN_HASH_MISMATCH", "Swarm preview manifest digest mismatch.");
    }
    if (
      sha256Hex(files.gcServiceUnit) !== plan.gcServiceSha256 ||
      sha256Hex(files.gcTimerUnit) !== plan.gcTimerSha256
    ) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        "Swarm preview GC systemd unit digest mismatch.",
      );
    }
    const planPaths = Object.keys(plan.recipeFiles).sort();
    const givenPaths = Object.keys(files.recipeFiles).sort();
    if (
      planPaths.length !== givenPaths.length ||
      planPaths.some(
        (p, i) =>
          p !== givenPaths[i] || sha256Hex(files.recipeFiles[p] ?? "") !== plan.recipeFiles[p],
      )
    ) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        "Swarm preview recipe files do not match the approved SHA-256 digests.",
      );
    }
    const valuesEnv = options.valuesEnv ?? "";
    validatePreviewValuesEnv(valuesEnv, plan.valueNames);

    const keyLine = swarmPreviewKeyLine(plan.publicKey, plan.repository, plan.app);
    // Stream values.env first as one base64 line on stdin, followed by each non-secret file payload.
    const stdinLines: string[] = [
      Buffer.from(valuesEnv, "utf8").toString("base64"),
      Buffer.from(files.helperScript, "utf8").toString("base64"),
      Buffer.from(files.manifest, "utf8").toString("base64"),
      Buffer.from(files.gcServiceUnit, "utf8").toString("base64"),
      Buffer.from(files.gcTimerUnit, "utf8").toString("base64"),
      ...planPaths.map((p) => Buffer.from(files.recipeFiles[p] ?? "", "utf8").toString("base64")),
    ];

    const writeRecipeLines = planPaths.flatMap((rel) => {
      const dest = `${recipeDir}/${rel}`;
      return [
        `IFS= read -r _b64`,
        `mkdir -p "$(dirname ${shellQuote(dest)})"`,
        `printf '%s' "$_b64" | base64 -d > ${shellQuote(`${dest}.tmp`)}`,
        `chmod 0644 ${shellQuote(`${dest}.tmp`)}`,
        `mv -f ${shellQuote(`${dest}.tmp`)} ${shellQuote(dest)}`,
      ];
    });

    const script = [
      "set -eu",
      SWARM_GUARD(plan.clusterId, plan.dataNodeId),
      `if ! docker network ls --format '{{.Name}}' | grep -Fxq ${shellQuote(plan.edgeNetwork)}; then`,
      `  docker network create --driver overlay ${shellQuote(plan.edgeNetwork)} >/dev/null`,
      "fi",
      `mkdir -p ${shellQuote(recipeDir)} ${shellQuote(`${recipeDir}/template`)} ${shellQuote(`${recipeDir}/state`)} ${shellQuote(`${recipeDir}/sites`)} ${shellQuote(SWARM_PREVIEW_MANIFEST_DIR)} "$(dirname ${shellQuote(SWARM_PREVIEW_HELPER_PATH)})"`,
      // Clean stale template files before writing the approved set.
      `rm -rf ${shellQuote(`${recipeDir}/template`)}`,
      `mkdir -p ${shellQuote(`${recipeDir}/template`)}`,
      // Line 1: values.env (0600, streamed on stdin only)
      "IFS= read -r _values_b64",
      `(umask 077 && printf '%s' "$_values_b64" | base64 -d > ${shellQuote(`${recipeDir}/values.env.tmp`)})`,
      `chmod 0600 ${shellQuote(`${recipeDir}/values.env.tmp`)}`,
      `mv -f ${shellQuote(`${recipeDir}/values.env.tmp`)} ${shellQuote(`${recipeDir}/values.env`)}`,
      // Line 2: helper script (0755)
      "IFS= read -r _helper_b64",
      `printf '%s' "$_helper_b64" | base64 -d > ${shellQuote(`${SWARM_PREVIEW_HELPER_PATH}.tmp`)}`,
      `chmod 0755 ${shellQuote(`${SWARM_PREVIEW_HELPER_PATH}.tmp`)}`,
      `mv -f ${shellQuote(`${SWARM_PREVIEW_HELPER_PATH}.tmp`)} ${shellQuote(SWARM_PREVIEW_HELPER_PATH)}`,
      // Line 3: root-owned SHA-256 manifest (0644)
      "IFS= read -r _manifest_b64",
      `printf '%s' "$_manifest_b64" | base64 -d > ${shellQuote(`${manifestPath}.tmp`)}`,
      `chmod 0644 ${shellQuote(`${manifestPath}.tmp`)}`,
      `mv -f ${shellQuote(`${manifestPath}.tmp`)} ${shellQuote(manifestPath)}`,
      // Lines 4-5: GC systemd service & timer
      "IFS= read -r _svc_b64",
      `printf '%s' "$_svc_b64" | base64 -d > ${shellQuote(`${gcServicePath}.tmp`)}`,
      `chmod 0644 ${shellQuote(`${gcServicePath}.tmp`)}`,
      `mv -f ${shellQuote(`${gcServicePath}.tmp`)} ${shellQuote(gcServicePath)}`,
      "IFS= read -r _tmr_b64",
      `printf '%s' "$_tmr_b64" | base64 -d > ${shellQuote(`${gcTimerPath}.tmp`)}`,
      `chmod 0644 ${shellQuote(`${gcTimerPath}.tmp`)}`,
      `mv -f ${shellQuote(`${gcTimerPath}.tmp`)} ${shellQuote(gcTimerPath)}`,
      // Remaining lines: approved recipe files
      ...writeRecipeLines,
      // Install forced-command SSH key line for the current login user's authorized_keys (preserving other keys).
      '_ssh_dir="$HOME/.ssh"',
      '_keys="$_ssh_dir/authorized_keys"',
      'mkdir -p "$_ssh_dir" && chmod 700 "$_ssh_dir"',
      'touch "$_keys" && chmod 600 "$_keys"',
      `grep -Ev ${shellQuote(keyMarker)} "$_keys" > "$_keys.tmp" || true`,
      `printf '%s\\n' ${shellQuote(keyLine)} >> "$_keys.tmp"`,
      'chmod 600 "$_keys.tmp" && mv -f "$_keys.tmp" "$_keys"',
      // Enable hourly GC timer if systemd is available.
      "if command -v systemctl >/dev/null 2>&1; then",
      "  systemctl daemon-reload",
      `  systemctl enable --now ${shellQuote(plan.gcTimerName)}`,
      "fi",
    ].join("\n");

    const res = await remote.run(script, {
      input: `${stdinLines.join("\n")}\n`,
      timeoutMs: 60_000,
    });
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Installing Own Swarm previews for "${plan.app}" failed (exit code ${res.exitCode}).`,
      );
    }
    return;
  }

  // action === "remove": revoke key FIRST, stop GC timer, remove ONLY opscrew-<app>-pr-<N> stacks, delete recipe/manifest.
  const removeStackLines = [
    `for _s in $(docker stack ls --format '{{.Name}}' 2>/dev/null || true); do`,
    `  case "$_s" in`,
    `    ${shellQuote(expectedPrefix)}*)`,
    `      _n="\${_s#${shellQuote(expectedPrefix)}}"`,
    '      case "$_n" in "" | 0* | *[!0-9]*) continue ;; esac',
    '      [ "${#_n}" -le 6 ] || continue',
    '      docker stack rm "$_s" >/dev/null || true',
    "      ;;",
    "  esac",
    "done",
  ];
  const script = [
    "set -eu",
    SWARM_GUARD(plan.clusterId, plan.dataNodeId),
    // 1. Revoke forced-command key first so no new CI request can arrive.
    '_keys="$HOME/.ssh/authorized_keys"',
    'if [ -f "$_keys" ]; then',
    `  grep -Ev ${shellQuote(keyMarker)} "$_keys" > "$_keys.tmp" || true`,
    '  chmod 600 "$_keys.tmp" && mv -f "$_keys.tmp" "$_keys"',
    "fi",
    // 2. Disable & remove GC timer/service.
    "if command -v systemctl >/dev/null 2>&1; then",
    `  systemctl disable --now ${shellQuote(plan.gcTimerName)} 2>/dev/null || true`,
    `  rm -f ${shellQuote(gcTimerPath)} ${shellQuote(gcServicePath)}`,
    "  systemctl daemon-reload || true",
    "else",
    `  rm -f ${shellQuote(gcTimerPath)} ${shellQuote(gcServicePath)}`,
    "fi",
    // 3. Remove ONLY preview stacks matching opscrew-<app>-pr-<N>.
    ...removeStackLines,
    // 4. Remove approved manifest and recipe folder.
    `rm -f ${shellQuote(manifestPath)}`,
    `rm -rf ${shellQuote(recipeDir)}`,
  ].join("\n");

  const res = await remote.run(script, { timeoutMs: 120_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Removing Own Swarm previews for "${plan.app}" failed (exit code ${res.exitCode}).`,
    );
  }
}
