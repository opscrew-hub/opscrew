// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Canary / percentage rollouts via `kamal-proxy` v0.10.2 native rollout commands (Feature 058, Wave A):
 * - Runs against the app's Compose project in `/srv/apps/<app>` (`docker compose exec -T app-proxy
 *   kamal-proxy ... < /dev/null`) and the Compose `canary` profile (`profiles: ["canary"]`).
 * - `set`: updates the percentage split (`kamal-proxy rollout set <app> --percent <N>`) of a canary
 *   that runs.
 * - `promote`: clears the rollout split (`rollout disable`/`remove`) and removes the `canary`
 *   Compose container so `runCanary` can hand off to a normal release workflow deploy of the
 *   canary's digest (refuses if the canary is already the active target). A server where the same
 *   image was already promoted counts as done, so a promote that stopped half-way can be repeated.
 * - `abort`: reads `kamal-proxy list --json` and refuses if the canary is already the active
 *   target; otherwise waits for `.start.lock` (`flock -w 60`) instead of failing immediately,
 *   disables/removes the rollout, and stops/removes the `canary` container.
 *
 * Every plan names the canary's image (#605), and each server refuses before it changes anything
 * when the canary there runs another digest or Docker can't say what is there, so an approval given
 * later never reaches a canary that replaced the reviewed one. Only an abort's plan may name none
 * (`UNNAMED_CANARY_IMAGES`).
 *
 * Starting a canary (`opscrew canary start`) runs through the deploy workflow with `mode: canary`
 * so the runner pulls with `secrets.GITHUB_TOKEN`, takes the release snapshot, and runs the
 * release command with its output in `release.log`.
 *
 * Verified directly against `basecamp/kamal-proxy` v0.10.2 (`internal/cmd/list.go`,
 * `internal/server/router.go`, `internal/server/rollout_controller.go`).
 */
import type { RemoteExec } from "@opscrew/contracts";
import {
  CANARY_PROMOTED_FILE,
  CLOSED_MESSAGE,
  closedTest,
  HELD_MESSAGE,
  holdTest,
  OpsCrewError,
} from "@opscrew/core";
import { z } from "zod";
import { probePrivilege } from "./inspect";
import { callOptions, ROOT_IMAGE_TIMEOUT_MS, readFailure, rootCall } from "./privilege";
import { asDeployUser, asLogin, buildScript } from "./shell";
import type { StepScripts } from "./steps";
import { AppNameSchema, type HostPlan, type HostStep, ServerNameSchema } from "./types";

/** Allowed host-plan canary rollout actions (`start` runs through the deploy workflow). */
export const CANARY_ACTIONS = ["set", "promote", "abort"] as const;
export type CanaryAction = (typeof CANARY_ACTIONS)[number];

/** Pinned container image reference carrying an immutable sha256 digest (no shell metacharacters). */
export const PinnedImageDigestSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/, {
    message: "must be an immutable image digest (<image>@sha256:<64 lower-case hex>)",
  });

/**
 * What an abort's plan says instead of an image: `none` (no canary on that server when it was
 * planned) or `unknown` (one whose digest couldn't be read, so whatever canary is there goes).
 */
export const UNNAMED_CANARY_IMAGES = ["none", "unknown"] as const;

/** `kamal-proxy list --json` rollout section (`basecamp/kamal-proxy` v0.10.2 `RolloutDescription`). */
export const KamalProxyRolloutSchema = z.object({
  enabled: z.boolean(),
  percentage: z.number().int().min(0).max(100),
  allowlist: z.array(z.string()).default([]),
  targets: z.array(z.string()).default([]),
  read_targets: z.array(z.string()).default([]),
});

/** One service entry in `kamal-proxy list --json` (`ServiceDescription`). */
export const KamalProxyServiceSchema = z.object({
  hosts: z.array(z.string()).default([]),
  path_prefixes: z.array(z.string()).default([]),
  tls: z.boolean().default(false),
  targets: z.array(z.string()).default([]),
  read_targets: z.array(z.string()).default([]),
  state: z.string().default(""),
  rollout: KamalProxyRolloutSchema,
});
export type KamalProxyService = z.infer<typeof KamalProxyServiceSchema>;

/** Top-level `kamal-proxy list --json` output (`ServiceDescriptionMap`). */
export const KamalProxyListSchema = z.record(z.string(), KamalProxyServiceSchema);

/** Parses and validates `kamal-proxy list --json` stdout with zod. */
export function parseKamalProxyList(stdout: string): Record<string, KamalProxyService> {
  const trimmed = stdout.trim();
  if (trimmed === "") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew received empty output from `kamal-proxy list --json` on app-proxy.",
      { hint: "Check that the app's `app-proxy` container is running (`opscrew status`)." },
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not parse JSON from `kamal-proxy list --json` on app-proxy.",
      {
        hint: "Check that `app-proxy` is running kamal-proxy v0.10.2 or newer.",
        cause: error,
      },
    );
  }
  const parsed = KamalProxyListSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Unexpected JSON from \`kamal-proxy list --json\` (${issue?.path.join(".") || "root"}: ${issue?.message ?? "invalid"}).`,
      { hint: "Check that `app-proxy` is running the pinned kamal-proxy image." },
    );
  }
  return parsed.data;
}

