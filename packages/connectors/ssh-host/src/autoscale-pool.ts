// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX shell templates, not JavaScript templates.
/**
 * On-demand cloud pool host step and bounded pool runtime on the primary `app` server
 * (Feature 058 Wave B, ADR 0042 Amendment — Version 2 on-demand cloud pool, #194).
 *
 * Security invariants (Constitution I, III & IV):
 * - The scoped cloud controller token (`ApplySecrets.controllerToken`), dedicated OpenTofu pool
 *   state encryption passphrase (`ApplySecrets.poolStatePassphrase`, never shared with the main
 *   root), and pre-assigned static WireGuard peer keys (`ApplySecrets.poolWireguardKeys`) arrive
 *   ONLY on stdin at apply time, are verified against their SHA-256 hashes in the approved plan,
 *   and are stored strictly in root-owned `0600` files inside `0700` `/etc/opscrew/controllers/<app>/`.
 * - The vendored OpenTofu pool root in `/srv/apps/<app>/.controllers/pool/` is verified file-by-file
 *   against its approved SHA-256 manifest.
 * - `/usr/local/lib/opscrew/autoscale-pool-action.sh` executes ONLY three bounded actions
 *   (`ensure <copy>`, `destroy <copy>`, `destroy-all`) restricted strictly to copy names declared
 *   in the approved recipe, transferring the running image directly over WireGuard via
 *   `docker save | ssh ... docker load` so zero container registry credentials live on any server.
 * - Token rotation (`rotateTokenOnly: true`) replaces only `/etc/opscrew/controllers/<app>/controller-token`
 *   through a hash-approved host plan (`opscrew rotate controller-token`, ADR 0042 D5).
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { COPY_CONTROL_KNOWN_HOSTS_REL, COPY_CONTROL_PRIVATE_KEY_REL } from "./copy-control";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
  ServerNameSchema,
  Sha256Schema,
} from "./types";

export const AUTOSCALE_POOL_SCRIPT_VERSION = 1;
export const AUTOSCALE_POOL_ACTION_SCRIPT = "/usr/local/lib/opscrew/autoscale-pool-action.sh";
export const AUTOSCALE_POOL_SECRETS_ROOT = "/etc/opscrew/controllers";

/** ADR 0042 D5 blast-radius disclosure required in plan approvals, design summaries, and docs. */
export const AUTOSCALE_V2_CREDENTIAL_DISCLOSURE =
  "On-demand cloud pool autoscaling stores a dedicated, project-scoped cloud controller token on your server `app` (root-owned, mode 0600, never in git, GitHub, plans, or logs), verified read-only by probeControllerToken to see only this app's pool. Anyone with root on `app` or in its docker group (including the deploy runner) can use that token to create servers up to the provider project's quota, beyond your monthlyBudgetCap. Set your cloud provider's project server limit or spending alert for that pool project.";

export function autoscalePoolSecretsDir(app: string): string {
  return `${AUTOSCALE_POOL_SECRETS_ROOT}/${app}`;
}

export function autoscalePoolTokenFile(app: string): string {
  return `${autoscalePoolSecretsDir(app)}/controller-token`;
}

export function autoscalePoolPassphraseFile(app: string): string {
  return `${autoscalePoolSecretsDir(app)}/pool-state.passphrase`;
}

export function autoscalePoolWgKeysFile(app: string): string {
  return `${autoscalePoolSecretsDir(app)}/pool-wg-keys.json`;
}

export function autoscalePoolRootDir(app: string): string {
  return `${APPS_DIR}/${app}/.controllers/pool`;
}

const POOL_FILE_PREFIX = "poolFile:";
const PoolFileNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const ProviderTokenEnvSchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);

/**
 * Readable POSIX `sh` helper (`/usr/local/lib/opscrew/autoscale-pool-action.sh`, version 1)
 * invoked by the autoscaler or `opscrew destroy` to provision/destroy bounded on-demand pool
 * copies with encrypted OpenTofu state and transfer the running image over WireGuard.
 */
