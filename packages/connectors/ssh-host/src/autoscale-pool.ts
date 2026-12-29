/**
 * The credential of an app's on-demand pool on the server `app` (feature 100; ADR 0042, amendment
 * of 2026-12-23, points 5 and 13).
 *
 * It arrives only on stdin when the plan is applied (`ApplySecrets.controllerToken`), is checked
 * against the SHA-256 in the approved plan, and is kept in a file of root alone (0600) in a folder
 * of root alone (0700). The plan, the log and the audit never have it.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
  Sha256Schema,
} from "./types";

const SECRETS_ROOT = "/etc/opscrew/controllers";

/**
 * What the user is told before a pool's credential is put on `app` (ADR 0042, point 5). `place`: what
 * holds the pool alone, as its provider names it.
 */
export function poolCredentialDisclosure(place: string): string {
  const limits =
    place === "account" ? "that account's own limits" : `that ${place}'s or account's own limits`;
  return `On-demand scaling keeps a cloud credential of its own on your server \`app\`: in a file only root can read, never in git, on GitHub, in a plan or in a log. OpsCrew checked, without changing anything, that it reaches nothing but this app's pool. Whoever is root on \`app\` or in its docker group (the deploy runner too) can use it to create servers and anything else that provider sells, up to ${limits} and beyond your monthlyBudgetCap. Set the provider's own limit or a spending alert for it.`;
}

/** Root's folder on `app` (0700) for what the app's pool needs and nobody else may read. */
export function poolSecretsDir(app: string): string {
  return `${SECRETS_ROOT}/${app}`;
}

/** The file on `app` that holds the pool's credential: what {@link poolCredentialText} writes. */
export function autoscalePoolTokenFile(app: string): string {
  return `${poolSecretsDir(app)}/controller-token`;
}

/**
 * The pool's credential as `app` keeps it: one line of JSON, by variable name, in the order given.
 * A provider may need several values (`controllerToken.envVars`).
 */
export function poolCredentialText(values: Readonly<Record<string, string>>): string {
  return JSON.stringify(values);
}

const PoolCredentialParamsSchema = z.strictObject({
  app: AppNameSchema,
  controllerTokenSha256: Sha256Schema,
});

/** The host plan that puts the pool's credential on `app`, or replaces it. */
export function planPoolCredential(options: { app: string; credential: string }): HostPlan {
  const params = PoolCredentialParamsSchema.parse({
    app: options.app,
    controllerTokenSha256: sha256Hex(options.credential),
  });
  const step: HostStep = {
    id: "autoscale-pool",
    title: `Put the credential of "${params.app}"'s on-demand pool on app`,
    scope: "app",
    state: "change",
    reason: `Writes ${autoscalePoolTokenFile(params.app)}, which only root can read. The credential arrives on stdin and is checked against the hash in this plan.`,
    params,
  };
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: params.app,
    findings: [],
    steps: [step],
  };
}

const FAIL_FN = `fail() { echo "$1" >&2; exit "\${2:-1}"; }\n`;

/** The scripts of the `autoscale-pool` step. */
export function autoscalePoolStepScripts(step: HostStep): StepScripts {
  const parsed = PoolCredentialParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", 'The "autoscale-pool" step is invalid.');
  }
  const { app, controllerTokenSha256 } = parsed.data;
  const scriptParams = {
    SECRETS_DIR: poolSecretsDir(app),
    TOKEN_FILE: autoscalePoolTokenFile(app),
    TOKEN_SHA256: controllerTokenSha256,
  };
  return {
    check: buildScript(
      "autoscale-pool.check",
      scriptParams,
      `ok=yes
[ -f "$TOKEN_FILE" ] && [ ! -L "$TOKEN_FILE" ] && [ "$(stat -c %u:%a "$TOKEN_FILE" 2>/dev/null)" = "0:600" ] || ok=no
if [ "$ok" = yes ]; then
  cur_sha=$(tr -d '\\r\\n' < "$TOKEN_FILE" | sha256sum | cut -d ' ' -f 1)
  [ "$cur_sha" = "$TOKEN_SHA256" ] || ok=no
fi
if [ "$ok" = yes ]; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "autoscale-pool.apply",
      scriptParams,
      `${FAIL_FN}umask 077
tok=''
IFS= read -r tok || true
[ -n "$tok" ] || fail "The pool's credential did not arrive on stdin." 2
tok_sha=$(printf '%s' "$tok" | sha256sum | cut -d ' ' -f 1)
[ "$tok_sha" = "$TOKEN_SHA256" ] || fail "The pool's credential is not the one approved in the plan." 2
[ ! -L "$SECRETS_DIR" ] || fail "$SECRETS_DIR is a symbolic link." 2
[ ! -L "$TOKEN_FILE" ] || fail "$TOKEN_FILE is a symbolic link." 2
mkdir -p "$SECRETS_DIR"
chmod 0700 "$SECRETS_DIR"
chown 0:0 "$SECRETS_DIR"
tmp=$(mktemp "$SECRETS_DIR/.token.XXXXXX")
trap 'rm -f "$tmp"' EXIT
printf '%s\\n' "$tok" > "$tmp"
chmod 0600 "$tmp"
chown 0:0 "$tmp"
mv -f "$tmp" "$TOKEN_FILE"`,
    ),
    verify: buildScript(
      "autoscale-pool.verify",
      scriptParams,
      `${FAIL_FN}[ -f "$TOKEN_FILE" ] && [ ! -L "$TOKEN_FILE" ] || fail "$TOKEN_FILE is missing." 5
[ "$(stat -c %u:%a "$TOKEN_FILE" 2>/dev/null)" = "0:600" ] || fail "$TOKEN_FILE must be root:root 0600." 5
cur_sha=$(tr -d '\\r\\n' < "$TOKEN_FILE" | sha256sum | cut -d ' ' -f 1)
[ "$cur_sha" = "$TOKEN_SHA256" ] || fail "$TOKEN_FILE does not hold the approved credential." 5`,
    ),
    secrets: { names: ["controllerToken"], required: true },
    doing: "putting the on-demand pool's credential on app",
    timeoutMs: 60_000,
  };
}