/** Validated parameters for the hash-approved `canary-rollout` host step (`set`, `promote`, `abort`). */
export const CanaryRolloutParamsSchema = z
  .strictObject({
    app: AppNameSchema,
    /** Plan server name (`app`, `web-2`, ...): bound into the plan hash so each server is distinct. */
    server: ServerNameSchema,
    action: z.enum(CANARY_ACTIONS),
    percent: z.number().int().min(1).max(99).optional(),
    /**
     * The pinned image of the canary the plan is about, bound into the approval hash and checked on
     * the server before any change; an abort's may be one of {@link UNNAMED_CANARY_IMAGES}.
     */
    image: z.union([PinnedImageDigestSchema, z.enum(UNNAMED_CANARY_IMAGES)]),
    port: z.number().int().min(1).max(65535).default(3000),
    /**
     * How long kamal-proxy drains the canary on `rollout remove` (`--drain-timeout`): the plan's
     * drain, which a PHP runtime raises to its request timeout (`phpRequestTimeoutSeconds`, up to
     * 3600), as the deploy workflow's canary cleanup does.
     */
    drainSeconds: z.number().int().min(1).max(3600).default(30),
    /**
     * How often Docker had restarted the canary when the plan of a `set` or `promote` was made: the
     * server refuses once it restarted again. Absent means never.
     */
    restarts: z.number().int().min(1).optional(),
    /** Cloud servers run directly as the `deploy` login; own servers run as `deploy` through root. */
    runAs: z.literal("login").optional(),
  })
  .refine((p) => p.action !== "set" || p.percent !== undefined, {
    path: ["percent"],
    message: "set action requires percent (1..99)",
  })
  .refine((p) => p.action === "abort" || PinnedImageDigestSchema.safeParse(p.image).success, {
    path: ["image"],
    message: "set and promote actions require image (pinned digest)",
  });
export type CanaryRolloutParams = z.input<typeof CanaryRolloutParamsSchema>;

/** Serializes validated canary parameters into flat `HostStep.params` for SHA-256 plan hashing. */
export function canaryRolloutFields(
  params: CanaryRolloutParams,
): Record<string, string | number | boolean> {
  const p = CanaryRolloutParamsSchema.parse(params);
  return {
    app: p.app,
    server: p.server,
    action: p.action,
    ...(p.percent !== undefined ? { percent: p.percent } : {}),
    image: p.image,
    port: p.port,
    drainSeconds: p.drainSeconds,
    ...(p.restarts !== undefined ? { restarts: p.restarts } : {}),
    ...(p.runAs !== undefined ? { runAs: p.runAs } : {}),
  };
}

const MINUTE = 60_000;

/**
 * POSIX shell helpers shared by check, apply, and verify:
 * - reads `kamal-proxy list --json` via `docker compose exec -T app-proxy kamal-proxy list --json`
 *   without swallowing errors (`fail` on failure);
 * - keeps the app's own service of it, and splits that into its active section (before `"rollout":`)
 *   and rollout section (from `"rollout":` onward) so active targets and rollout targets are never
 *   confused.
 */