export function renderAutoscalePoolActionScript(): string {
  return `#!/bin/sh
# opscrew-autoscale-pool-action version ${AUTOSCALE_POOL_SCRIPT_VERSION}
# Managed by OpsCrew: bounded OpenTofu on-demand cloud pool helper (ADR 0042 v2, #194).
# Executes ONLY: ensure <copy> | destroy <copy> | destroy-all.
set -eu
LC_ALL=C
export LC_ALL

ACTION="\${1:-}"
APP="\${2:-}"
TARGET_COPY="\${3:-}"

APPS_ROOT="\${OPSCREW_APPS_ROOT:-${APPS_DIR}}"
SECRETS_ROOT="\${OPSCREW_POOL_SECRETS_ROOT:-${AUTOSCALE_POOL_SECRETS_ROOT}}"
SYSTEMD_DIR="\${OPSCREW_SYSTEMD_DIR:-/etc/systemd/system}"
PROVIDER_TOKEN_ENV="\${OPSCREW_POOL_TOKEN_ENV:-HCLOUD_TOKEN}"

fail() {
  echo "opscrew-autoscale-pool: $*" >&2
  exit 1
}

case "$APP" in ''|-*|*[!a-z0-9-]*) fail "invalid app name" ;; esac
case "$PROVIDER_TOKEN_ENV" in ''|*[!A-Z0-9_]*) fail "invalid provider token env name" ;; esac

APP_DIR="$APPS_ROOT/$APP"
CTRL_DIR="$APP_DIR/.controllers"
POOL_DIR="$CTRL_DIR/pool"
STATE_LIST="$POOL_DIR/.provisioned-copies"
SECRETS_DIR="$SECRETS_ROOT/$APP"
TOKEN_FILE="$SECRETS_DIR/controller-token"
PASS_FILE="$SECRETS_DIR/pool-state.passphrase"
WG_FILE="$SECRETS_DIR/pool-wg-keys.json"
RECIPE_FILE="$CTRL_DIR/autoscale.json"
DROPIN_FILE="$SYSTEMD_DIR/opscrew-autoscale@\${APP}.service.d/recipe.conf"
COPY_KEY="$CTRL_DIR/${COPY_CONTROL_PRIVATE_KEY_REL}"
KNOWN_HOSTS="$CTRL_DIR/${COPY_CONTROL_KNOWN_HOSTS_REL}"

require_secret_file() {
  _f="$1"
  [ ! -L "$_f" ] && [ -f "$_f" ] || fail "$_f is missing or a symbolic link."
  _perm=$(stat -c %u:%a "$_f" 2>/dev/null || echo "")
  [ "$_perm" = "0:600" ] || fail "$_f must be owned by root with mode 0600 (got $_perm)."
}

require_secret_file "$TOKEN_FILE"
require_secret_file "$PASS_FILE"
require_secret_file "$WG_FILE"
[ -d "$POOL_DIR" ] && [ ! -L "$POOL_DIR" ] || fail "$POOL_DIR is missing."
command -v tofu >/dev/null 2>&1 || fail "OpenTofu (tofu) is required for encrypted pool state."

# Load secrets strictly into environment of this subshell; never print them.
POOL_TOKEN=$(tr -d '\\r\\n' < "$TOKEN_FILE")
[ -n "$POOL_TOKEN" ] || fail "Empty controller token."
TF_VAR_state_passphrase=$(tr -d '\\r\\n' < "$PASS_FILE")
[ -n "$TF_VAR_state_passphrase" ] || fail "Empty pool state passphrase."
TF_VAR_pool_wg_keys=$(cat "$WG_FILE")
[ -n "$TF_VAR_pool_wg_keys" ] || fail "Empty pool WireGuard keys."
export TF_VAR_state_passphrase TF_VAR_pool_wg_keys
eval "export $PROVIDER_TOKEN_ENV=\\"\\$POOL_TOKEN\\""
POOL_TOKEN=''

if [ "$ACTION" = "destroy-all" ]; then
  tofu -chdir="$POOL_DIR" destroy -input=false -auto-approve
  rm -f "$STATE_LIST"
  exit 0
fi

case "$ACTION" in
  ensure|destroy) ;;
  *) fail "unsupported action (must be ensure, destroy, or destroy-all)" ;;
esac

case "$TARGET_COPY" in ''|-*|*[!a-z0-9-]*) fail "invalid copy name" ;; esac

# Hash-verify the approved recipe against the root-owned systemd drop-in BEFORE acting (ADR 0042 D2/D6).
[ ! -L "$DROPIN_FILE" ] && [ -f "$DROPIN_FILE" ] || fail "$DROPIN_FILE is missing or a symbolic link."
_dropin_perm=$(stat -c %u:%a "$DROPIN_FILE" 2>/dev/null || echo "")
case "$_dropin_perm" in
  0:644|0:600) ;;
  *) fail "$DROPIN_FILE must be owned by root with mode 0644 or 0600 (got $_dropin_perm)." ;;
esac
EXPECTED_RECIPE_SHA=$(sed -n 's/^Environment=OPSCREW_RECIPE_SHA256=//p' "$DROPIN_FILE" | head -n 1 | tr -d '\\r\\n')
case "$EXPECTED_RECIPE_SHA" in ''|*[!0-9a-f]*) fail "invalid OPSCREW_RECIPE_SHA256 in $DROPIN_FILE" ;; esac
[ "\${#EXPECTED_RECIPE_SHA}" -eq 64 ] || fail "invalid OPSCREW_RECIPE_SHA256 length in $DROPIN_FILE"

[ ! -L "$RECIPE_FILE" ] && [ -f "$RECIPE_FILE" ] || fail "$RECIPE_FILE is missing or a symbolic link."
ACTUAL_RECIPE_SHA=$(sha256sum "$RECIPE_FILE" 2>/dev/null | cut -d ' ' -f 1)
[ "$ACTUAL_RECIPE_SHA" = "$EXPECTED_RECIPE_SHA" ] || fail "$RECIPE_FILE SHA-256 does not match the approved drop-in."

# Enforce recipe copy allow-list from the hash-verified recipe (ADR 0042 D6).
ALLOWED_COPIES=$(awk '
  /^  "policy": \\{/ { in_p=1; next }
  in_p && /^  \\},?$/ { in_p=0; in_arr=0; next }
  in_p && /"statelessCopies":/ { in_arr=1 }
  in_p && in_arr {
    line=$0
    while (match(line, /"[a-z][a-z0-9-]*"/)) {
      tok=substr(line, RSTART+1, RLENGTH-2)
      if (tok != "statelessCopies") printf "%s ", tok
      line=substr(line, RSTART+RLENGTH)
    }
    if ($0 ~ /\\]/) in_arr=0
  }
' "$RECIPE_FILE")

allowed=no
for c in $ALLOWED_COPIES; do
  if [ "$c" = "$TARGET_COPY" ]; then allowed=yes; break; fi
done
[ "$allowed" = "yes" ] || fail "copy $TARGET_COPY is not in the approved statelessCopies recipe."

CURRENT=""
if [ -f "$STATE_LIST" ] && [ ! -L "$STATE_LIST" ]; then
  CURRENT=$(tr '\\n' ' ' < "$STATE_LIST")
fi

NEXT=""
for c in $CURRENT; do
  if [ "$c" = "$TARGET_COPY" ]; then continue; fi
  NEXT="$NEXT $c"
done
if [ "$ACTION" = "ensure" ]; then
  NEXT="$NEXT $TARGET_COPY"
fi

# On ensure: independently verify maxCopies and monthlyBudgetCap from the hash-verified recipe
# BEFORE running tofu apply or modifying .provisioned-copies (Constitution I, ADR 0042 D2).
if [ "$ACTION" = "ensure" ]; then
  _bounds=$(awk '
    function num_val(s) { sub(/^[^:]*:[ \\t]*/, "", s); sub(/,[ \\t]*$/, "", s); sub(/[ \\t\\r]+$/, "", s); return s }
    function str_val(s) { sub(/^[^:]*:[ \\t]*"/, "", s); sub(/",[ \\t\\r]*$/, "", s); sub(/"[ \\t\\r]*$/, "", s); return s }
    /^  "policy": \\{/ { sec="policy"; subsec=""; next }
    /^  "pricing": \\{/ { sec="pricing"; subsec=""; next }
    /^  \\},?$/ { sec=""; subsec=""; next }
    sec == "policy" && /^    "monthlyBudgetCap": \\{/ { subsec="cap"; next }
    sec == "policy" && subsec == "cap" && /^    \\},?$/ { subsec=""; next }
    sec == "policy" && subsec == "" && /^    "maxCopies":/ { max_copies = num_val($0) }
    sec == "policy" && subsec == "" && /^    "billing":/ { pol_billing = str_val($0) }
    sec == "policy" && subsec == "cap" && /^      "amount":/ { cap_amount = num_val($0) }
    sec == "policy" && subsec == "cap" && /^      "currency":/ { cap_currency = str_val($0) }
    sec == "pricing" && /^    "billing":/ { pr_billing = str_val($0) }
    sec == "pricing" && /^    "currency":/ { pr_currency = str_val($0) }
    sec == "pricing" && /^    "unitMonthlyCost":/ { unit_cost = num_val($0) }
    sec == "pricing" && /^    "fixedMonthlyCost":/ { fixed_cost = num_val($0) }
    sec == "pricing" && /^    "monthlyTotal":/ { monthly_total = num_val($0) }
    END {
      printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n", max_copies, pol_billing, cap_amount, cap_currency, pr_billing, pr_currency, unit_cost, fixed_cost, monthly_total
    }
  ' "$RECIPE_FILE")
  MAX_COPIES=$(printf '%s\\n' "$_bounds" | sed -n '1p')
  POL_BILLING=$(printf '%s\\n' "$_bounds" | sed -n '2p')
  CAP_AMOUNT=$(printf '%s\\n' "$_bounds" | sed -n '3p')
  CAP_CURRENCY=$(printf '%s\\n' "$_bounds" | sed -n '4p')
  PR_BILLING=$(printf '%s\\n' "$_bounds" | sed -n '5p')
  PR_CURRENCY=$(printf '%s\\n' "$_bounds" | sed -n '6p')
  UNIT_COST=$(printf '%s\\n' "$_bounds" | sed -n '7p')
  FIXED_COST=$(printf '%s\\n' "$_bounds" | sed -n '8p')
  MONTHLY_TOTAL=$(printf '%s\\n' "$_bounds" | sed -n '9p')

  case "$MAX_COPIES" in ''|0|*[!0-9]*) fail "recipe is missing a valid positive maxCopies bound." ;; esac
  [ -n "$CAP_CURRENCY" ] && [ "$CAP_CURRENCY" = "$PR_CURRENCY" ] || fail "recipe pricing currency ($PR_CURRENCY) does not match monthlyBudgetCap currency ($CAP_CURRENCY)."
  [ -n "$POL_BILLING" ] && [ "$POL_BILLING" = "$PR_BILLING" ] || fail "recipe pricing billing ($PR_BILLING) does not match policy billing ($POL_BILLING)."

  NEXT_POOL_COUNT=0
  for c in $NEXT; do
    NEXT_POOL_COUNT=$((NEXT_POOL_COUNT + 1))
  done
  TARGET_COPIES=$((1 + NEXT_POOL_COUNT))
  if [ "$TARGET_COPIES" -gt "$MAX_COPIES" ]; then
    fail "ensure $TARGET_COPY would reach $TARGET_COPIES total copies, exceeding approved maxCopies ($MAX_COPIES)."
  fi

  _budget_check=$(awk -v billing="$PR_BILLING" -v target="$TARGET_COPIES" -v cap="$CAP_AMOUNT" -v unit="$UNIT_COST" -v fixed="$FIXED_COST" -v total="$MONTHLY_TOTAL" '
    function is_num(x) { return (x ~ /^[0-9]+(\\.[0-9]+)?$/) }
    BEGIN {
      if (!is_num(cap) || (cap + 0) <= 0) { print "invalid:monthlyBudgetCap"; exit }
      if (billing == "per-copy") {
        if (!is_num(unit) || (unit + 0) <= 0 || !is_num(fixed) || (fixed + 0) < 0) {
          print "invalid:per-copy pricing"; exit
        }
        projected = (fixed + 0) + (target + 0) * (unit + 0)
      } else if (billing == "kept") {
        if (!is_num(total) || (total + 0) < 0) {
          print "invalid:kept pricing"; exit
        }
        projected = (total + 0)
      } else {
        print "invalid:unknown billing"; exit
      }
      if (projected > (cap + 0)) {
        printf "over:%.2f\\n", projected
      } else {
        printf "ok:%.2f\\n", projected
      }
    }
  ')
  case "$_budget_check" in
    ok:*) ;;
    over:*)
      _proj=\${_budget_check#over:}
      fail "ensure $TARGET_COPY projected monthly cost ($_proj $CAP_CURRENCY) exceeds approved monthlyBudgetCap ($CAP_AMOUNT $CAP_CURRENCY)."
      ;;
    *)
      fail "refusing to scale out: cannot establish that projected cost fits monthlyBudgetCap ($_budget_check)."
      ;;
  esac
fi

# Format JSON array for -var="active_copies=[...]"
JSON_LIST=""
for c in $NEXT; do
  if [ -n "$JSON_LIST" ]; then JSON_LIST="$JSON_LIST,"; fi
  JSON_LIST="$JSON_LIST\\"$c\\""
done

tofu -chdir="$POOL_DIR" apply -input=false -auto-approve -var="active_copies=[$JSON_LIST]"

TMP_LIST=$(mktemp "$POOL_DIR/.provisioned.XXXXXX")
trap 'rm -f "$TMP_LIST"' EXIT
for c in $NEXT; do
  printf '%s\\n' "$c" >> "$TMP_LIST"
done
mv -f "$TMP_LIST" "$STATE_LIST"

# On ensure: transfer the running image from app to the copy over WireGuard (zero registry creds).
if [ "$ACTION" = "ensure" ]; then
  RUNNING_IMAGE="\${OPSCREW_RUNNING_IMAGE:-}"
  if [ -z "$RUNNING_IMAGE" ] && [ -f "$APP_DIR/.env" ]; then
    RUNNING_IMAGE=$(sed -n 's/^APP_IMAGE=//p' "$APP_DIR/.env" | head -n 1 | tr -d '\\r')
  fi
  COPY_WG_IP="\${OPSCREW_COPY_WG_IP:-}"
  if [ -n "$RUNNING_IMAGE" ] && [ -n "$COPY_WG_IP" ]; then
    docker save "$RUNNING_IMAGE" | ssh \\
      -i "$COPY_KEY" \\
      -o BatchMode=yes \\
      -o StrictHostKeyChecking=yes \\
      -o UserKnownHostsFile="$KNOWN_HOSTS" \\
      "deploy@$COPY_WG_IP" "docker load"
  fi
fi
`;
}

