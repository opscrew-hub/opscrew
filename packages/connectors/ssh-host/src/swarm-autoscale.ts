// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts, systemd units, and Go templates for Docker CLI on remote host.
/**
 * Own Docker Swarm bounded autoscaler host-plan adapter over SSH (Feature 113, T11322,
 * FR-11324, FR-11325, FR-11328, Plan D11, ADR 0042 Swarm amendment, ADR 0045).
 *
 * Security & Constitution I/IV invariants:
 * - Installs `opscrew-swarm-autoscale@<app>.service` + `.timer`, root-owned recipe
 *   (`/etc/opscrew/swarm-autoscale/<app>.json`), root-owned SHA-256 drop-in
 *   (`/etc/systemd/system/opscrew-swarm-autoscale@<app>.service.d/10-recipe.conf`), and optional
 *   forced-command helper (`/usr/local/libexec/opscrew-swarm-scale <app>`) via a hash-approved
 *   `SwarmAutoscaleHostPlan`.
 * - Approval always requires `approvedHash === swarmAutoscalePlanHash(plan)` AND typed
 *   `confirmPhrase === "<app>-<env>"`; when `allowScaleInRemoval` is true, `allowDestroy: true`
 *   is also mandatory (Constitution Principle I, ADR 0042 point 6).
 * - Every remote mutating script runs `SWARM_GUARD` verifying active Swarm manager, approved
 *   cluster ID, and approved `dataNodeId`.
 * - Holds no cloud, registry, Portainer, or GitHub credential.
 * - Teardown stops/disables units, removes drop-in, recipe, and optional forced-command key
 *   cleanly while preserving `actions.log`.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { SWARM_GATE_SCRIPT, SWARM_GATE_SHA256 } from "@opscrew/controllers";
import { canonicalJson, isPlanHash, OpsCrewError, sha256Hex } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";
import { DEAD_HOLD } from "./swarm-hold";
import { PublicKeyLineSchema } from "./types";

/** Schema version of {@link SwarmAutoscaleHostPlan}. */
export const SWARM_AUTOSCALE_PLAN_VERSION = 1;

/** Root-owned directory storing approved per-app Swarm autoscaler recipes. */
export const SWARM_AUTOSCALE_RECIPE_DIR = "/etc/opscrew/swarm-autoscale";

/** Root-owned optional forced-command helper path on the Own Swarm manager. */
export const SWARM_AUTOSCALE_HELPER_PATH = "/usr/local/libexec/opscrew-swarm-scale";

/** Root-owned bundled Swarm scale-gate runtime script on the Own Swarm manager. */
export const SWARM_AUTOSCALE_GATE_SCRIPT_PATH = "/usr/local/libexec/opscrew-swarm-gate.mjs";

/** Systemd template unit names for the Own Swarm autoscaler. */
export const SWARM_AUTOSCALE_SERVICE_UNIT = "opscrew-swarm-autoscale@.service";
export const SWARM_AUTOSCALE_TIMER_UNIT = "opscrew-swarm-autoscale@.timer";

const APP_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const ENV_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const NODE_ID_RE = /^[a-z0-9]{25}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const SWARM_GUARD = (clusterId: string, dataNodeId: string) =>
  [
    "_info=\"$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}')\"",
    `if [ "$_info" != ${shellQuote(`active true ${clusterId} ${dataNodeId}`)} ]; then`,
    '  echo "This server is no longer the pinned manager node for the approved Swarm." >&2',
    "  exit 3",
    "fi",
  ].join("\n");

/** Instance service name for `app`: `opscrew-swarm-autoscale@<app>.service`. */
export function swarmAutoscaleServiceName(app: string): string {
  assertSafeName(app, APP_RE, "app");
  return `opscrew-swarm-autoscale@${app}.service`;
}

/** Instance timer name for `app`: `opscrew-swarm-autoscale@<app>.timer`. */
export function swarmAutoscaleTimerName(app: string): string {
  assertSafeName(app, APP_RE, "app");
  return `opscrew-swarm-autoscale@${app}.timer`;
}

/** Root-owned recipe path for `app`: `/etc/opscrew/swarm-autoscale/<app>.json`. */
export function swarmAutoscaleRecipePath(app: string): string {
  assertSafeName(app, APP_RE, "app");
  return `${SWARM_AUTOSCALE_RECIPE_DIR}/${app}.json`;
}