const CANARY_HELPERS = `fail() {
  printf 'opscrew: %s\\n' "$1" >&2
  exit "\${2:-1}"
}
enter_app_dir() {
  [ -d "$APP_DIR" ] && [ -f "$APP_DIR/compose.yaml" ] || fail "The app folder $APP_DIR/compose.yaml does not exist on server $SERVER; deploy the app first."
  cd "$APP_DIR"
}
proxy_exec() {
  docker compose exec -T app-proxy kamal-proxy "$@" </dev/null
}
proxy_silent() {
  fail "Could not read kamal-proxy state from app-proxy on server $SERVER; check that app-proxy is running. As the deploy user there, 'docker compose up -d --no-deps app-proxy' in $APP_DIR starts it; then run 'opscrew canary $ACTION' again."
}
read_proxy_compact() {
  _raw=$(proxy_exec list --json) || proxy_silent
  _compact=$(printf '%s' "$_raw" | tr -d ' \\t\\r\\n')
  case "$_compact" in
    '{'*'}') ;;
    *) fail "kamal-proxy list --json returned invalid JSON on server $SERVER." ;;
  esac
  # The app's own service alone: others beside it (admin paths, the path a load balancer asks) have
  # targets too. Its rollout comes last in it, and is the only part of it with braces. A service
  # starts the list or follows another's end, unlike the rollout within one.
  _compact="},\${_compact#?}"
  _own_key='},"'"$APP"'":{'
  _own_end='}'
  case "$_compact" in
    *"$_own_key"*)
      _compact="\${_compact#*"$_own_key"}"
      _compact="\${_compact%%"$_own_end"*}"
      printf '{%s}}' "$_compact"
      ;;
    *) printf '{}' ;;
  esac
}
rollout_section() {
  _rk='"rollout":'
  case "$1" in
    *"$_rk"*) printf '%s' "\${1#*"$_rk"}" ;;
    *) printf '' ;;
  esac
}
active_section() {
  _rk='"rollout":'
  case "$1" in
    *"$_rk"*) printf '%s' "\${1%%"$_rk"*}" ;;
    *) printf '%s' "$1" ;;
  esac
}
rollout_has_any_target() {
  case "$(rollout_section "$1")" in
    *'"targets":["'*) return 0 ;;
    *) return 1 ;;
  esac
}
rollout_has_target() {
  case "$(rollout_section "$1")" in
    *'"'"$2"'"'*) return 0 ;;
    *) return 1 ;;
  esac
}
active_has_target() {
  case "$(active_section "$1")" in
    *'"'"$2"'"'*) return 0 ;;
    *) return 1 ;;
  esac
}
rollout_is_enabled() {
  case "$(rollout_section "$1")" in
    *'"enabled":true'*) return 0 ;;
    *) return 1 ;;
  esac
}
rollout_has_percent() {
  case "$(rollout_section "$1")" in
    *'"percentage":'"$2"','*|*'"percentage":'"$2"'}'*) return 0 ;;
    *) return 1 ;;
  esac
}
# Whether $2 percent is less than the enabled share: fewer visitors is safe whatever the canary does.
rollout_lowers() {
  rollout_is_enabled "$1" || return 1
  _share=$(rollout_section "$1")
  case "$_share" in *'"percentage":'*) ;; *) return 1 ;; esac
  _share="\${_share#*'"percentage":'}"
  _share="\${_share%%[!0-9]*}"
  [ -n "$_share" ] && [ "$2" -lt "$_share" ]
}
# The canary's container in any state: its id, whether it runs, its image and its name, whether
# Docker restarts it, how often it did and its health check's word, all empty without one. From
# Docker, by Compose's labels: Compose lists no canary that compose.yaml doesn't name any more.
# Never call it in $(...), where its fail would end only the subshell.
find_canary() {
  CANARY_ID='' CANARY_RUNNING='' CANARY_IMAGE='' CANARY_NAME=''
  CANARY_RESTARTING='' CANARY_RESTARTS='' CANARY_HEALTH=''
  _cids=$(docker ps -a -q --no-trunc --filter "label=com.docker.compose.project=$APP" --filter 'label=com.docker.compose.service=canary' --filter 'label=com.docker.compose.oneoff=False') || fail "Docker could not say whether a canary of $APP is on server $SERVER, so nothing was changed there. Run 'opscrew canary $ACTION' again."
  CANARY_ID=$(printf '%s\\n' "$_cids" | head -n 1)
  if [ -z "$CANARY_ID" ]; then return 0; fi
  _seen=$(docker inspect --format '{{.State.Running}}|{{.Config.Image}}|{{.Name}}|{{.State.Restarting}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CANARY_ID") || fail "Docker could not say what the canary of $APP on server $SERVER runs, so nothing was changed there. Run 'opscrew canary $ACTION' again."
  CANARY_RUNNING="\${_seen%%|*}"
  _seen="\${_seen#*|}"
  CANARY_IMAGE="\${_seen%%|*}"
  _seen="\${_seen#*|}"
  CANARY_NAME="\${_seen%%|*}"
  _seen="\${_seen#*|}"
  CANARY_RESTARTING="\${_seen%%|*}"
  _seen="\${_seen#*|}"
  CANARY_RESTARTS="\${_seen%%|*}"
  CANARY_HEALTH="\${_seen#*|}"
  CANARY_NAME="\${CANARY_NAME#/}"
}
# By the id that was checked, with the container's own grace period.
remove_canary() {
  if [ -z "$CANARY_ID" ]; then return 0; fi
  docker stop "$CANARY_ID" >/dev/null || fail "The canary on server $SERVER could not be stopped. Run 'opscrew canary $ACTION' again."
  docker rm "$CANARY_ID" >/dev/null || fail "The canary on server $SERVER is stopped but could not be removed. Run 'opscrew canary $ACTION' again."
}
# Compares digests: a reference without one (a tag, which can move) is never the same.
same_canary_image() {
  if [ -z "$CANARY_IMAGE" ]; then
    fail "Could not read the image of the canary on server $SERVER, so OpsCrew can't tell whether it is the approved $IMAGE; nothing was changed there. Run 'opscrew canary $ACTION' again."
  fi
  if [ "\${CANARY_IMAGE##*@}" != "\${IMAGE##*@}" ]; then
    fail "The canary on server $SERVER is $CANARY_IMAGE, not the approved $ACTION image $IMAGE; run 'opscrew canary $ACTION' again to approve the current canary."
  fi
}
# A canary that takes visitors, or a release: it runs, Docker doesn't restart it nor did since the
# plan, and its health check, where it has one, passes. A restarting container also says it runs.
steady_canary() {
  _why="Its log says why ('docker logs --tail 100 $CANARY_NAME' on that server). Take it away with 'opscrew canary abort'."
  if [ "$CANARY_RESTARTING" = true ]; then
    fail "The canary on server $SERVER is restarting ($CANARY_RESTARTS restarts), so $1. $_why"
  fi
  if [ "$CANARY_RUNNING" != true ]; then
    fail "The canary on server $SERVER is stopped, so $1. $_why"
  fi
  if [ "$CANARY_HEALTH" = unhealthy ]; then
    fail "The canary on server $SERVER is unhealthy by its own health check, so $1. $_why"
  fi
  if ! [ "$CANARY_RESTARTS" -le "$RESTARTS" ]; then
    fail "The canary on server $SERVER restarted since its plan (now $CANARY_RESTARTS restarts, $RESTARTS then), so $1. $_why"
  fi
}
# Set: the approved canary, and a steady one unless its share gets smaller.
require_running_canary() {
  if [ -z "$CANARY_ID" ]; then
    fail "No canary container was found for $APP on server $SERVER to $ACTION ($IMAGE)."
  fi
  same_canary_image
  if rollout_lowers "$compact" "$PERCENT"; then return 0; fi
  steady_canary "its share was not changed"
}
# An abort where no canary is left is done, whatever its plan named.
check_abort_image() {
  if [ "$IMAGE" = unknown ] || [ -z "$CANARY_ID" ]; then return 0; fi
  if [ "$IMAGE" = none ]; then
    fail "A canary of $APP is on server $SERVER, where the approved plan found none; run 'opscrew canary abort' again to approve removing it."
  fi
  same_canary_image
}
release_image() {
  sed -n 's/^APP_IMAGE=//p' .env 2>/dev/null | head -n 1
}
# The release's image and its finished record: a failed deploy that was taken back changes neither.
# A copy server has no record, so there only the image counts.
release_state() {
  printf '%s %s' "$(release_image)" "$(cat .release 2>/dev/null | cksum | tr ' ' ':')"
}
# The image promoted here with no release finished since.
promoted_image() {
  [ -f ${CANARY_PROMOTED_FILE} ] || return 0
  if [ -n "$(release_image)" ] && grep -qxF "release=$(release_state)" ${CANARY_PROMOTED_FILE}; then
    sed -n 's/^image=//p' ${CANARY_PROMOTED_FILE} | head -n 1
  fi
}
promoted_here() {
  _done=$(promoted_image)
  [ "\${_done##*@}" = "\${IMAGE##*@}" ]
}
# A canary that isn't steady counts only where this image's promotion already began.
check_promote_image() {
  if [ -n "$CANARY_ID" ]; then
    same_canary_image
    if promoted_here; then return 0; fi
    steady_canary "it was not promoted and nothing was changed there"
    return 0
  fi
  if promoted_here; then return 0; fi
  _done=$(release_image)
  if [ "\${_done##*@}" = "\${IMAGE##*@}" ]; then return 0; fi
  fail "No canary container was found for $APP on server $SERVER to promote, and $IMAGE was not promoted there before; run 'opscrew canary status' to see what runs."
}
take_deploy_lock() {
  exec 7> .start.lock
  if command -v flock >/dev/null 2>&1; then
    flock -n 7 || fail "A deploy is currently running for $APP on server $SERVER; wait for it to finish before changing the canary rollout."
  fi
  if ${holdTest()}; then fail "${HELD_MESSAGE}"; fi
  if ${closedTest()}; then fail "${CLOSED_MESSAGE}"; fi
}
# No hold stops an abort: it only takes the canary away.
take_abort_lock() {
  exec 7> .start.lock
  if command -v flock >/dev/null 2>&1; then
    flock -w 60 7 || fail "A deploy held .start.lock for $APP on server $SERVER for 60 seconds; retry 'opscrew canary abort'."
  fi
}`;