export function autoscalePoolActionScriptSha256(): string {
  return sha256Hex(renderAutoscalePoolActionScript());
}

export const AutoscalePoolInstallParamsSchema = z.object({
  app: AppNameSchema,
  providerTokenEnv: ProviderTokenEnvSchema,
  allowedCopies: z.string().min(1),
  controllerTokenSha256: Sha256Schema,
  poolPassphraseSha256: Sha256Schema,
  poolWgKeysSha256: Sha256Schema,
  actionScriptVersion: z.number().int().positive(),
  actionScriptSha256: Sha256Schema,
});

export const AutoscalePoolRotateTokenParamsSchema = z.strictObject({
  rotateTokenOnly: z.literal(true),
  app: AppNameSchema,
  controllerTokenSha256: Sha256Schema,
});

export const AutoscalePoolRemoveParamsSchema = z.strictObject({
  remove: z.literal(true),
  app: AppNameSchema,
  providerTokenEnv: ProviderTokenEnvSchema,
  shared: z.boolean(),
});

export type PlanAutoscalePoolOptions =
  | {
      app: string;
      providerTokenEnv: string;
      allowedCopies: readonly string[];
      controllerTokenSha256: string;
      poolPassphraseSha256: string;
      poolWgKeysSha256: string;
      poolFiles: Readonly<Record<string, string>>;
      allowDestroy?: boolean | undefined;
      remove?: false | undefined;
      rotateTokenOnly?: false | undefined;
    }
  | {
      app: string;
      rotateTokenOnly: true;
      controllerTokenSha256: string;
    }
  | {
      app: string;
      providerTokenEnv: string;
      remove: true;
      shared?: boolean | undefined;
    };