/** Root-owned SHA-256 drop-in path for `app`. */
export function swarmAutoscaleDropInPath(app: string): string {
  assertSafeName(app, APP_RE, "app");
  return `/etc/systemd/system/opscrew-swarm-autoscale@${app}.service.d/10-recipe.conf`;
}

/** Forced-command `authorized_keys` line for optional remote Swarm scale triggers. */
export function swarmAutoscaleKeyLine(publicKey: string, app: string): string {
  assertSafeName(app, APP_RE, "app");
  const key = PublicKeyLineSchema.parse(publicKey).trim().split(/\s+/).slice(0, 2).join(" ");
  return `restrict,command="${SWARM_AUTOSCALE_HELPER_PATH} ${app}" ${key} opscrew-swarm-scale:${app}`;
}

function assertSafeName(value: string, pattern: RegExp, label: string): void {
  if (!pattern.test(value)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm autoscaler ${label} name "${value}".`);
  }
}

/** Renders the systemd template service unit for Own Swarm autoscaling. */
export function renderOwnSwarmAutoscaleServiceUnit(): string {
  return [
    "[Unit]",
    "Description=OpsCrew bounded Docker Swarm autoscaler (%i)",
    "After=docker.service",
    "Requires=docker.service",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${SWARM_AUTOSCALE_HELPER_PATH} %i`,
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "ProtectSystem=strict",
    `ReadWritePaths=${APPS_DIR}/%i /var/run/docker.sock`,
    "",
  ].join("\n");
}

/** Renders the systemd template timer unit for Own Swarm autoscaling. */
export function renderOwnSwarmAutoscaleTimerUnit(intervalSeconds = 60): string {
  return [
    "[Unit]",
    "Description=OpsCrew bounded Docker Swarm autoscaler timer (%i)",
    "",
    "[Timer]",
    "OnBootSec=60s",
    `OnUnitActiveSec=${intervalSeconds}s`,
    "AccuracySec=5s",
    `Unit=opscrew-swarm-autoscale@%i.service`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
}

/** Renders the root-owned SHA-256 drop-in binding the approved recipe, gate script, and pinned node image into systemd. */
export function renderOwnSwarmAutoscaleDropIn(
  app: string,
  recipeSha256: string,
  gateScriptSha256: string = SWARM_GATE_SHA256,
  nodeImage = "node:24-alpine",
): string {
  assertSafeName(app, APP_RE, "app");
  if (!SHA256_RE.test(recipeSha256)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm autoscaler recipe SHA-256.");
  }
  if (!SHA256_RE.test(gateScriptSha256)) {
    throw new OpsCrewError("INVALID_INPUT", "Invalid Swarm autoscaler gate script SHA-256.");
  }
  // An image reference is printable ASCII; `%` and `\` would mean something to systemd.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(nodeImage)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Swarm autoscaler node image "${nodeImage}".`);
  }
  return [
    "[Service]",
    `Environment="OPSCREW_APP=${app}"`,
    `Environment="OPSCREW_RECIPE_PATH=${swarmAutoscaleRecipePath(app)}"`,
    `Environment="OPSCREW_RECIPE_SHA256=${recipeSha256}"`,
    `Environment="OPSCREW_GATE_SHA256=${gateScriptSha256}"`,
    `Environment="OPSCREW_NODE_IMAGE=${nodeImage}"`,
    "",
  ].join("\n");
}