/**
 * Generates check, apply, and verify shell scripts for the `canary-rollout` host step (`set`,
 * `promote`, `abort`). Never embeds secrets and pulls no images.
 */
export function canaryRolloutStepScripts(step: HostStep): StepScripts {
  const parsed = CanaryRolloutParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "canary-rollout" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
      { hint: "Run opscrew canary again to generate a fresh host plan." },
    );
  }
  const p = parsed.data;
  const scriptParams = {
    APP: p.app,
    SERVER: p.server,
    ACTION: p.action,
    PERCENT: p.percent ?? 0,
    IMAGE: p.image,
    PORT: p.port,
    DRAIN_SECONDS: p.drainSeconds,
    RESTARTS: p.restarts ?? 0,
    APP_DIR: `/srv/apps/${p.app}`,
  };
  /** Promote and abort run `rollout remove`, which drains for `drainSeconds`: a minute more. */
  const drained = (ms: number) => Math.max(ms, p.drainSeconds * 1000 + MINUTE);

  if (p.action === "set") {
    return {
      check: buildScript(
        "canary-rollout.set.check",
        scriptParams,
        `${CANARY_HELPERS}
enter_app_dir
compact=$(read_proxy_compact)
find_canary
echo "prev.app=$APP"
echo "prev.action=$ACTION"
require_running_canary
if rollout_has_any_target "$compact" && rollout_is_enabled "$compact" && rollout_has_percent "$compact" "$PERCENT"; then
  echo state=in-place
  exit 0
fi
echo state=change`,
      ),
      apply: buildScript(
        "canary-rollout.set.apply",
        scriptParams,
        `${CANARY_HELPERS}
enter_app_dir
take_deploy_lock
compact=$(read_proxy_compact)
find_canary
require_running_canary
rollout_has_any_target "$compact" || fail "No active canary rollout target exists for $APP on server $SERVER. Start one first with 'opscrew canary start'."
proxy_exec rollout set "$APP" --percent "$PERCENT"
proxy_exec rollout enable "$APP"`,
      ),
      verify: buildScript(
        "canary-rollout.set.verify",
        scriptParams,
        `${CANARY_HELPERS}
enter_app_dir
compact=$(read_proxy_compact)
rollout_is_enabled "$compact" || fail 'kamal-proxy rollout is not enabled after set.' 5
rollout_has_percent "$compact" "$PERCENT" || fail "kamal-proxy rollout percentage is not $PERCENT% after set." 5`,
      ),
      asDeploy: true,
      doing: `setting canary rollout split for ${p.app} on server ${p.server} to ${p.percent}%`,
      timeoutMs: 2 * MINUTE,
    };
  }

  if (p.action === "promote") {
    return {
      check: buildScript(
        "canary-rollout.promote.check",
        scriptParams,
        `${CANARY_HELPERS}
enter_app_dir
compact=$(read_proxy_compact)
find_canary
echo "prev.app=$APP"
echo "prev.action=$ACTION"
check_promote_image
if ! rollout_has_any_target "$compact" && ! rollout_is_enabled "$compact" && [ -z "$CANARY_ID" ]; then
  echo state=in-place
  exit 0
fi
echo state=change`,
      ),
      apply: buildScript(
        "canary-rollout.promote.apply",
        scriptParams,
        `${CANARY_HELPERS}
enter_app_dir
take_deploy_lock
compact=$(read_proxy_compact)
find_canary
check_promote_image
if [ -n "$CANARY_NAME" ] && active_has_target "$compact" "$CANARY_NAME:$PORT"; then
  fail "The canary container is already the active target for $APP on server $SERVER; refusing to remove it."
fi
if [ -n "$CANARY_ID" ]; then
  (umask 077; printf 'image=%s\\nrelease=%s\\n' "$IMAGE" "$(release_state)" > ${CANARY_PROMOTED_FILE})
fi
if rollout_is_enabled "$compact"; then
  proxy_exec rollout disable "$APP"
fi
if rollout_has_any_target "$compact"; then
  proxy_exec rollout remove "$APP" --drain-timeout "\${DRAIN_SECONDS}s"
fi
remove_canary`,
      ),
      verify: buildScript(
        "canary-rollout.promote.verify",
        scriptParams,
        `${CANARY_HELPERS}
enter_app_dir
compact=$(read_proxy_compact)
if rollout_is_enabled "$compact" || rollout_has_any_target "$compact"; then
  fail 'kamal-proxy still lists a rollout after clearing it for promote.' 5
fi
find_canary
if [ -n "$CANARY_ID" ]; then
  fail 'Canary container is still present after clearing rollout for promote.' 5
fi`,
      ),
      asDeploy: true,
      doing: `clearing canary rollout split for ${p.app} on server ${p.server} before deploying promoted release`,
      timeoutMs: drained(3 * MINUTE),
    };
  }

  // abort
  return {
    check: buildScript(
      "canary-rollout.abort.check",
      scriptParams,
      `${CANARY_HELPERS}
enter_app_dir
compact=$(read_proxy_compact)
find_canary
echo "prev.app=$APP"
echo "prev.action=$ACTION"
if ! rollout_has_any_target "$compact" && ! rollout_is_enabled "$compact" && [ -z "$CANARY_ID" ] && [ -z "$(promoted_image)" ]; then
  echo state=in-place
  exit 0
fi
check_abort_image
echo state=change`,
    ),
    apply: buildScript(
      "canary-rollout.abort.apply",
      scriptParams,
      `${CANARY_HELPERS}
enter_app_dir
take_abort_lock
compact=$(read_proxy_compact)
find_canary
check_abort_image
if [ -n "$CANARY_NAME" ] && active_has_target "$compact" "$CANARY_NAME:$PORT"; then
  fail "Cannot abort: the canary container is already the active target serving live traffic for $APP on server $SERVER. Use 'opscrew rollback' to revert to an earlier release."
fi
if rollout_is_enabled "$compact"; then
  proxy_exec rollout disable "$APP"
fi
if rollout_has_any_target "$compact"; then
  proxy_exec rollout remove "$APP" --drain-timeout "\${DRAIN_SECONDS}s"
fi
remove_canary
rm -f ${CANARY_PROMOTED_FILE}`,
    ),
    verify: buildScript(
      "canary-rollout.abort.verify",
      scriptParams,
      `${CANARY_HELPERS}
enter_app_dir
compact=$(read_proxy_compact)
if rollout_is_enabled "$compact" || rollout_has_any_target "$compact"; then
  fail 'kamal-proxy still lists a rollout after abort.' 5
fi
find_canary
if [ -n "$CANARY_ID" ]; then
  fail 'Canary container is still present after abort.' 5
fi`,
    ),
    asDeploy: true,
    doing: `aborting canary rollout for ${p.app} on server ${p.server}`,
    timeoutMs: drained(2 * MINUTE),
  };
}