/**
 * Builds a standalone hash-bindable {@link HostPlan} installing, rotating the controller token of,
 * or removing the on-demand cloud pool setup on `app` (ADR 0042 v2, #194).
 */
export function planAutoscalePool(options: PlanAutoscalePoolOptions): HostPlan {
  AppNameSchema.parse(options.app);

  if ("remove" in options && options.remove === true) {
    ProviderTokenEnvSchema.parse(options.providerTokenEnv);
    const step: HostStep = {
      id: "autoscale-pool",
      title: `Destroy on-demand cloud pool and remove controller pool secrets for "${options.app}"`,
      scope: "app",
      state: "change",
      reason:
        "Destroys any active on-demand pool servers via OpenTofu, then removes the root-only pool token, state passphrase, WireGuard pool keys, and pool OpenTofu root.",
      params: {
        remove: true,
        app: options.app,
        providerTokenEnv: options.providerTokenEnv,
        shared: options.shared !== false,
      },
    };
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: options.app,
      findings: [],
      steps: [step],
      deleteData: true,
    };
  }

  if ("rotateTokenOnly" in options && options.rotateTokenOnly === true) {
    Sha256Schema.parse(options.controllerTokenSha256);
    const step: HostStep = {
      id: "autoscale-pool",
      title: `Rotate on-demand autoscaling pool controller token for "${options.app}"`,
      scope: "app",
      state: "change",
      reason: `Replaces ${autoscalePoolTokenFile(options.app)} (root:root, 0600) with the new probe-verified controller token supplied on stdin.`,
      params: {
        rotateTokenOnly: true,
        app: options.app,
        controllerTokenSha256: options.controllerTokenSha256,
      },
    };
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: options.app,
      findings: [],
      steps: [step],
    };
  }

  ProviderTokenEnvSchema.parse(options.providerTokenEnv);
  Sha256Schema.parse(options.controllerTokenSha256);
  Sha256Schema.parse(options.poolPassphraseSha256);
  Sha256Schema.parse(options.poolWgKeysSha256);
  if (options.allowedCopies.length === 0) {
    throw new OpsCrewError("INVALID_INPUT", "On-demand pool requires at least one copy name.");
  }
  for (const copy of options.allowedCopies) ServerNameSchema.parse(copy);

  const fileEntries = Object.entries(options.poolFiles).sort(([a], [b]) => a.localeCompare(b));
  if (fileEntries.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "On-demand pool requires rendered OpenTofu root files.",
    );
  }
  const fileParams: Record<string, string> = {};
  for (const [name, content] of fileEntries) {
    PoolFileNameSchema.parse(name);
    fileParams[`${POOL_FILE_PREFIX}${name}`] = content;
  }

  const step: HostStep = {
    id: "autoscale-pool",
    title: `Configure on-demand cloud pool OpenTofu root and isolated secrets for "${options.app}"`,
    scope: "app",
    state: "change",
    reason: `Installs root-owned ${AUTOSCALE_POOL_ACTION_SCRIPT}, encrypted OpenTofu pool root in ${autoscalePoolRootDir(options.app)}, and root-only 0600 credentials in ${autoscalePoolSecretsDir(options.app)}.`,
    params: {
      app: options.app,
      providerTokenEnv: options.providerTokenEnv,
      allowedCopies: options.allowedCopies.join(" "),
      controllerTokenSha256: options.controllerTokenSha256,
      poolPassphraseSha256: options.poolPassphraseSha256,
      poolWgKeysSha256: options.poolWgKeysSha256,
      actionScriptVersion: AUTOSCALE_POOL_SCRIPT_VERSION,
      actionScriptSha256: autoscalePoolActionScriptSha256(),
      ...fileParams,
    },
  };
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
    steps: [step],
    ...(options.allowDestroy === true ? { deleteData: true } : {}),
  };
}