/** Renders the root-owned scale-gate helper invoked by systemd or forced-command SSH. */
export function renderOwnSwarmAutoscaleHelperScript(): string {
  return [
    "#!/bin/sh",
    "# OpsCrew bounded Docker Swarm scale-gate helper (Feature 113, ADR 0042 Swarm amendment).",
    "# Verifies root-owned recipe and gate-script SHA-256 before executing a bounded replicas-only tick",
    "# inside the pinned Node.js Alpine container image.",
    "set -eu",
    'APP="${1:-}"',
    'case "$APP" in ""|*[!a-z0-9-]*) echo "Invalid app name." >&2; exit 2 ;; esac',
    `RECIPE="${SWARM_AUTOSCALE_RECIPE_DIR}/$APP.json"`,
    `GATE="${SWARM_AUTOSCALE_GATE_SCRIPT_PATH}"`,
    'DROPIN="/etc/systemd/system/opscrew-swarm-autoscale@$APP.service.d/10-recipe.conf"',
    "# L2-R2: load expected digests and pinned image from the root-owned drop-in when invoked via forced-command SSH.",
    'if [ -z "${OPSCREW_RECIPE_SHA256:-}" ] || [ -z "${OPSCREW_GATE_SHA256:-}" ] || [ -z "${OPSCREW_NODE_IMAGE:-}" ]; then',
    '  if [ -r "$DROPIN" ]; then',
    '    _read_env() { sed -n "s/^Environment=\\"$1=\\(.*\\)\\"$/\\1/p" "$DROPIN" | head -n 1; }',
    '    OPSCREW_RECIPE_SHA256="${OPSCREW_RECIPE_SHA256:-$(_read_env OPSCREW_RECIPE_SHA256)}"',
    '    OPSCREW_GATE_SHA256="${OPSCREW_GATE_SHA256:-$(_read_env OPSCREW_GATE_SHA256)}"',
    '    OPSCREW_NODE_IMAGE="${OPSCREW_NODE_IMAGE:-$(_read_env OPSCREW_NODE_IMAGE)}"',
    "  fi",
    "fi",
    'EXPECTED="${OPSCREW_RECIPE_SHA256:-}"',
    'EXPECTED_GATE="${OPSCREW_GATE_SHA256:-}"',
    'NODE_IMAGE="${OPSCREW_NODE_IMAGE:-}"',
    'if [ -z "$EXPECTED" ] || [ -z "$EXPECTED_GATE" ] || [ -z "$NODE_IMAGE" ] || [ ! -r "$RECIPE" ] || [ ! -r "$GATE" ]; then',
    '  echo "Missing approved recipe, gate script, or SHA-256 drop-in." >&2',
    "  exit 3",
    "fi",
    'ACTUAL="$(sha256sum "$RECIPE" | awk \'{print $1}\')"',
    'if [ "$ACTUAL" != "$EXPECTED" ]; then',
    '  echo "Refused: recipe SHA-256 mismatch (recipe-changed)." >&2',
    "  exit 4",
    "fi",
    'ACTUAL_GATE="$(sha256sum "$GATE" | awk \'{print $1}\')"',
    'if [ "$ACTUAL_GATE" != "$EXPECTED_GATE" ]; then',
    '  echo "Refused: gate script SHA-256 mismatch." >&2',
    "  exit 5",
    "fi",
    `LOCK="${APPS_DIR}/$APP/.swarm.lock"`,
    `STATE_DIR="${APPS_DIR}/$APP/.controllers"`,
    'mkdir -p "$STATE_DIR"',
    'exec 9>"$LOCK"',
    "flock -n 9 || exit 1",
    "# A snapshot, a restore or a rotation has the app's services scaled to 0 on purpose; one that was",
    "# cut off before it stopped anything lets go, and changes nothing more should it come back.",
    "_locked=1",
    ...DEAD_HOLD.trim().split("\n"),
    `HELD="${APPS_DIR}/$APP/.snapshots/.held"`,
    'if _dead_hold "$HELD"; then rm -f "$HELD" "$HELD-alive"; fi',
    'if [ -e "$HELD" ]; then',
    '  echo "The app is held by a snapshot, a restore or a rotation; nothing was scaled." >&2',
    "  exit 0",
    "fi",
    "exec docker run --rm --read-only --cap-drop ALL --tmpfs /tmp \\",
    '  -v "$RECIPE:/run/opscrew/recipe.json:ro" \\',
    '  -v "$GATE:/run/opscrew/swarm-gate.mjs:ro" \\',
    '  -v "/var/run/docker.sock:/var/run/docker.sock" \\',
    '  -v "$STATE_DIR:/var/lib/opscrew-scaler" \\',
    '  -e OPSCREW_STACK_NAME="opscrew-$APP" \\',
    "  -e OPSCREW_RECIPE_PATH=/run/opscrew/recipe.json \\",
    '  -e OPSCREW_RECIPE_SHA256="$EXPECTED" \\',
    "  -e OPSCREW_STATE_DIR=/var/lib/opscrew-scaler \\",
    "  -e OPSCREW_METRICS_MODE=local \\",
    '  "$NODE_IMAGE" node /run/opscrew/swarm-gate.mjs --once',
    "",
  ].join("\n");
}

