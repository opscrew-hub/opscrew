// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Hash-approved root-owned host step for the game-server action agent bounds manifest
 * (ADR 0043 D1, Constitution v1.14.0 Principle I, review-177 N1).
 *
 * Installs the manifest to `/etc/opscrew/game-agent/<app>/bounds.json` owned by `root:root`
 * (mode `0644`, parent dirs `0755`) so neither the `deploy` user nor CI can alter bounds without
 * a fresh SHA-256 hash-approved host plan. Every bound (`boundsSha256`, `allowedActions`,
 * `boundsJson`) is stored in the step's `params`, so `hostPlanHash` changes whenever any bound
 * changes.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { OPSCREW_DIR } from "./constants";
import { type HostPrivilege, readAsRoot } from "./privilege";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
  Sha256Schema,
} from "./types";

/** Root-owned directory holding per-app game-server bounds manifests on the server. */
export const GAME_AGENT_HOST_DIR = `${OPSCREW_DIR}/game-agent`;

/** Maximum bounds manifest size in bytes (64 KiB). */
const MAX_BOUNDS_BYTES = 65_536;

/** Root-owned host path for an app's read-only bounds manifest: `/etc/opscrew/game-agent/<app>/bounds.json`. */
export function gameAgentHostBoundsPath(app: string): string {
  AppNameSchema.parse(app);
  return `${GAME_AGENT_HOST_DIR}/${app}/bounds.json`;
}

/** Validated `game-agent` install step parameters (all bound into `hostPlanHash`). */
const GameAgentInstallParamsSchema = z
  .strictObject({
    app: AppNameSchema,
    boundsSha256: Sha256Schema,
    allowedActions: z.string().min(1),
    boundsJson: z
      .string()
      .min(2)
      .refine((text) => Buffer.byteLength(text, "utf8") <= MAX_BOUNDS_BYTES, {
        message: "bounds manifest exceeds 64 KiB",
      }),
  })
  .refine((p) => sha256Hex(p.boundsJson) === p.boundsSha256, {
    path: ["boundsSha256"],
    message: "boundsSha256 must match SHA-256 of boundsJson",
  });

/** Validated `game-agent` removal step parameters. */
const GameAgentRemoveParamsSchema = z.strictObject({
  app: AppNameSchema,
  remove: z.literal(true),
});

/** Desired root-owned game-agent bounds manifest for `planHost` (`DesiredHost.gameAgent`). */
export interface DesiredGameAgentInput {
  boundsJson: string;
  boundsSha256: string;
  allowedActions: readonly string[];
}

export type PlanGameAgentOptions =
  | {
      app: string;
      enabled: true;
      boundsJson: string;
      boundsSha256: string;
      allowedActions: readonly string[];
      /** Currently installed SHA-256 on the host, if any (from {@link readGameAgentBoundsSha256}). */
      currentBoundsSha256?: string | undefined;
    }
  | {
      app: string;
      enabled: false;
      /** False when inspection confirmed no manifest exists on the host. */
      currentPresent?: boolean | undefined;
    };