const FAIL_FN = `fail() { echo "$1" >&2; exit "\${2:-1}"; }\n`;

/** Renders check/apply/verify scripts for the `autoscale-pool` host step (ADR 0042 v2). */
export function autoscalePoolStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) {
    const parsed = AutoscalePoolRemoveParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError("INVALID_INPUT", 'The "autoscale-pool" removal step is invalid.');
    }
    const p = parsed.data;
    const scriptParams = {
      APP: p.app,
      PROVIDER_TOKEN_ENV: p.providerTokenEnv,
      SHARED: p.shared ? "yes" : "no",
      SECRETS_DIR: autoscalePoolSecretsDir(p.app),
      POOL_DIR: autoscalePoolRootDir(p.app),
      ACTION_SCRIPT: AUTOSCALE_POOL_ACTION_SCRIPT,
    };
    return {
      check: buildScript(
        "autoscale-pool.remove.check",
        scriptParams,
        `left=no
if [ -d "$SECRETS_DIR" ] || [ -d "$POOL_DIR" ]; then left=yes; fi
if [ "$SHARED" = yes ] && [ -e "$ACTION_SCRIPT" ]; then left=yes; fi
if [ "$left" = no ]; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript(
        "autoscale-pool.remove.apply",
        scriptParams,
        `if [ -x "$ACTION_SCRIPT" ] && [ -d "$POOL_DIR" ] && [ -f "$SECRETS_DIR/controller-token" ]; then
  OPSCREW_POOL_TOKEN_ENV="$PROVIDER_TOKEN_ENV" "$ACTION_SCRIPT" destroy-all "$APP" || true
fi
rm -rf "$SECRETS_DIR" "$POOL_DIR"
if [ "$SHARED" = yes ]; then rm -f "$ACTION_SCRIPT"; fi`,
      ),
      verify: buildScript(
        "autoscale-pool.remove.verify",
        scriptParams,
        `${FAIL_FN}[ ! -e "$SECRETS_DIR" ] || fail "$SECRETS_DIR still exists." 5
[ ! -e "$POOL_DIR" ] || fail "$POOL_DIR still exists." 5
if [ "$SHARED" = yes ]; then
  [ ! -e "$ACTION_SCRIPT" ] || fail "$ACTION_SCRIPT still exists." 5
fi`,
      ),
      doing: "destroying the on-demand cloud pool and removing its secrets",
      timeoutMs: 10 * 60_000,
    };
  }

  if (step.params.rotateTokenOnly === true) {
    const parsed = AutoscalePoolRotateTokenParamsSchema.safeParse(step.params);
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        'The "autoscale-pool" token rotation step is invalid.',
      );
    }
    const p = parsed.data;
    const scriptParams = {
      SECRETS_DIR: autoscalePoolSecretsDir(p.app),
      TOKEN_FILE: autoscalePoolTokenFile(p.app),
      TOKEN_SHA256: p.controllerTokenSha256,
    };
    return {
      check: buildScript(
        "autoscale-pool.rotate.check",
        scriptParams,
        `ok=yes
[ -f "$TOKEN_FILE" ] && [ ! -L "$TOKEN_FILE" ] && [ "$(stat -c %u:%a "$TOKEN_FILE" 2>/dev/null)" = "0:600" ] || ok=no
if [ "$ok" = yes ]; then
  cur=$(tr -d '\\r\\n' < "$TOKEN_FILE")
  cur_sha=$(printf '%s' "$cur" | sha256sum | cut -d ' ' -f 1)
  cur=''
  [ "$cur_sha" = "$TOKEN_SHA256" ] || ok=no
fi
if [ "$ok" = yes ]; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript(
        "autoscale-pool.rotate.apply",
        scriptParams,
        `${FAIL_FN}umask 077
tok=''
IFS= read -r tok || true
[ -n "$tok" ] || fail "Pool controller token did not arrive on stdin." 2
tok_sha=$(printf '%s' "$tok" | sha256sum | cut -d ' ' -f 1)
if [ "$tok_sha" != "$TOKEN_SHA256" ]; then
  tok=''
  fail "Pool controller token does not match the SHA-256 hash approved in the host plan." 2
fi
[ ! -L "$SECRETS_DIR" ] || { tok=''; fail "$SECRETS_DIR is a symbolic link." 2; }
[ ! -L "$TOKEN_FILE" ] || { tok=''; fail "$TOKEN_FILE is a symbolic link." 2; }
mkdir -p "$SECRETS_DIR"
chmod 0700 "$SECRETS_DIR"
chown 0:0 "$SECRETS_DIR" 2>/dev/null || true
tmp=$(mktemp "$SECRETS_DIR/.token.XXXXXX")
printf '%s\\n' "$tok" > "$tmp"
tok=''
chmod 0600 "$tmp"
chown 0:0 "$tmp" 2>/dev/null || true
mv -f "$tmp" "$TOKEN_FILE"`,
      ),
      verify: buildScript(
        "autoscale-pool.rotate.verify",
        scriptParams,
        `${FAIL_FN}[ -f "$TOKEN_FILE" ] && [ ! -L "$TOKEN_FILE" ] || fail "$TOKEN_FILE is missing." 5
[ "$(stat -c %u:%a "$TOKEN_FILE" 2>/dev/null)" = "0:600" ] || fail "$TOKEN_FILE must be root:root 0600." 5
cur=$(tr -d '\\r\\n' < "$TOKEN_FILE")
cur_sha=$(printf '%s' "$cur" | sha256sum | cut -d ' ' -f 1)
cur=''
[ "$cur_sha" = "$TOKEN_SHA256" ] || fail "$TOKEN_FILE hash mismatch." 5`,
      ),
      secrets: { names: ["controllerToken"], required: true },
      doing: "rotating the on-demand cloud pool controller token",
      timeoutMs: 60_000,
    };
  }

  const parsed = AutoscalePoolInstallParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The "autoscale-pool" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
    );
  }
  const p = parsed.data;
  const poolFiles: Array<[string, string]> = Object.entries(step.params)
    .filter(([k, v]) => k.startsWith(POOL_FILE_PREFIX) && typeof v === "string")
    .map(([k, v]): [string, string] => [k.slice(POOL_FILE_PREFIX.length), v as string])
    .sort(([a], [b]) => a.localeCompare(b));
  if (poolFiles.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      'The "autoscale-pool" step has no pool OpenTofu files.',
    );
  }
  for (const [name] of poolFiles) PoolFileNameSchema.parse(name);

  const actionScriptText = renderAutoscalePoolActionScript();
  const payloadLines = [
    Buffer.from(actionScriptText, "utf8").toString("base64"),
    ...poolFiles.map(([, content]) => Buffer.from(content, "utf8").toString("base64")),
  ];
  const manifest = poolFiles.map(([name, content]) => `${name}:${sha256Hex(content)}`).join(" ");

  const scriptParams = {
    APP: p.app,
    PROVIDER_TOKEN_ENV: p.providerTokenEnv,
    TOKEN_SHA256: p.controllerTokenSha256,
    PASS_SHA256: p.poolPassphraseSha256,
    WG_KEYS_SHA256: p.poolWgKeysSha256,
    ACTION_SHA256: p.actionScriptSha256,
    SECRETS_DIR: autoscalePoolSecretsDir(p.app),
    TOKEN_FILE: autoscalePoolTokenFile(p.app),
    PASS_FILE: autoscalePoolPassphraseFile(p.app),
    WG_FILE: autoscalePoolWgKeysFile(p.app),
    POOL_DIR: autoscalePoolRootDir(p.app),
    ACTION_SCRIPT: AUTOSCALE_POOL_ACTION_SCRIPT,
    MANIFEST: manifest,
    FILE_NAMES: poolFiles.map(([name]) => name).join(" "),
  };

  return {
    check: buildScript(
      "autoscale-pool.check",
      scriptParams,
      `sha_of() { sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1; }
ok=yes
for f in "$TOKEN_FILE" "$PASS_FILE" "$WG_FILE"; do
  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c %u:%a "$f" 2>/dev/null)" = "0:600" ] || ok=no
done
if [ "$ok" = yes ]; then
  t=$(tr -d '\\r\\n' < "$TOKEN_FILE")
  [ "$(printf '%s' "$t" | sha256sum | cut -d ' ' -f 1)" = "$TOKEN_SHA256" ] || ok=no
  t=''
  ps=$(tr -d '\\r\\n' < "$PASS_FILE")
  [ "$(printf '%s' "$ps" | sha256sum | cut -d ' ' -f 1)" = "$PASS_SHA256" ] || ok=no
  ps=''
  [ "$(sha_of "$WG_FILE")" = "$WG_KEYS_SHA256" ] || ok=no
fi
[ -f "$ACTION_SCRIPT" ] && [ ! -L "$ACTION_SCRIPT" ] && [ "$(stat -c %u:%a "$ACTION_SCRIPT" 2>/dev/null)" = "0:755" ] && [ "$(sha_of "$ACTION_SCRIPT")" = "$ACTION_SHA256" ] || ok=no
for entry in $MANIFEST; do
  name=\${entry%%:*}
  exp=\${entry#*:}
  [ -f "$POOL_DIR/$name" ] && [ ! -L "$POOL_DIR/$name" ] && [ "$(sha_of "$POOL_DIR/$name")" = "$exp" ] || ok=no
done
if [ "$ok" = yes ]; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "autoscale-pool.apply",
      scriptParams,
      `${FAIL_FN}umask 077
tok=''
pass=''
wg_b64=''
IFS= read -r tok || true
IFS= read -r pass || true
IFS= read -r wg_b64 || true
[ -n "$tok" ] || fail "Pool controller token did not arrive on stdin." 2
[ -n "$pass" ] || fail "Pool state passphrase did not arrive on stdin." 2
[ -n "$wg_b64" ] || fail "Pool WireGuard keys did not arrive on stdin." 2
if [ "$(printf '%s' "$tok" | sha256sum | cut -d ' ' -f 1)" != "$TOKEN_SHA256" ]; then
  tok=''; pass=''; wg_b64=''
  fail "Pool controller token SHA-256 mismatch." 2
fi
if [ "$(printf '%s' "$pass" | sha256sum | cut -d ' ' -f 1)" != "$PASS_SHA256" ]; then
  tok=''; pass=''; wg_b64=''
  fail "Pool state passphrase SHA-256 mismatch." 2
fi

[ ! -L "$SECRETS_DIR" ] || { tok=''; pass=''; wg_b64=''; fail "$SECRETS_DIR is a symbolic link." 2; }
mkdir -p "$SECRETS_DIR"
chmod 0700 "$SECRETS_DIR"
chown 0:0 "$SECRETS_DIR" 2>/dev/null || true

wg_tmp=$(mktemp "$SECRETS_DIR/.wg.XXXXXX")
printf '%s' "$wg_b64" | base64 -d > "$wg_tmp" || { rm -f "$wg_tmp"; tok=''; pass=''; wg_b64=''; fail "Could not decode pool WireGuard keys." 2; }
wg_b64=''
if [ "$(sha256sum "$wg_tmp" | cut -d ' ' -f 1)" != "$WG_KEYS_SHA256" ]; then
  rm -f "$wg_tmp"; tok=''; pass=''
  fail "Pool WireGuard keys SHA-256 mismatch." 2
fi
chmod 0600 "$wg_tmp"
chown 0:0 "$wg_tmp" 2>/dev/null || true
mv -f "$wg_tmp" "$WG_FILE"

tok_tmp=$(mktemp "$SECRETS_DIR/.tok.XXXXXX")
printf '%s\\n' "$tok" > "$tok_tmp"
tok=''
chmod 0600 "$tok_tmp"
chown 0:0 "$tok_tmp" 2>/dev/null || true
mv -f "$tok_tmp" "$TOKEN_FILE"

pass_tmp=$(mktemp "$SECRETS_DIR/.pass.XXXXXX")
printf '%s\\n' "$pass" > "$pass_tmp"
pass=''
chmod 0600 "$pass_tmp"
chown 0:0 "$pass_tmp" 2>/dev/null || true
mv -f "$pass_tmp" "$PASS_FILE"

read_b64_to() {
  _dest=$1 _mode=$2 _exp=$3
  _b64=''
  IFS= read -r _b64 || true
  [ -n "$_b64" ] || fail "Missing payload for $_dest." 2
  [ ! -L "$_dest" ] || fail "$_dest is a symbolic link." 2
  _dir=$(dirname "$_dest")
  mkdir -p "$_dir"
  _tmp=$(mktemp "$_dir/.opscrew-tmp.XXXXXX")
  printf '%s' "$_b64" | base64 -d > "$_tmp" || { rm -f "$_tmp"; fail "Could not decode $_dest." 2; }
  if [ "$(sha256sum "$_tmp" | cut -d ' ' -f 1)" != "$_exp" ]; then
    rm -f "$_tmp"
    fail "SHA-256 mismatch while installing $_dest." 2
  fi
  chmod "$_mode" "$_tmp"
  chown 0:0 "$_tmp" 2>/dev/null || true
  mv -f "$_tmp" "$_dest"
}

read_b64_to "$ACTION_SCRIPT" 0755 "$ACTION_SHA256"

[ ! -L "$POOL_DIR" ] || fail "$POOL_DIR is a symbolic link." 2
mkdir -p "$POOL_DIR"
chmod 0750 "$POOL_DIR"
for entry in $MANIFEST; do
  name=\${entry%%:*}
  exp=\${entry#*:}
  read_b64_to "$POOL_DIR/$name" 0644 "$exp"
done

if command -v tofu >/dev/null 2>&1; then
  TF_VAR_state_passphrase=$(tr -d '\\r\\n' < "$PASS_FILE") tofu -chdir="$POOL_DIR" init -input=false >/dev/null
fi`,
    ),
    verify: buildScript(
      "autoscale-pool.verify",
      scriptParams,
      `${FAIL_FN}for f in "$TOKEN_FILE" "$PASS_FILE" "$WG_FILE"; do
  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c %u:%a "$f" 2>/dev/null)" = "0:600" ] || fail "$f must be root:root 0600." 5
done
[ -x "$ACTION_SCRIPT" ] && [ ! -L "$ACTION_SCRIPT" ] || fail "$ACTION_SCRIPT is missing or not executable." 5
for name in $FILE_NAMES; do
  [ -f "$POOL_DIR/$name" ] && [ ! -L "$POOL_DIR/$name" ] || fail "$POOL_DIR/$name is missing." 5
done`,
    ),
    secrets: {
      names: ["controllerToken", "poolStatePassphrase", "poolWireguardKeys"],
      required: true,
    },
    payload: `${payloadLines.join("\n")}\n`,
    doing: "configuring the on-demand cloud pool OpenTofu root and root-only secrets",
    timeoutMs: 5 * 60_000,
  };
}