/** Read-only canary rollout state inspected from a server's `app-proxy` JSON and Compose project. */
export const CanaryStatusSchema = z.strictObject({
  app: AppNameSchema,
  canaryRunning: z.boolean(),
  canaryImage: z.string().nullable(),
  /** The image last promoted there, until a later release finishes or an abort: one to finish. */
  promotedImage: z.string().optional(),
  /** The image of the release the server was last given (`.env`). */
  releaseImage: z.string().optional(),
  /** How often Docker restarted the canary's container by itself. */
  canaryRestarts: z.number().int().min(0),
  /** Docker is restarting it: `canaryRunning` is true then too. */
  canaryRestarting: z.literal(true).optional(),
  /** How long it runs since its last start, by the server's own clock. */
  canaryUpSeconds: z.number().int().min(0).optional(),
  /** Its health check's word (`starting`, `healthy` or `unhealthy`), where it has one. */
  canaryHealth: z.string().optional(),
  canaryContainer: z.string().nullable(),
  /** When the canary's container was created (ISO 8601); absent without one. */
  canaryCreatedAt: z.iso.datetime().optional(),
  activeTargets: z.array(z.string()),
  rolloutEnabled: z.boolean(),
  rolloutPercentage: z.number().int().min(0).max(100),
  rolloutTargets: z.array(z.string()),
});
export type CanaryStatus = z.infer<typeof CanaryStatusSchema>;

