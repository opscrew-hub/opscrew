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
 *   strictly matching `^opscrew-<app>-pr-[1-9][0-9]{0,5}$` whose every service and volume carries
 *   the app's preview label — never production or other stacks, whatever they are named.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, isPlanHash, OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { runAsRoot } from "./privilege";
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
const SSH_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REPOSITORY_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const RECIPE_REL_PATH_RE = /^(?:settings\.env|template\/[A-Za-z0-9._/-]+)$/;
/** The removal's exit code while Docker still uses something of a preview. */
const REMOVAL_LEFT = 75;
/** Twice the longest stop grace a plan can give (`deploy.drainSeconds`, 300) and Docker's own time. */
const REMOVAL_TIMEOUT_MS = 15 * 60_000;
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

/**
 * The label every service and volume of a preview's stack has, with the app's name (iac-templates'
 * `SWARM_PREVIEW_LABEL`).
 */
const SWARM_PREVIEW_LABEL = "dev.opscrew.preview";
const STACK_NAMESPACE = "com.docker.stack.namespace";

/**
 * Whether everything under a stack name is a preview of `app`, as the preview helper decides it: the
 * function ends with 1 when something isn't, and with 2 when Docker doesn't say.
 */
const OWNED = (app: string) =>
  [
    "owned() {",
    `  _in="label=${STACK_NAMESPACE}=$1"`,
    "  for _kind in service volume; do",
    '    _every="$(docker "$_kind" ls --quiet --filter "$_in")" || return 2',
    `    _ours="$(docker "$_kind" ls --quiet --filter "$_in" --filter ${shellQuote(`label=${SWARM_PREVIEW_LABEL}=${app}`)})" || return 2`,
    '    if [ "$(echo "$_every" | sort)" != "$(echo "$_ours" | sort)" ]; then return 1; fi',
    "  done",
    "}",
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
  /** The stacks of this app's previews: `opscrew-<app>-pr-<N>` with the app's label on all of it. */
  previewStacks: string[];
  /**
   * All other stacks currently present on the Swarm (excluding this app's preview edge stack), those
   * that only have a preview's name among them.
   */
  otherStacks: string[];
  hasHelper: boolean;
  hasManifest: boolean;
  hasGcTimer: boolean;
  hasEdgeStack: boolean;
  hasEdgeNetwork: boolean;
  hasKeyLine: boolean;
  helperSha256?: string;
  manifestSha256?: string;
  gcServiceSha256?: string;
  gcTimerSha256?: string;
  edgeStackSha256?: string;
  edgeCaddyfileSha256?: string;
  /** SHA-256 digest of installed `values.env` (L2, read-only local check — never placed in plans or logs). */
  valuesSha256?: string;
}

/**
 * Inspects an Own Swarm manager read-only for existing preview stacks (`opscrew-<app>-pr-<N>`),
 * non-preview stacks (for production-isolation checks), and installed preview helper/manifest/GC/edge digests.
 */