/** Builds the `game-agent` {@link HostStep} for either {@link planHost} or {@link planGameAgent}. */
export function buildGameAgentStep(
  app: string,
  desired: DesiredGameAgentInput | undefined,
  currentBoundsSha256: string | undefined,
): HostStep | undefined {
  AppNameSchema.parse(app);
  if (desired === undefined) {
    if (currentBoundsSha256 === undefined) return undefined;
    return {
      id: "game-agent",
      title: `Remove root-owned game-server bounds manifest for "${app}"`,
      state: "change",
      scope: "app",
      params: { app, remove: true },
    };
  }
  const parsed = GameAgentInstallParamsSchema.safeParse({
    app,
    boundsSha256: desired.boundsSha256,
    allowedActions: desired.allowedActions.join(","),
    boundsJson: desired.boundsJson,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid game-server bounds manifest for host plan (${issue?.path.join(".") || "gameAgent"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const inPlace = currentBoundsSha256 === parsed.data.boundsSha256;
  return {
    id: "game-agent",
    title: inPlace
      ? `Keep root-owned game-server bounds manifest for "${app}" (${parsed.data.boundsSha256.slice(0, 12)})`
      : `Install root-owned game-server bounds manifest for "${app}" (${parsed.data.boundsSha256.slice(0, 12)}: ${parsed.data.allowedActions})`,
    state: inPlace ? "in-place" : "change",
    scope: "app",
    params: parsed.data,
  };
}

/**
 * Builds a standalone deterministic, hash-bindable {@link HostPlan} to install, update, or remove
 * the root-owned `/etc/opscrew/game-agent/<app>/bounds.json` manifest on a server (used for
 * cloud VPS servers and direct host-plan updates).
 */
export function planGameAgent(options: PlanGameAgentOptions): HostPlan {
  AppNameSchema.parse(options.app);
  if (!options.enabled) {
    const step: HostStep = {
      id: "game-agent",
      title: `Remove root-owned game-server bounds manifest for "${options.app}"`,
      state: options.currentPresent === false ? "in-place" : "change",
      scope: "app",
      params: { app: options.app, remove: true },
    };
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: options.app,
      findings: [],
      steps: [step],
    };
  }
  const step = buildGameAgentStep(
    options.app,
    {
      boundsJson: options.boundsJson,
      boundsSha256: options.boundsSha256,
      allowedActions: options.allowedActions,
    },
    options.currentBoundsSha256,
  );
  if (step === undefined) {
    throw new OpsCrewError("INTERNAL", "Failed to build game-agent host step.");
  }
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
    steps: [step],
  };
}

/**
 * Read-only inspection helper: reads the SHA-256 digest of `/etc/opscrew/game-agent/<app>/bounds.json`
 * on the server, or `undefined` if absent or unreadable.
 */
export async function readGameAgentBoundsSha256(
  remote: RemoteExec,
  app: string,
  privilege: HostPrivilege = "root",
  rootImage?: string,
): Promise<string | undefined> {
  const path = gameAgentHostBoundsPath(app);
  const script = buildScript(
    "game-agent.inspect",
    { TARGET: path },
    `if [ -f "$TARGET" ] && [ ! -L "$TARGET" ]; then
  sha256sum "$TARGET" | awk '{print $1}'
fi`,
  );
  const res = await readAsRoot(
    remote,
    privilege,
    rootImage,
    script,
    "OpsCrew could not read the root-owned game-server bounds manifest on the server.",
  );
  if (res.exitCode !== 0) return undefined;
  const hash = res.stdout.trim();
  return /^[0-9a-f]{64}$/.test(hash) ? hash : undefined;
}

/**
 * Fixed check, apply, and verify root shell scripts for the `game-agent` host step (ADR 0043 D1).
 * Always runs as `root` (never in `LOGIN_STEPS`) so the `deploy` user cannot rewrite bounds.
 */
export function gameAgentStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const parsed = GameAgentRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The host plan\'s "game-agent" removal step is invalid.',
      );
    }
    const appDir = `${GAME_AGENT_HOST_DIR}/${parsed.data.app}`;
    const scriptParams = { APP_BOUNDS_DIR: appDir, TARGET: `${appDir}/bounds.json` };
    return {
      check: buildScript(
        "game-agent.remove.check",
        scriptParams,
        `if [ ! -e "$APP_BOUNDS_DIR" ]; then
  echo state=in-place
  exit 0
fi
echo state=change`,
      ),
      apply: buildScript("game-agent.remove.apply", scriptParams, `rm -rf "$APP_BOUNDS_DIR"`),
      verify: buildScript(
        "game-agent.remove.verify",
        scriptParams,
        `[ ! -e "$APP_BOUNDS_DIR" ] || fail "Root-owned game-agent bounds folder $APP_BOUNDS_DIR still exists." 5`,
      ),
      doing: `removing root-owned game-server bounds manifest for ${parsed.data.app}`,
      timeoutMs: 60_000,
    };
  }

  const parsed = GameAgentInstallParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "game-agent" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const appDir = `${GAME_AGENT_HOST_DIR}/${parsed.data.app}`;
  const target = `${appDir}/bounds.json`;
  const boundsB64 = Buffer.from(parsed.data.boundsJson, "utf8").toString("base64");
  const scriptParams = {
    ROOT_DIR: GAME_AGENT_HOST_DIR,
    APP_BOUNDS_DIR: appDir,
    TARGET: target,
    EXPECTED_SHA: parsed.data.boundsSha256,
    BOUNDS_B64: boundsB64,
  };
  return {
    check: buildScript(
      "game-agent.install.check",
      scriptParams,
      `if [ -f "$TARGET" ] && [ ! -L "$TARGET" ]; then
  actual=$(sha256sum "$TARGET" | awk '{print $1}')
  owner=$(stat -c '%u:%g:%a' "$TARGET" 2>/dev/null || echo '')
  echo "prev.sha256=$actual"
  if [ "$actual" = "$EXPECTED_SHA" ] && [ "$owner" = "0:0:644" ]; then
    echo state=in-place
    exit 0
  fi
fi
echo state=change`,
    ),
    apply: buildScript(
      "game-agent.install.apply",
      scriptParams,
      `[ ! -L "$ROOT_DIR" ] || fail "$ROOT_DIR must not be a symlink."
[ ! -L "$APP_BOUNDS_DIR" ] || fail "$APP_BOUNDS_DIR must not be a symlink."
install -d -m 0755 -o root -g root "$ROOT_DIR" "$APP_BOUNDS_DIR"
tmp="$APP_BOUNDS_DIR/.bounds.json.tmp.$$"
rm -f "$tmp"
printf '%s' "$BOUNDS_B64" | base64 -d > "$tmp"
chown root:root "$tmp"
chmod 0644 "$tmp"
actual=$(sha256sum "$tmp" | awk '{print $1}')
if [ "$actual" != "$EXPECTED_SHA" ]; then
  rm -f "$tmp"
  fail "Decoded bounds manifest SHA-256 ($actual) did not match approved hash ($EXPECTED_SHA)."
fi
if [ -d "$TARGET" ] && [ ! -L "$TARGET" ]; then
  rmdir "$TARGET"
fi
mv -f "$tmp" "$TARGET"`,
    ),
    verify: buildScript(
      "game-agent.install.verify",
      scriptParams,
      `[ -f "$TARGET" ] && [ ! -L "$TARGET" ] || fail "Root-owned bounds manifest $TARGET is missing." 5
owner=$(stat -c '%u:%g:%a' "$TARGET" 2>/dev/null || echo '')
[ "$owner" = "0:0:644" ] || fail "Bounds manifest $TARGET must be root:root 0644 (got $owner)." 5
actual=$(sha256sum "$TARGET" | awk '{print $1}')
[ "$actual" = "$EXPECTED_SHA" ] || fail "Bounds manifest SHA-256 mismatch after install ($actual != $EXPECTED_SHA)." 5`,
    ),
    doing: `installing root-owned game-server bounds manifest for ${parsed.data.app}`,
    timeoutMs: 60_000,
  };
}