/**
 * Builds a hash-bound `HostPlan` (`purpose: "canary"`) carrying a single `canary-rollout` step.
 */
export function planCanaryRollout(params: CanaryRolloutParams): HostPlan {
  const valid = CanaryRolloutParamsSchema.parse(params);
  const fields = canaryRolloutFields(valid);
  const { app, server, image } = valid;
  const unnamed: Record<string, { title: string; reason: string } | undefined> = {
    none: {
      title: `Abort canary rollout for ${app} on server ${server} (no canary is there)`,
      reason: `Disables and removes the rollout split on server ${server}, where no canary was found; refused when one runs there by then.`,
    },
    unknown: {
      title: `Abort canary rollout and remove the canary of unknown image for ${app} on server ${server}`,
      reason: `The canary's image could not be read on server ${server}, so this removes the rollout split and whatever canary runs there by then; primary release stays untouched.`,
    },
  };
  const abort = unnamed[image] ?? {
    title: `Abort canary ${image} for ${app} on server ${server}`,
    reason: `Verifies the canary matches ${image}, disables and removes the rollout split and removes the canary container on server ${server}; primary release stays untouched.`,
  };
  const restarted =
    valid.restarts === undefined
      ? ""
      : ` (it restarted ${valid.restarts} ${valid.restarts === 1 ? "time" : "times"})`;
  const titles: Record<CanaryAction, string> = {
    set: `Set the split of canary ${image} for ${app} on server ${server} to ${valid.percent}%${restarted}`,
    promote: `Promote canary ${image} for ${app} on server ${server}${restarted}`,
    abort: abort.title,
  };
  const reasons: Record<CanaryAction, string> = {
    set: `Verifies the canary matches ${image} and updates the kamal-proxy rollout split for ${app} on server ${server} to ${valid.percent}%.`,
    promote: `Verifies the running canary matches ${image}, clears the kamal-proxy rollout split, and removes the canary container on server ${server} before dispatching the normal deploy workflow.`,
    abort: abort.reason,
  };
  return {
    schemaVersion: 1,
    purpose: "canary",
    app: valid.app,
    steps: [
      {
        id: "canary-rollout",
        title: titles[valid.action],
        state: "change",
        scope: "app",
        params: fields,
        reason: reasons[valid.action],
      },
    ],
    findings: [],
  };
}