export async function inspectSwarmPreviewsHost(
  remote: RemoteExec,
  app: string,
  options: { sshUser?: string } = {},
): Promise<SwarmPreviewsHostFacts> {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm preview app name "${app}".`);
  }
  const sshUser = options.sshUser ?? "deploy";
  if (!SSH_USER_RE.test(sshUser)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid SSH login user "${sshUser}".`);
  }
  const manifest = `${SWARM_PREVIEW_MANIFEST_DIR}/${app}.sha256`;
  const gcService = `/etc/systemd/system/opscrew-swarm-preview-gc-${app}.service`;
  const gcTimer = `/etc/systemd/system/opscrew-swarm-preview-gc-${app}.timer`;
  const edgeDir = `${APPS_DIR}/${app}/previews/edge`;
  const edgeStack = `opscrew-${app}-preview-edge`;
  const keyMarker = `opscrew-swarm-preview:[^ ]*:${app}$`;
  const shaLine = (label: string, path: string) =>
    `[ -f ${shellQuote(path)} ] && printf '${label}=%s\\n' "$(sha256sum ${shellQuote(path)} 2>/dev/null | awk '{print $1}')" || echo "${label}="`;
  const script = [
    'echo "---SWARM---"',
    "docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}' 2>/dev/null || true",
    'echo "---STACKS---"',
    // A machine that is no manager has none to list, which its state above says.
    `_stacks="$(docker stack ls --format '{{.Name}}' 2>/dev/null)" || { [ "$(docker info --format '{{.Swarm.ControlAvailable}}' 2>/dev/null)" != true ] || exit 1; }`,
    'echo "$_stacks"',
    'echo "---FOREIGN---"',
    OWNED(app),
    `for _s in $(echo "$_stacks" | grep -E '^opscrew-${app}-pr-[1-9][0-9]{0,5}$' || true); do`,
    "  _own=0",
    '  owned "$_s" || _own=$?',
    '  case "$_own" in 0) ;; 1) echo "$_s" ;; *) exit 1 ;; esac',
    "done",
    'echo "---FILES---"',
    `[ -f ${shellQuote(SWARM_PREVIEW_HELPER_PATH)} ] && echo "HELPER=1" || echo "HELPER=0"`,
    `[ -f ${shellQuote(manifest)} ] && echo "MANIFEST=1" || echo "MANIFEST=0"`,
    `[ -f ${shellQuote(gcTimer)} ] && echo "GC_TIMER=1" || echo "GC_TIMER=0"`,
    `docker network ls --format '{{.Name}}' 2>/dev/null | grep -Fxq ${shellQuote(edgeStack)} && echo "EDGE_NET=1" || echo "EDGE_NET=0"`,
    `_h="$(getent passwd ${shellQuote(sshUser)} 2>/dev/null | cut -d: -f6 || true)"`,
    `if [ -n "$_h" ] && [ -f "$_h/.ssh/authorized_keys" ] && grep -Eq ${shellQuote(keyMarker)} "$_h/.ssh/authorized_keys" 2>/dev/null; then echo "KEY_LINE=1"; else echo "KEY_LINE=0"; fi`,
    shaLine("HELPER_SHA", SWARM_PREVIEW_HELPER_PATH),
    shaLine("MANIFEST_SHA", manifest),
    shaLine("GC_SVC_SHA", gcService),
    shaLine("GC_TMR_SHA", gcTimer),
    shaLine("EDGE_STACK_SHA", `${edgeDir}/swarm-stack.yaml`),
    shaLine("EDGE_CADDY_SHA", `${edgeDir}/Caddyfile`),
    `_val=${shellQuote(`${APPS_DIR}/${app}/previews/values.env`)}`,
    'if [ -f "$_val" ] && [ -r "$_val" ]; then printf \'VALUES_SHA=%s\\n\' "$(sha256sum "$_val" 2>/dev/null | awk \'{print $1}\')"; elif command -v sudo >/dev/null 2>&1; then printf \'VALUES_SHA=%s\\n\' "$(sudo -n sha256sum "$_val" 2>/dev/null | awk \'{print $1}\')"; else echo "VALUES_SHA="; fi',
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
  const names = (text: string) =>
    text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  const allStacks = names(section("STACKS"));
  const foreign = new Set(names(section("FOREIGN")));
  const previewStacks = allStacks
    .filter((s) => s.startsWith(prefix) && exactRe.test(s) && !foreign.has(s))
    .sort();
  const hasEdgeStack = allStacks.includes(edgeStack);
  const otherStacks = allStacks.filter((s) => !previewStacks.includes(s) && s !== edgeStack).sort();

  const filesOut = section("FILES");
  const readSha = (label: string): string | undefined => {
    const match = new RegExp(`^${label}=([0-9a-f]{64})$`, "m").exec(filesOut);
    return match?.[1];
  };
  const helperSha256 = readSha("HELPER_SHA");
  const manifestSha256 = readSha("MANIFEST_SHA");
  const gcServiceSha256 = readSha("GC_SVC_SHA");
  const gcTimerSha256 = readSha("GC_TMR_SHA");
  const edgeStackSha256 = readSha("EDGE_STACK_SHA");
  const edgeCaddyfileSha256 = readSha("EDGE_CADDY_SHA");
  const valuesSha256 = readSha("VALUES_SHA");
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
    hasEdgeStack,
    hasEdgeNetwork: filesOut.includes("EDGE_NET=1"),
    hasKeyLine: filesOut.includes("KEY_LINE=1"),
    ...(helperSha256 === undefined ? {} : { helperSha256 }),
    ...(manifestSha256 === undefined ? {} : { manifestSha256 }),
    ...(gcServiceSha256 === undefined ? {} : { gcServiceSha256 }),
    ...(gcTimerSha256 === undefined ? {} : { gcTimerSha256 }),
    ...(edgeStackSha256 === undefined ? {} : { edgeStackSha256 }),
    ...(edgeCaddyfileSha256 === undefined ? {} : { edgeCaddyfileSha256 }),
    ...(valuesSha256 === undefined ? {} : { valuesSha256 }),
  };
}