/** Read-only inspection facts of Own Swarm autoscaling on a manager host. */
export interface SwarmAutoscaleHostFacts {
  readonly active: boolean;
  readonly controlAvailable: boolean;
  readonly clusterId?: string;
  readonly nodeId?: string;
  readonly installedRecipeSha256?: string;
  readonly installedGateSha256?: string;
  readonly hasDropIn: boolean;
  readonly hasTimer: boolean;
  readonly hasHelper: boolean;
}

/** Inspects an Own Swarm manager read-only for installed autoscaler units, recipe, and hash. */
export async function inspectSwarmAutoscaleHost(
  remote: RemoteExec,
  app: string,
): Promise<SwarmAutoscaleHostFacts> {
  assertSafeName(app, APP_RE, "app");
  const recipePath = swarmAutoscaleRecipePath(app);
  const dropInPath = swarmAutoscaleDropInPath(app);
  const timerName = swarmAutoscaleTimerName(app);
  const script = [
    'echo "---SWARM---"',
    "docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}} {{.Swarm.NodeID}}' 2>/dev/null || true",
    'echo "---FILES---"',
    `if [ -r ${shellQuote(recipePath)} ]; then sha256sum ${shellQuote(recipePath)} | awk '{print "RECIPE_SHA=" $1}'; else echo "RECIPE_SHA="; fi`,
    `if [ -r ${shellQuote(SWARM_AUTOSCALE_GATE_SCRIPT_PATH)} ]; then sha256sum ${shellQuote(SWARM_AUTOSCALE_GATE_SCRIPT_PATH)} | awk '{print "GATE_SHA=" $1}'; else echo "GATE_SHA="; fi`,
    `[ -f ${shellQuote(dropInPath)} ] && echo "DROPIN=1" || echo "DROPIN=0"`,
    `if systemctl is-enabled --quiet ${shellQuote(timerName)} 2>/dev/null || systemctl is-active --quiet ${shellQuote(timerName)} 2>/dev/null; then echo "TIMER=1"; else echo "TIMER=0"; fi`,
    `[ -f ${shellQuote(SWARM_AUTOSCALE_HELPER_PATH)} ] && [ -f ${shellQuote(SWARM_AUTOSCALE_GATE_SCRIPT_PATH)} ] && echo "HELPER=1" || echo "HELPER=0"`,
  ].join("\n");
  const res = await remote.run(script, { timeoutMs: 20_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not inspect Own Swarm autoscaler on the manager (exit code ${res.exitCode}).`,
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
  const filesMap = new Map<string, string>();
  for (const line of section("FILES").split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) filesMap.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const sha = filesMap.get("RECIPE_SHA") ?? "";
  const gateSha = filesMap.get("GATE_SHA") ?? "";
  return {
    active: infoParts[0] === "active",
    controlAvailable: infoParts[1] === "true",
    ...(infoParts[2] ? { clusterId: infoParts[2] } : {}),
    ...(infoParts[3] ? { nodeId: infoParts[3] } : {}),
    ...(SHA256_RE.test(sha) ? { installedRecipeSha256: sha } : {}),
    ...(SHA256_RE.test(gateSha) ? { installedGateSha256: gateSha } : {}),
    hasDropIn: filesMap.get("DROPIN") === "1",
    hasTimer: filesMap.get("TIMER") === "1",
    hasHelper: filesMap.get("HELPER") === "1",
  };
}

/** Hash-approved host plan for installing or removing the Own Swarm autoscaler. */
export interface SwarmAutoscaleHostPlan {
  readonly version: typeof SWARM_AUTOSCALE_PLAN_VERSION;
  readonly action: "install" | "remove";
  readonly app: string;
  readonly environment: string;
  readonly stackName: string;
  readonly clusterId: string;
  readonly dataNodeId: string;
  readonly confirmPhrase: string;
  readonly allowScaleInRemoval: boolean;
  readonly requiresAllowDestroy: boolean;
  readonly recipeSha256?: string;
  readonly dropInSha256?: string;
  readonly serviceUnitSha256?: string;
  readonly timerUnitSha256?: string;
  readonly helperSha256?: string;
  readonly gateScriptSha256?: string;
  readonly nodeImage?: string;
  readonly forcedCommandKeySha256?: string;
  readonly intervalSeconds?: number;
}

/** Deterministic SHA-256 hash of a {@link SwarmAutoscaleHostPlan} bound by `ApprovalGate`. */
export function swarmAutoscalePlanHash(plan: SwarmAutoscaleHostPlan): string {
  return sha256Hex(canonicalJson(plan));
}

function requireManagerFacts(facts: SwarmAutoscaleHostFacts): {
  clusterId: string;
  dataNodeId: string;
} {
  if (
    !facts.active ||
    !facts.controlAvailable ||
    !facts.clusterId ||
    !facts.nodeId ||
    !NODE_ID_RE.test(facts.nodeId)
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The inspected host is not an active Docker Swarm manager node.",
      { hint: "Connect to the Swarm manager (dataNodeId) and retry." },
    );
  }
  return { clusterId: facts.clusterId, dataNodeId: facts.nodeId };
}

/** Plans installation or update of the Own Swarm autoscaler systemd units, recipe, and drop-in. */
export function planSwarmAutoscaleInstall(
  facts: SwarmAutoscaleHostFacts,
  input: {
    readonly app: string;
    readonly environment: string;
    readonly recipeJson: string;
    readonly allowScaleInRemoval: boolean;
    readonly intervalSeconds?: number;
    readonly nodeImage?: string;
    readonly forcedCommandPublicKey?: string;
  },
): {
  readonly plan: SwarmAutoscaleHostPlan;
  readonly planHash: string;
  readonly files: {
    readonly recipeJson: string;
    readonly dropIn: string;
    readonly serviceUnit: string;
    readonly timerUnit: string;
    readonly helperScript: string;
    readonly gateScript: string;
    readonly forcedCommandKeyLine?: string;
  };
} {
  assertSafeName(input.app, APP_RE, "app");
  assertSafeName(input.environment, ENV_RE, "environment");
  const { clusterId, dataNodeId } = requireManagerFacts(facts);
  const intervalSeconds = input.intervalSeconds ?? 60;
  const recipeSha256 = sha256Hex(input.recipeJson);
  const dropIn = renderOwnSwarmAutoscaleDropIn(
    input.app,
    recipeSha256,
    SWARM_GATE_SHA256,
    input.nodeImage,
  );
  const serviceUnit = renderOwnSwarmAutoscaleServiceUnit();
  const timerUnit = renderOwnSwarmAutoscaleTimerUnit(intervalSeconds);
  const helperScript = renderOwnSwarmAutoscaleHelperScript();
  const forcedCommandKeyLine =
    input.forcedCommandPublicKey === undefined
      ? undefined
      : swarmAutoscaleKeyLine(input.forcedCommandPublicKey, input.app);

  const plan: SwarmAutoscaleHostPlan = {
    version: SWARM_AUTOSCALE_PLAN_VERSION,
    action: "install",
    app: input.app,
    environment: input.environment,
    stackName: `opscrew-${input.app}`,
    clusterId,
    dataNodeId,
    confirmPhrase: `${input.app}-${input.environment}`,
    allowScaleInRemoval: input.allowScaleInRemoval,
    requiresAllowDestroy: input.allowScaleInRemoval,
    recipeSha256,
    dropInSha256: sha256Hex(dropIn),
    serviceUnitSha256: sha256Hex(serviceUnit),
    timerUnitSha256: sha256Hex(timerUnit),
    helperSha256: sha256Hex(helperScript),
    gateScriptSha256: SWARM_GATE_SHA256,
    ...(input.nodeImage === undefined ? {} : { nodeImage: input.nodeImage }),
    ...(forcedCommandKeyLine === undefined
      ? {}
      : { forcedCommandKeySha256: sha256Hex(forcedCommandKeyLine) }),
    intervalSeconds,
  };
  return {
    plan,
    planHash: swarmAutoscalePlanHash(plan),
    files: {
      recipeJson: input.recipeJson,
      dropIn,
      serviceUnit,
      timerUnit,
      helperScript,
      gateScript: SWARM_GATE_SCRIPT,
      ...(forcedCommandKeyLine === undefined ? {} : { forcedCommandKeyLine }),
    },
  };
}

/** Plans clean removal of the Own Swarm autoscaler units, drop-in, recipe, and forced-command key. */
export function planSwarmAutoscaleRemove(
  facts: SwarmAutoscaleHostFacts,
  input: { readonly app: string; readonly environment: string },
): { readonly plan: SwarmAutoscaleHostPlan; readonly planHash: string } {
  assertSafeName(input.app, APP_RE, "app");
  assertSafeName(input.environment, ENV_RE, "environment");
  const { clusterId, dataNodeId } = requireManagerFacts(facts);
  const plan: SwarmAutoscaleHostPlan = {
    version: SWARM_AUTOSCALE_PLAN_VERSION,
    action: "remove",
    app: input.app,
    environment: input.environment,
    stackName: `opscrew-${input.app}`,
    clusterId,
    dataNodeId,
    confirmPhrase: `${input.app}-${input.environment}`,
    allowScaleInRemoval: false,
    requiresAllowDestroy: false,
  };
  return { plan, planHash: swarmAutoscalePlanHash(plan) };
}

/**
 * Applies a hash-approved {@link SwarmAutoscaleHostPlan} on the Own Swarm manager over SSH.
 * Refuses hash mismatch, missing/mismatched typed `<app>-<env>`, or missing `allowDestroy: true`
 * when `allowScaleInRemoval` is true.
 */
export async function applySwarmAutoscalePlan(
  remote: RemoteExec,
  plan: SwarmAutoscaleHostPlan,
  options: {
    readonly approvedHash: string;
    readonly confirmPhrase: string;
    readonly allowDestroy?: boolean;
    readonly files?: {
      readonly recipeJson: string;
      readonly dropIn: string;
      readonly serviceUnit: string;
      readonly timerUnit: string;
      readonly helperScript: string;
      readonly gateScript: string;
      readonly forcedCommandKeyLine?: string;
    };
  },
): Promise<void> {
  const expectedHash = swarmAutoscalePlanHash(plan);
  if (!isPlanHash(options.approvedHash) || options.approvedHash !== expectedHash) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The approved plan hash does not match this Own Swarm autoscaler plan.",
      { hint: "Re-plan and approve the current plan hash before applying." },
    );
  }
  if (options.confirmPhrase !== plan.confirmPhrase) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `Applying the Own Swarm autoscaler plan requires typing "${plan.confirmPhrase}".`,
    );
  }
  if (plan.requiresAllowDestroy && options.allowDestroy !== true) {
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      "Installing a Swarm autoscaler with allowScaleInRemoval: true requires destructive approval (allowDestroy: true).",
    );
  }

  const guard = SWARM_GUARD(plan.clusterId, plan.dataNodeId);
  const recipePath = swarmAutoscaleRecipePath(plan.app);
  const dropInPath = swarmAutoscaleDropInPath(plan.app);
  const dropInDir = dropInPath.slice(0, dropInPath.lastIndexOf("/"));
  const serviceName = swarmAutoscaleServiceName(plan.app);
  const timerName = swarmAutoscaleTimerName(plan.app);
  const controllersDir = `${APPS_DIR}/${plan.app}/.controllers`;

  if (plan.action === "remove") {
    const script = [
      "set -eu",
      guard,
      `sudo systemctl disable --now ${shellQuote(timerName)} 2>/dev/null || true`,
      `sudo systemctl stop ${shellQuote(serviceName)} 2>/dev/null || true`,
      `sudo rm -f ${shellQuote(dropInPath)} ${shellQuote(recipePath)}`,
      `sudo rmdir ${shellQuote(dropInDir)} 2>/dev/null || true`,
      `if [ -f "$HOME/.ssh/authorized_keys" ]; then grep -vF ${shellQuote(`opscrew-swarm-scale:${plan.app}`)} "$HOME/.ssh/authorized_keys" > "$HOME/.ssh/authorized_keys.tmp" || true; mv "$HOME/.ssh/authorized_keys.tmp" "$HOME/.ssh/authorized_keys"; chmod 600 "$HOME/.ssh/authorized_keys"; fi`,
      "sudo systemctl daemon-reload",
    ].join("\n");
    const res = await remote.run(script, { timeoutMs: 30_000 });
    if (res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Failed to remove Own Swarm autoscaler "${plan.app}" (exit code ${res.exitCode}): ${res.stderr.trim()}`,
      );
    }
    return;
  }

  const files = options.files;
  if (files === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Installing an Own Swarm autoscaler requires the rendered recipe, units, and helper files.",
    );
  }
  if (
    sha256Hex(files.recipeJson) !== plan.recipeSha256 ||
    sha256Hex(files.dropIn) !== plan.dropInSha256 ||
    sha256Hex(files.serviceUnit) !== plan.serviceUnitSha256 ||
    sha256Hex(files.timerUnit) !== plan.timerUnitSha256 ||
    sha256Hex(files.helperScript) !== plan.helperSha256 ||
    sha256Hex(files.gateScript) !== plan.gateScriptSha256 ||
    (plan.forcedCommandKeySha256 !== undefined &&
      (files.forcedCommandKeyLine === undefined ||
        sha256Hex(files.forcedCommandKeyLine) !== plan.forcedCommandKeySha256))
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Own Swarm autoscaler files do not match the approved plan digests.",
    );
  }

  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const lines = [
    "set -eu",
    guard,
    `sudo install -d -m 0755 -o root -g root ${shellQuote(SWARM_AUTOSCALE_RECIPE_DIR)} ${shellQuote(dropInDir)} /usr/local/libexec`,
    `mkdir -p ${shellQuote(controllersDir)}`,
    `printf '%s' ${shellQuote(b64(files.recipeJson))} | base64 -d | sudo tee ${shellQuote(recipePath)} >/dev/null`,
    `sudo chown root:root ${shellQuote(recipePath)} && sudo chmod 0644 ${shellQuote(recipePath)}`,
    `printf '%s' ${shellQuote(b64(files.dropIn))} | base64 -d | sudo tee ${shellQuote(dropInPath)} >/dev/null`,
    `sudo chown root:root ${shellQuote(dropInPath)} && sudo chmod 0644 ${shellQuote(dropInPath)}`,
    `printf '%s' ${shellQuote(b64(files.serviceUnit))} | base64 -d | sudo tee ${shellQuote(`/etc/systemd/system/${SWARM_AUTOSCALE_SERVICE_UNIT}`)} >/dev/null`,
    `printf '%s' ${shellQuote(b64(files.timerUnit))} | base64 -d | sudo tee ${shellQuote(`/etc/systemd/system/${SWARM_AUTOSCALE_TIMER_UNIT}`)} >/dev/null`,
    `printf '%s' ${shellQuote(b64(files.helperScript))} | base64 -d | sudo tee ${shellQuote(SWARM_AUTOSCALE_HELPER_PATH)} >/dev/null`,
    `sudo chown root:root ${shellQuote(SWARM_AUTOSCALE_HELPER_PATH)} && sudo chmod 0755 ${shellQuote(SWARM_AUTOSCALE_HELPER_PATH)}`,
    `printf '%s' ${shellQuote(b64(files.gateScript))} | base64 -d | sudo tee ${shellQuote(SWARM_AUTOSCALE_GATE_SCRIPT_PATH)} >/dev/null`,
    `sudo chown root:root ${shellQuote(SWARM_AUTOSCALE_GATE_SCRIPT_PATH)} && sudo chmod 0644 ${shellQuote(SWARM_AUTOSCALE_GATE_SCRIPT_PATH)}`,
    ...(files.forcedCommandKeyLine === undefined
      ? []
      : [
          'mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"',
          `touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys"`,
          `grep -vF ${shellQuote(`opscrew-swarm-scale:${plan.app}`)} "$HOME/.ssh/authorized_keys" > "$HOME/.ssh/authorized_keys.tmp" || true`,
          `printf '%s\\n' ${shellQuote(files.forcedCommandKeyLine)} >> "$HOME/.ssh/authorized_keys.tmp"`,
          'mv "$HOME/.ssh/authorized_keys.tmp" "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys"',
        ]),
    "sudo systemctl daemon-reload",
    `sudo systemctl enable --now ${shellQuote(timerName)}`,
  ];

  const res = await remote.run(lines.join("\n"), { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to install Own Swarm autoscaler "${plan.app}" (exit code ${res.exitCode}): ${res.stderr.trim()}`,
    );
  }
}