const CANARY_MARK = "---OPSCREW_CANARY---";
const RELEASE_MARK = "---OPSCREW_RELEASE---";
const PROXY_JSON_MARK = "---OPSCREW_PROXY_JSON---";

/**
 * Reads current canary Compose container and `kamal-proxy list --json` state (read-only), running
 * inside the host plan's privilege wrapper (`asDeploy` through root on own servers, in `rootImage`
 * when only Docker makes the login root; direct login on cloud servers). Fails plainly when
 * `app-proxy` cannot be read.
 */
export async function readCanaryStatus(
  remote: RemoteExec,
  app: string,
  opts: {
    runAs?: "login";
    rootImage?: string;
    /** The plan's name of the server, for the messages. */
    server?: string;
  } = {},
): Promise<CanaryStatus> {
  const validApp = AppNameSchema.parse(app);
  const script = buildScript(
    "canary-rollout.status",
    {
      APP: validApp,
      SERVER: opts.server ?? "app",
      ACTION: "status",
      APP_DIR: `/srv/apps/${validApp}`,
    },
    `${CANARY_HELPERS}
enter_app_dir
json=$(proxy_exec list --json) || proxy_silent
find_canary
printf '%s\\n' '${CANARY_MARK}'
if [ -n "$CANARY_ID" ]; then
  docker inspect --format '{{.State.Running}}|{{.Config.Image}}|{{.RestartCount}}|{{.Name}}|{{.Created}}|{{.State.Restarting}}|{{.State.StartedAt}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CANARY_ID" || fail "Docker could not say what the canary of $APP on server $SERVER runs."
  date -u +%Y-%m-%dT%H:%M:%SZ
else
  echo 'false||0|'
fi
printf '%s\\n%s\\n%s\\n' '${RELEASE_MARK}' "$(release_image)" "$(promoted_image)"
printf '%s\\n' '${PROXY_JSON_MARK}'
printf '%s\\n' "$json"`,
  );

  let command: string;
  let input: string | undefined;
  let timeoutMs = 30_000;
  if (opts.runAs === "login") {
    command = asLogin(script);
  } else {
    const privilege = await probePrivilege(remote);
    if (privilege === "docker" && opts.rootImage === undefined) {
      command = asLogin(script);
    } else if (privilege === "root" || privilege === "sudo" || privilege === "docker") {
      const call = rootCall(privilege, asDeployUser(script), undefined, opts.rootImage);
      command = call.command;
      input = call.input;
      if (privilege === "docker") timeoutMs = ROOT_IMAGE_TIMEOUT_MS;
    } else {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "OpsCrew does not have Docker or passwordless sudo access on this server to inspect canary status.",
        { hint: "Use the server's registered SSH login, then run `opscrew canary status` again." },
      );
    }
  }

  let result: Awaited<ReturnType<RemoteExec["run"]>>;
  try {
    result = await remote.run(
      command,
      callOptions({ command, ...(input !== undefined ? { input } : {}) }, timeoutMs),
    );
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew lost the connection while reading canary status.",
      {
        hint: "Check that the server is reachable over SSH, then try again.",
        cause: error,
      },
    );
  }
  if (result.exitCode !== 0) {
    throw readFailure(
      result,
      "OpsCrew could not read canary status from app-proxy on the server.",
      "Check that the app is deployed and `app-proxy` is running (`opscrew status`).",
    );
  }

  const out = result.stdout;
  const canaryIdx = out.indexOf(CANARY_MARK);
  const releaseIdx = out.indexOf(RELEASE_MARK);
  const proxyIdx = out.indexOf(PROXY_JSON_MARK);
  if (canaryIdx === -1 || releaseIdx <= canaryIdx || proxyIdx <= releaseIdx) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew received malformed output while reading canary status.",
      { hint: "Run `opscrew canary status` again." },
    );
  }
  const [canaryLine = "", nowLine = ""] = out
    .slice(canaryIdx + CANARY_MARK.length, releaseIdx)
    .trim()
    .split("\n");
  const [, releaseImage = "", promotedImage = ""] = out
    .slice(releaseIdx, proxyIdx)
    .split("\n")
    .map((line) => line.trim());
  const proxyJson = out.slice(proxyIdx + PROXY_JSON_MARK.length).trim();
  const list = parseKamalProxyList(proxyJson);
  const service = list[validApp];
  const [
    runningRaw = "false",
    imageRaw = "",
    restartsRaw = "0",
    nameRaw = "",
    createdRaw = "",
    restartingRaw = "",
    startedRaw = "",
    healthRaw = "",
  ] = canaryLine.split("|");
  const restarting = restartingRaw.trim() === "true";
  const upMs = Date.parse(nowLine.trim()) - Date.parse(startedRaw.trim());
  const up =
    runningRaw.trim() === "true" && !restarting && !Number.isNaN(upMs)
      ? Math.max(0, Math.floor(upMs / 1000))
      : undefined;
  const createdMs = Date.parse(createdRaw.trim());
  const containerName = nameRaw.trim().replace(/^\//, "");

  return CanaryStatusSchema.parse({
    app: validApp,
    canaryRunning: runningRaw.trim() === "true",
    canaryImage: imageRaw.trim() !== "" ? imageRaw.trim() : null,
    ...(promotedImage !== "" ? { promotedImage } : {}),
    ...(releaseImage !== "" ? { releaseImage } : {}),
    canaryRestarts: Math.max(0, Number.parseInt(restartsRaw.trim(), 10) || 0),
    ...(restarting ? { canaryRestarting: true as const } : {}),
    ...(up === undefined ? {} : { canaryUpSeconds: up }),
    ...(healthRaw.trim() === "" ? {} : { canaryHealth: healthRaw.trim() }),
    canaryContainer: containerName !== "" ? containerName : null,
    ...(Number.isNaN(createdMs) ? {} : { canaryCreatedAt: new Date(createdMs).toISOString() }),
    activeTargets: service?.targets ?? [],
    rolloutEnabled: service?.rollout.enabled ?? false,
    rolloutPercentage: service?.rollout.percentage ?? 0,
    rolloutTargets: service?.rollout.targets ?? [],
  });
}