/** Hash-bound host plan to install or remove Own Swarm pull-request previews (ADR 0026, ADR 0045). */
export const SwarmPreviewsHostPlanSchema = z.discriminatedUnion("action", [
  z.strictObject({
    schemaVersion: z.literal(SWARM_PREVIEWS_PLAN_VERSION),
    action: z.literal("install"),
    app: z.string().regex(SWARM_PREVIEW_APP_RE),
    sshUser: z.string().regex(SSH_USER_RE),
    stackPrefix: z.string().regex(SWARM_STACK_PREFIX_RE),
    edgeNetwork: z.string().regex(SWARM_EDGE_NET_RE),
    edgeStackName: z.string().regex(SWARM_EDGE_NET_RE),
    edgeStackSha256: z.string().regex(SHA256_RE).optional(),
    edgeCaddyfileSha256: z.string().regex(SHA256_RE).optional(),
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
    sshUser: z.string().regex(SSH_USER_RE),
    stackPrefix: z.string().regex(SWARM_STACK_PREFIX_RE),
    edgeNetwork: z.string().regex(SWARM_EDGE_NET_RE),
    edgeStackName: z.string().regex(SWARM_EDGE_NET_RE),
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
  /** SSH login user whose `authorized_keys` receives the forced-command key (default `"deploy"`, B2). */
  sshUser?: string;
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
  /** Per-app preview edge stack YAML & Caddyfile (B1). */
  edgeStack?: {
    stackYaml: string;
    caddyfile: string;
  };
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
    sshUser: input.sshUser ?? "deploy",
    stackPrefix: `opscrew-${input.app}-pr-`,
    edgeNetwork: `opscrew-${input.app}-preview-edge`,
    edgeStackName: `opscrew-${input.app}-preview-edge`,
    ...(input.edgeStack === undefined
      ? {}
      : {
          edgeStackSha256: sha256Hex(input.edgeStack.stackYaml),
          edgeCaddyfileSha256: sha256Hex(input.edgeStack.caddyfile),
        }),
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
  sshUser?: string;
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
    sshUser: input.sshUser ?? "deploy",
    stackPrefix: expectedPrefix,
    edgeNetwork: `opscrew-${input.app}-preview-edge`,
    edgeStackName: `opscrew-${input.app}-preview-edge`,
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
    edgeStack?: {
      stackYaml: string;
      caddyfile: string;
    };
  };
  /** Preview `values.env` content streamed strictly on stdin (install only; empty string when no values). */
  valuesEnv?: string;
  /** Optional pinned Docker image for root execution when login uses Docker-group root privilege. */
  rootImage?: string;
}

/**
 * Applies a hash-approved {@link SwarmPreviewsHostPlan} on the Own Swarm manager over SSH.
 * Refuses hash mismatch, missing `allowDestroy` / wrong `confirmApp`, tampered files, mismatched
 * value keys, or out-of-prefix stack names before executing anything remotely.
 * @returns The stacks a removal left alone (`kept`): they have a preview's name, and something of
 * theirs is not this app's.
 */
export async function applySwarmPreviewsPlan(
  remote: RemoteExec,
  rawPlan: SwarmPreviewsHostPlan,
  options: ApplySwarmPreviewsOptions,
): Promise<{ kept: string[] }> {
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
    if (plan.edgeStackSha256 !== undefined || plan.edgeCaddyfileSha256 !== undefined) {
      if (
        files.edgeStack === undefined ||
        sha256Hex(files.edgeStack.stackYaml) !== plan.edgeStackSha256 ||
        sha256Hex(files.edgeStack.caddyfile) !== plan.edgeCaddyfileSha256
      ) {
        throw new OpsCrewError(
          "PLAN_HASH_MISMATCH",
          "Swarm preview edge stack files do not match the approved SHA-256 digests.",
        );
      }
    }

    const keyLine = swarmPreviewKeyLine(plan.publicKey, plan.repository, plan.app);
    const hasEdgeStack = files.edgeStack !== undefined;
    const edgeDir = `${recipeDir}/edge`;
    // Stream values.env first as one base64 line on stdin, followed by each payload.
    const stdinLines: string[] = [
      Buffer.from(valuesEnv, "utf8").toString("base64"),
      Buffer.from(files.helperScript, "utf8").toString("base64"),
      Buffer.from(files.manifest, "utf8").toString("base64"),
      Buffer.from(files.gcServiceUnit, "utf8").toString("base64"),
      Buffer.from(files.gcTimerUnit, "utf8").toString("base64"),
      ...(hasEdgeStack
        ? [
            Buffer.from(files.edgeStack?.stackYaml ?? "", "utf8").toString("base64"),
            Buffer.from(files.edgeStack?.caddyfile ?? "", "utf8").toString("base64"),
          ]
        : []),
      ...planPaths.map((p) => Buffer.from(files.recipeFiles[p] ?? "", "utf8").toString("base64")),
    ];

    const writeRecipeLines = planPaths.flatMap((rel) => {
      const dest = `${recipeDir}/${rel}`;
      return [
        `IFS= read -r _b64`,
        `install -d -m 0755 -o root -g root "$(dirname ${shellQuote(dest)})"`,
        `printf '%s' "$_b64" | base64 -d > ${shellQuote(`${dest}.tmp`)}`,
        `chown root:root ${shellQuote(`${dest}.tmp`)}`,
        `chmod 0644 ${shellQuote(`${dest}.tmp`)}`,
        `mv -f ${shellQuote(`${dest}.tmp`)} ${shellQuote(dest)}`,
      ];
    });

    const script = [
      "set -eu",
      SWARM_GUARD(plan.clusterId, plan.dataNodeId),
      `SSH_USER=${shellQuote(plan.sshUser)}`,
      '_h="$(getent passwd "$SSH_USER" | cut -d: -f6)"',
      'if [ -z "$_h" ] || [ "$_h" = / ]; then echo "The $SSH_USER user has no home directory." >&2; exit 1; fi',
      'if [ -L "$_h/.ssh" ]; then echo "$_h/.ssh is a symbolic link; OpsCrew does not follow it." >&2; exit 1; fi',
      `if [ -L ${shellQuote(SWARM_PREVIEW_HELPER_PATH)} ] || [ -L ${shellQuote(manifestPath)} ]; then echo "Preview helper or manifest path must not be a symbolic link." >&2; exit 1; fi`,
      `if ! docker network ls --format '{{.Name}}' | grep -Fxq ${shellQuote(plan.edgeNetwork)}; then`,
      `  docker network create --driver overlay ${shellQuote(plan.edgeNetwork)} >/dev/null`,
      "fi",
      `install -d -m 0755 -o root -g root ${shellQuote(recipeDir)} ${shellQuote(`${recipeDir}/template`)} ${shellQuote(SWARM_PREVIEW_MANIFEST_DIR)} "$(dirname ${shellQuote(SWARM_PREVIEW_HELPER_PATH)})"`,
      `install -d -m 0755 -o "$SSH_USER" -g "$SSH_USER" ${shellQuote(`${recipeDir}/state`)} ${shellQuote(`${recipeDir}/sites`)}`,
      // Clean stale template files before writing the approved set.
      `rm -rf ${shellQuote(`${recipeDir}/template`)}`,
      `install -d -m 0755 -o root -g root ${shellQuote(`${recipeDir}/template`)}`,
      // Line 1: values.env (0600, owned by SSH_USER, streamed on stdin only)
      "IFS= read -r _values_b64",
      `(umask 077 && printf '%s' "$_values_b64" | base64 -d > ${shellQuote(`${recipeDir}/values.env.tmp`)})`,
      `chown "$SSH_USER:$SSH_USER" ${shellQuote(`${recipeDir}/values.env.tmp`)}`,
      `chmod 0600 ${shellQuote(`${recipeDir}/values.env.tmp`)}`,
      `mv -f ${shellQuote(`${recipeDir}/values.env.tmp`)} ${shellQuote(`${recipeDir}/values.env`)}`,
      // Line 2: root-owned helper script (0755)
      "IFS= read -r _helper_b64",
      `printf '%s' "$_helper_b64" | base64 -d > ${shellQuote(`${SWARM_PREVIEW_HELPER_PATH}.tmp`)}`,
      `chown root:root ${shellQuote(`${SWARM_PREVIEW_HELPER_PATH}.tmp`)}`,
      `chmod 0755 ${shellQuote(`${SWARM_PREVIEW_HELPER_PATH}.tmp`)}`,
      `mv -f ${shellQuote(`${SWARM_PREVIEW_HELPER_PATH}.tmp`)} ${shellQuote(SWARM_PREVIEW_HELPER_PATH)}`,
      // Line 3: root-owned SHA-256 manifest (0644)
      "IFS= read -r _manifest_b64",
      `printf '%s' "$_manifest_b64" | base64 -d > ${shellQuote(`${manifestPath}.tmp`)}`,
      `chown root:root ${shellQuote(`${manifestPath}.tmp`)}`,
      `chmod 0644 ${shellQuote(`${manifestPath}.tmp`)}`,
      `mv -f ${shellQuote(`${manifestPath}.tmp`)} ${shellQuote(manifestPath)}`,
      // Lines 4-5: root-owned GC systemd service & timer
      "IFS= read -r _svc_b64",
      `printf '%s' "$_svc_b64" | base64 -d > ${shellQuote(`${gcServicePath}.tmp`)}`,
      `chown root:root ${shellQuote(`${gcServicePath}.tmp`)}`,
      `chmod 0644 ${shellQuote(`${gcServicePath}.tmp`)}`,
      `mv -f ${shellQuote(`${gcServicePath}.tmp`)} ${shellQuote(gcServicePath)}`,
      "IFS= read -r _tmr_b64",
      `printf '%s' "$_tmr_b64" | base64 -d > ${shellQuote(`${gcTimerPath}.tmp`)}`,
      `chown root:root ${shellQuote(`${gcTimerPath}.tmp`)}`,
      `chmod 0644 ${shellQuote(`${gcTimerPath}.tmp`)}`,
      `mv -f ${shellQuote(`${gcTimerPath}.tmp`)} ${shellQuote(gcTimerPath)}`,
      // Optional preview edge stack (B1): write stack YAML and Caddyfile, and deploy.
      ...(hasEdgeStack
        ? [
            `install -d -m 0755 -o root -g root ${shellQuote(edgeDir)}`,
            "IFS= read -r _edge_yaml_b64",
            `printf '%s' "$_edge_yaml_b64" | base64 -d > ${shellQuote(`${edgeDir}/swarm-stack.yaml.tmp`)}`,
            `chown root:root ${shellQuote(`${edgeDir}/swarm-stack.yaml.tmp`)}`,
            `chmod 0644 ${shellQuote(`${edgeDir}/swarm-stack.yaml.tmp`)}`,
            `mv -f ${shellQuote(`${edgeDir}/swarm-stack.yaml.tmp`)} ${shellQuote(`${edgeDir}/swarm-stack.yaml`)}`,
            "IFS= read -r _edge_caddy_b64",
            `printf '%s' "$_edge_caddy_b64" | base64 -d > ${shellQuote(`${edgeDir}/Caddyfile.tmp`)}`,
            `chown root:root ${shellQuote(`${edgeDir}/Caddyfile.tmp`)}`,
            `chmod 0644 ${shellQuote(`${edgeDir}/Caddyfile.tmp`)}`,
            `mv -f ${shellQuote(`${edgeDir}/Caddyfile.tmp`)} ${shellQuote(`${edgeDir}/Caddyfile`)}`,
          ]
        : []),
      // Remaining lines: approved root-owned recipe files
      ...writeRecipeLines,
      // Deploy the per-app preview edge stack (B1)
      ...(hasEdgeStack
        ? [
            `docker stack deploy -c ${shellQuote(`${edgeDir}/swarm-stack.yaml`)} --prune --resolve-image always ${shellQuote(plan.edgeStackName)} >/dev/null`,
          ]
        : []),
      // Install forced-command SSH key line for SSH_USER via getent + install -o + symlink check (B2).
      'install -d -m 0700 -o "$SSH_USER" -g "$SSH_USER" "$_h/.ssh"',
      '_keys="$_h/.ssh/authorized_keys"',
      'if [ -L "$_keys" ]; then echo "$_keys is a symbolic link; OpsCrew does not follow it." >&2; exit 1; fi',
      'if [ -f "$_keys" ]; then',
      `  grep -Ev ${shellQuote(keyMarker)} "$_keys" > "$_keys.tmp" || true`,
      "else",
      '  : > "$_keys.tmp"',
      "fi",
      `printf '%s\\n' ${shellQuote(keyLine)} >> "$_keys.tmp"`,
      'chown "$SSH_USER:$SSH_USER" "$_keys.tmp" && chmod 0600 "$_keys.tmp" && mv -f "$_keys.tmp" "$_keys"',
      // Enable hourly GC timer if systemd is available.
      "if command -v systemctl >/dev/null 2>&1; then",
      "  systemctl daemon-reload",
      `  systemctl enable --now ${shellQuote(plan.gcTimerName)}`,
      "fi",
    ].join("\n");

    const res = await runAsRoot(remote, script, {
      input: `${stdinLines.join("\n")}\n`,
      timeoutMs: 60_000,
      ...(options.rootImage === undefined ? {} : { rootImage: options.rootImage }),
      privilegeError:
        "OpsCrew cannot become root on this Swarm manager, so it cannot install the root-owned preview helper and manifest there.",
    });
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Installing Own Swarm previews for "${plan.app}" failed (exit code ${res.exitCode}).`,
      );
    }
    return { kept: [] };
  }

  // action === "remove": revoke key FIRST, stop GC timer, remove ONLY opscrew-<app>-pr-<N> stacks + volumes,
  // remove preview edge stack + volumes + overlay network (B6), and delete recipe/manifest.
  const removeStackLines = [
    OWNED(plan.app),
    // The longest stop grace of the recipe's services (Docker's own is 10 seconds), and half a minute.
    `_stop="$(cat ${shellQuote(recipeDir)}/template/*.yaml 2>/dev/null | awk -v most=10 '/^[[:space:]]*stop_grace_period:/ { gsub(/[^0-9]/, "", $2); if ($2 + 0 > most) most = $2 + 0 } END { print most + 30 }')"`,
    '_kept=""',
    // Removes the stacks named and, once their containers are gone, their volumes. What Docker still
    // uses when the time is up is left, and named in _kept.
    "remove_stacks() {",
    '  for _s in "$@"; do docker stack rm "$_s" >/dev/null || true; done',
    "  _until=$(($(date +%s) + _stop))",
    '  for _s in "$@"; do',
    `    _ns="label=${STACK_NAMESPACE}=$_s"`,
    "    while :; do",
    '      _left="$(docker ps -aq --filter "$_ns")"',
    '      if [ -z "$_left" ]; then',
    '        _left="$(docker volume ls -q --filter "$_ns")"',
    '        if [ -n "$_left" ]; then docker volume rm $_left >/dev/null 2>&1 || true; fi',
    '        _left="$(docker volume ls -q --filter "$_ns")"',
    "      fi",
    '      if [ -z "$_left" ]; then break; fi',
    '      if [ "$(date +%s)" -ge "$_until" ]; then _kept="$_kept $_s"; break; fi',
    "      sleep 1",
    "    done",
    "  done",
    "}",
    // Each preview there is, and each whose stack is gone and whose volumes are not. What only has
    // a preview's name stays, and is named in _foreign. Without Docker's lists nothing is known, so
    // nothing more is removed.
    '_previews=""',
    '_foreign=""',
    `_stacks="$(docker stack ls --format '{{.Name}}')"`,
    `_volumes="$(docker volume ls --format '{{.Label "${STACK_NAMESPACE}"}}')"`,
    `for _s in $(printf '%s\\n%s\\n' "$_stacks" "$_volumes" | sort -u); do`,
    `  case "$_s" in`,
    `    ${shellQuote(expectedPrefix)}*)`,
    `      _n="\${_s#${shellQuote(expectedPrefix)}}"`,
    '      case "$_n" in "" | 0* | *[!0-9]*) continue ;; esac',
    '      [ "${#_n}" -le 6 ] || continue',
    "      _own=0",
    '      owned "$_s" || _own=$?',
    '      case "$_own" in',
    '        0) _previews="$_previews $_s" ;;',
    '        1) _foreign="$_foreign $_s" ;;',
    "        *) exit 1 ;;",
    "      esac",
    "      ;;",
    "  esac",
    "done",
    "remove_stacks $_previews",
  ];
  const script = [
    "set -eu",
    SWARM_GUARD(plan.clusterId, plan.dataNodeId),
    `SSH_USER=${shellQuote(plan.sshUser)}`,
    // 1. Revoke forced-command key first via getent + symlink check so no new CI request can arrive.
    '_h="$(getent passwd "$SSH_USER" 2>/dev/null | cut -d: -f6 || true)"',
    'if [ -n "$_h" ] && [ "$_h" != / ] && [ ! -L "$_h/.ssh" ] && [ -f "$_h/.ssh/authorized_keys" ] && [ ! -L "$_h/.ssh/authorized_keys" ]; then',
    '  _keys="$_h/.ssh/authorized_keys"',
    `  grep -Ev ${shellQuote(keyMarker)} "$_keys" > "$_keys.tmp" || true`,
    '  chown "$SSH_USER:$SSH_USER" "$_keys.tmp" && chmod 0600 "$_keys.tmp" && mv -f "$_keys.tmp" "$_keys"',
    "fi",
    // 2. Disable & remove GC timer/service.
    "if command -v systemctl >/dev/null 2>&1; then",
    `  systemctl disable --now ${shellQuote(plan.gcTimerName)} 2>/dev/null || true`,
    `  rm -f ${shellQuote(gcTimerPath)} ${shellQuote(gcServicePath)}`,
    "  systemctl daemon-reload || true",
    "else",
    `  rm -f ${shellQuote(gcTimerPath)} ${shellQuote(gcServicePath)}`,
    "fi",
    // 3. Remove ONLY preview stacks matching opscrew-<app>-pr-<N> and their named volumes (B6).
    ...removeStackLines,
    // 4. Remove the per-app preview edge stack, its volumes, and the preview edge overlay network (B6).
    `remove_stacks ${shellQuote(plan.edgeStackName)}`,
    `if docker network ls --format '{{.Name}}' 2>/dev/null | grep -Fxq ${shellQuote(plan.edgeNetwork)}; then`,
    `  docker network rm ${shellQuote(plan.edgeNetwork)} >/dev/null 2>&1 || true`,
    "fi",
    // 5. While something is left the recipe stays, so that the next run finds what to remove.
    `if [ -n "$_kept" ]; then printf 'left:%s\\n' "$_kept"; exit ${REMOVAL_LEFT}; fi`,
    // 6. Remove approved manifest and recipe folder.
    `rm -f ${shellQuote(manifestPath)}`,
    `rm -rf ${shellQuote(recipeDir)}`,
    `printf 'kept:%s\\n' "$_foreign"`,
  ].join("\n");

  const res = await runAsRoot(remote, script, {
    timeoutMs: REMOVAL_TIMEOUT_MS,
    ...(options.rootImage === undefined ? {} : { rootImage: options.rootImage }),
    privilegeError:
      "OpsCrew cannot become root on this Swarm manager, so it cannot remove the root-owned preview helper and manifest there.",
  });
  /** The stacks the script's last line names after `word`. */
  const named = (word: "left" | "kept") => {
    const last = res.stdout.trim().split("\n").at(-1) ?? "";
    if (!last.startsWith(`${word}:`)) return [];
    return last
      .slice(word.length + 1)
      .split(" ")
      .filter((name) => name === plan.edgeStackName || SWARM_PREVIEW_STACK_RE.test(name));
  };
  if (res.exitCode === REMOVAL_LEFT) {
    const left = named("left");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Docker still uses the containers or volumes of ${left.join(", ")}, so not all of the previews' data for "${plan.app}" is removed.`,
      { hint: "Run the same command again in a few minutes: it removes what is left." },
    );
  }
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Removing Own Swarm previews for "${plan.app}" failed (exit code ${res.exitCode}). GitHub can start none any more; some of them may be left.`,
      { hint: "Run the same command again once Docker answers on the manager." },
    );
  }
  return { kept: named("kept") };
}
