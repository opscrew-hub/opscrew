// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Tailscale and Headscale private mesh network support (feature 056):
 * - `tailscale-mesh` host step: installs `tailscale` from Tailscale's official apt repository when
 *   absent, reads the pre-auth key exclusively from stdin into a root-only `/run/opscrew-tailscale.key`
 *   file (removed on exit), runs `tailscale up --auth-key=file:...` with tag-based server identity
 *   (and `--login-server=<url>` for Headscale), allows SSH on `tailscale0` in ufw, and optionally
 *   validates and applies a merged Headscale ACL policy via Headscale's CLI.
 * - `readTailscaleStatus`: read-only `tailscale status --json` inspection validated with zod.
 * - `readHeadscalePolicy`: read-only Headscale policy fetch (`headscale policy get` or file read).
 *
 * Auth keys never appear in host plans, command lines (`ps aux`), cloud-init, or logs.
 */
import type { RemoteExec } from "@opscrew/contracts";
import {
  MeshControlUrlSchema,
  MeshTagSchema,
  OpsCrewError,
  sha256Hex,
  TAILSCALE_INTERFACE,
} from "@opscrew/core";
import { z } from "zod";
import {
  ADDONS_DIR,
  CLOUD_ADDONS_DIR,
  HEADSCALE_HOST_PROJECT,
  UFW_NETWORK_SSH_COMMENT,
} from "./constants";
import { type HostPrivilege, readAsRoot, readFailure } from "./privilege";
import { APT_FUNCTIONS, buildScript, shellQuote } from "./shell";
import type { HostStep, SecretName } from "./types";
import { spaceList } from "./types";

export { MeshControlUrlSchema, MeshTagSchema, TAILSCALE_INTERFACE };

/** Default Headscale policy file path when Headscale runs in `policy.mode: file`. */
export const DEFAULT_HEADSCALE_POLICY_PATH = "/etc/headscale/policy.hujson";

/** Default Tailscale SaaS coordination server URL reported by `tailscale debug prefs`. */
export const TAILSCALE_DEFAULT_CONTROL_URL = "https://controlplane.tailscale.com";

/** Docker drop-in that orders Docker after `tailscaled` and waits for `tailscale0`'s IPv4 address. */
export const TAILSCALE_DOCKER_DROP_IN =
  "/etc/systemd/system/docker.service.d/opscrew-tailscale.conf";

/** Renders Docker's systemd drop-in for Tailscale/Headscale private publishing across reboots. */
export function tailscaleDockerDropIn(): string {
  return `# Managed by OpsCrew: Docker starts after tailscaled and waits for ${TAILSCALE_INTERFACE} to
# obtain an IPv4 address so services published on the tailnet address come up after a reboot.
# Wants= and a non-fatal wait keep containers starting even if the tailnet is temporarily unreachable.
# \`opscrew vpn mesh --remove\` removes this file.
[Unit]
Wants=tailscaled.service
After=tailscaled.service

[Service]
ExecStartPre=-/bin/sh -c 'i=0; while [ "$i" -lt 30 ]; do ip -4 -o addr show dev ${TAILSCALE_INTERFACE} 2>/dev/null | grep -q " inet " && exit 0; i=$((i + 1)); sleep 1; done; exit 0'
`;
}

/** Normalizes a Tailscale/Headscale control URL for equality comparison (trims trailing slash). */
export function normalizeControlUrl(url: string | null | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

/** Safe absolute path for a Headscale policy file (no whitespace or shell metacharacters). */
const HeadscalePolicyPathSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9_./-]{1,200}$/, {
    message: "must be an absolute path without spaces or shell metacharacters",
  })
  .refine((p) => !p.includes(".."), { message: "must not contain .." });

/** Parameters for the `tailscale-mesh` host step (never includes an auth key). */
export const TailscaleMeshParamsSchema = z
  .strictObject({
    provider: z.enum(["tailscale", "headscale"]),
    controlUrl: MeshControlUrlSchema.optional(),
    hostname: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, {
      message: "must be a lower-case hostname (letters, digits and hyphens)",
    }),
    tags: z.array(MeshTagSchema).min(1).max(16),
    sshPort: z.number().int().min(1).max(65535),
    acceptDns: z.boolean(),
    remove: z.literal(true).optional(),
    /**
     * Optional merged Headscale ACL policy JSON/HuJSON (non-secret) to validate with
     * `headscale policy check --file` and apply via `headscale policy set` or policy file + reload.
     */
    headscalePolicy: z
      .string()
      .min(2)
      .max(65_536)
      .refine((text) => !text.includes("\0"), { message: "must not contain NUL bytes" })
      .optional(),
    headscalePolicyPath: HeadscalePolicyPathSchema.optional(),
  })
  .refine((p) => p.provider !== "headscale" || p.controlUrl !== undefined, {
    path: ["controlUrl"],
    message: "Headscale requires an HTTPS controlUrl",
  })
  .refine((p) => p.provider !== "tailscale" || p.controlUrl === undefined, {
    path: ["controlUrl"],
    message: "Tailscale uses its default control plane and does not accept controlUrl",
  })
  .refine((p) => p.provider === "headscale" || p.headscalePolicy === undefined, {
    path: ["headscalePolicy"],
    message: "headscalePolicy is only valid when provider is headscale",
  });
export type TailscaleMeshParams = z.infer<typeof TailscaleMeshParamsSchema>;

/** Serializes validated mesh parameters into flat `HostStep.params` for canonical hashing. */
export function tailscaleMeshFields(
  params: TailscaleMeshParams,
): Record<string, string | number | boolean> {
  return {
    provider: params.provider,
    ...(params.controlUrl !== undefined ? { controlUrl: params.controlUrl } : {}),
    hostname: params.hostname,
    tags: [...new Set(params.tags)].sort().join(" "),
    sshPort: params.sshPort,
    acceptDns: params.acceptDns,
    ...(params.remove === true ? { remove: true } : {}),
    ...(params.headscalePolicy !== undefined ? { headscalePolicy: params.headscalePolicy } : {}),
    ...(params.headscalePolicyPath !== undefined
      ? { headscalePolicyPath: params.headscalePolicyPath }
      : {}),
  };
}

/** Reads `HostStep.params` back into validated {@link TailscaleMeshParams}. */
export const TailscaleMeshFieldsSchema = z
  .strictObject({
    provider: z.enum(["tailscale", "headscale"]),
    controlUrl: z.string().optional(),
    hostname: z.string(),
    tags: spaceList,
    sshPort: z.number(),
    acceptDns: z.boolean(),
    remove: z.literal(true).optional(),
    headscalePolicy: z.string().optional(),
    headscalePolicyPath: z.string().optional(),
  })
  .pipe(TailscaleMeshParamsSchema);

const MINUTE = 60_000;

/**
 * POSIX shell helper that returns 0 ONLY when:
 * - Documented `tailscale status --json --peers=false` reports `BackendState == "Running"`,
 *   `Self.HostName == "$HOSTNAME"`, and every expected tag in `$TAGS_CSV` is present on `Self.Tags`.
 * - `tailscale debug prefs` (used strictly for the two prefs that have no documented field in
 *   `tailscale status --json`) reports the expected `ControlURL` AND `NetfilterMode` set to off
 *   (`0` or `"off"`, so Tailscale never inserts `ts-forward`/`ts-input` rules above `DOCKER-USER`
 *   and ufw).
 * Using `--peers=false` avoids any peer entries in the JSON so no custom JSON parser is needed.
 */
export const SELF_MESH_CHECK_HELPER = `self_mesh_identity_matches() {
  _st="$1"; _host="$2"; _tags="$3"; _ctrl="\${4%/}"; _prefs="$5"
  [ -n "$_prefs" ] || return 1
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$_st" | jq -e --arg h "$_host" '.BackendState == "Running" and .Self.HostName == $h' >/dev/null 2>&1 || return 1
    _old_ifs="$IFS"; IFS=,
    for _t in $_tags; do
      [ -n "$_t" ] || continue
      printf '%s' "$_st" | jq -e --arg t "$_t" '((.Self.Tags // []) | index($t)) != null' >/dev/null 2>&1 || { IFS="$_old_ifs"; return 1; }
    done
    IFS="$_old_ifs"
    _live_ctrl=$(printf '%s' "$_prefs" | jq -r '.ControlURL // ""' 2>/dev/null || true)
    _live_ctrl="\${_live_ctrl%/}"
    if [ -n "$_ctrl" ]; then
      [ "$_live_ctrl" = "$_ctrl" ] || return 1
    elif [ -n "$_live_ctrl" ] && [ "$_live_ctrl" != "${TAILSCALE_DEFAULT_CONTROL_URL}" ]; then
      return 1
    fi
    return 0
  fi
  printf '%s' "$_st" | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"' || return 1
  printf '%s' "$_st" | grep -q '"HostName"[[:space:]]*:[[:space:]]*"'"$_host"'"' || return 1
  _old_ifs="$IFS"; IFS=,
  for _t in $_tags; do
    [ -n "$_t" ] || continue
    printf '%s' "$_st" | grep -q '"'"$_t"'"' || { IFS="$_old_ifs"; return 1; }
  done
  IFS="$_old_ifs"
  if printf '%s' "$_prefs" | grep -q '"ControlURL"'; then
    _live_ctrl=$(printf '%s' "$_prefs" | sed -n 's/.*"ControlURL"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)
    _live_ctrl="\${_live_ctrl%/}"
    if [ -n "$_ctrl" ]; then
      [ "$_live_ctrl" = "$_ctrl" ] || return 1
    elif [ -n "$_live_ctrl" ] && [ "$_live_ctrl" != "${TAILSCALE_DEFAULT_CONTROL_URL}" ]; then
      return 1
    fi
  fi
}
self_mesh_matches() {
  self_mesh_identity_matches "$1" "$2" "$3" "$4" "$5" || return 1
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$5" | jq -e '.NetfilterMode == 0 or .NetfilterMode == "off"' >/dev/null 2>&1 || return 1
    return 0
  fi
  printf '%s' "$5" | grep -qE '"NetfilterMode"[[:space:]]*:[[:space:]]*(0|"off")([[:space:],}]|$)' || return 1
}`;

/**
 * Generates check, apply, and verify shell scripts for the `tailscale-mesh` host step.
 * Auth keys arrive exclusively via stdin (`tailscaleAuthKey`) and are passed to `tailscale up`
 * through a root-only `/run/opscrew-tailscale.key` file removed immediately by an EXIT trap.
 */
export function tailscaleMeshStepScripts(step: HostStep): {
  check: string;
  apply: string;
  verify: string;
  secrets?: { names: readonly SecretName[]; required: boolean };
  doing: string;
  timeoutMs: number;
} {
  const parsed = TailscaleMeshFieldsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "tailscale-mesh" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
      { hint: "Run opscrew vpn mesh again to make a fresh host plan." },
    );
  }
  const p = parsed.data;
  const tagsCsv = [...new Set(p.tags)].sort().join(",");
  const policyText = p.headscalePolicy ?? "";
  const policyPath = p.headscalePolicyPath ?? DEFAULT_HEADSCALE_POLICY_PATH;
  const policyB64 = policyText !== "" ? Buffer.from(policyText, "utf8").toString("base64") : "";
  // Normalize trailing newlines so `headscale policy get` (which appends a trailing newline)
  // always hashes identically to the approved policy text.
  const policySha256 = policyText !== "" ? sha256Hex(policyText.trimEnd()) : "";
  const dropInText = tailscaleDockerDropIn();
  const dropInB64 = Buffer.from(dropInText, "utf8").toString("base64");
  const dropInSha256 = sha256Hex(dropInText);

  const scriptParams = {
    PROVIDER: p.provider,
    CONTROL_URL: normalizeControlUrl(p.controlUrl),
    HOSTNAME: p.hostname,
    TAGS_CSV: tagsCsv,
    SSH_PORT: p.sshPort,
    ACCEPT_DNS: p.acceptDns ? "true" : "false",
    IFACE: TAILSCALE_INTERFACE,
    SSH_COMMENT: UFW_NETWORK_SSH_COMMENT,
    DOCKER_DROP_IN: TAILSCALE_DOCKER_DROP_IN,
    DOCKER_DROP_IN_B64: dropInB64,
    DOCKER_DROP_IN_SHA256: dropInSha256,
    HEADSCALE_POLICY_B64: policyB64,
    HEADSCALE_POLICY_SHA256: policySha256,
    HEADSCALE_POLICY_PATH: policyPath,
  };

  const headscaleAddonHelper = `headscale_addon_dir() {
  for _d in '${ADDONS_DIR}/headscale' '${CLOUD_ADDONS_DIR}/headscale'; do
    if [ -d "$_d/config" ] && [ -f "$_d/compose.yaml" ]; then
      printf '%s' "$_d"
      return 0
    fi
  done
  return 1
}`;

  const policyCheckSnippet = `  if [ -n "$HEADSCALE_POLICY_SHA256" ]; then
    live_text=''
    if command -v headscale >/dev/null 2>&1; then
      if [ -f "$HEADSCALE_POLICY_PATH" ]; then
        live_text=$(cat "$HEADSCALE_POLICY_PATH" 2>/dev/null) || return 1
      else
        live_text=$(headscale policy get 2>/dev/null) || return 1
      fi
    elif _hs_dir=$(headscale_addon_dir) && docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$_hs_dir/compose.yaml" ps --status running --services 2>/dev/null | grep -Fxq headscale; then
      [ -f "$_hs_dir/config/policy.hujson" ] || return 1
      live_text=$(cat "$_hs_dir/config/policy.hujson" 2>/dev/null) || return 1
    else
      return 1
    fi
    live_sum=$(printf '%s' "$live_text" | sha256sum | cut -d ' ' -f 1)
    [ "$live_sum" = "$HEADSCALE_POLICY_SHA256" ] || return 1
  fi`;

  const policyApplySnippet = `if [ -n "$HEADSCALE_POLICY_B64" ]; then
  if command -v headscale >/dev/null 2>&1; then
    printf '%s' "$HEADSCALE_POLICY_B64" | base64 -d > "$POLICY_TMP"
    chmod 0644 "$POLICY_TMP"
    headscale policy check --file "$POLICY_TMP" >/dev/null || fail 'Headscale rejected the merged ACL policy (headscale policy check failed); nothing was changed.'
    if headscale policy set --file "$POLICY_TMP" >/dev/null 2>&1; then
      :
    else
      install -d -m 0755 "$(dirname "$HEADSCALE_POLICY_PATH")"
      install -m 0644 "$POLICY_TMP" "$HEADSCALE_POLICY_PATH"
      systemctl reload headscale >/dev/null 2>&1 || pkill -HUP -x headscale >/dev/null 2>&1 || true
    fi
    rm -f "$POLICY_TMP"
  elif _hs_dir=$(headscale_addon_dir) && docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$_hs_dir/compose.yaml" ps --status running --services 2>/dev/null | grep -Fxq headscale; then
    _hs_cand="$_hs_dir/config/.policy.candidate.hujson"
    printf '%s' "$HEADSCALE_POLICY_B64" | base64 -d > "$_hs_cand"
    chmod 0644 "$_hs_cand"
    if ! docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$_hs_dir/compose.yaml" exec -T headscale headscale policy check --file /etc/headscale/.policy.candidate.hujson >/dev/null 2>&1; then
      rm -f "$_hs_cand"
      fail 'Headscale rejected the merged ACL policy (headscale policy check failed); nothing was changed.'
    fi
    mv -f "$_hs_cand" "$_hs_dir/config/policy.hujson"
    docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$_hs_dir/compose.yaml" kill -s HUP headscale >/dev/null 2>&1 || true
  else
    fail 'headscale CLI (or OpsCrew self-hosted headscale add-on) is not running on this server, so OpsCrew cannot apply the Headscale ACL policy here.'
  fi
fi`;

  if (p.remove === true) {
    const verifyBody = `  if command -v tailscale >/dev/null 2>&1; then
    st=$(tailscale status --json --peers=false 2>/dev/null || true)
    if printf '%s' "$st" | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"'; then return 1; fi
  fi
  if command -v ufw >/dev/null 2>&1; then
    if ufw status 2>/dev/null | grep -qE "(^|[[:space:]])$SSH_PORT/tcp[[:space:]]+on[[:space:]]+$IFACE([[:space:]]|$)"; then return 1; fi
    if ufw show added 2>/dev/null | grep -q "in on $IFACE to any port $SSH_PORT proto tcp"; then return 1; fi
  fi
  if [ -f "$DOCKER_DROP_IN" ]; then return 1; fi
${policyCheckSnippet}`;
    return {
      check: buildScript(
        "tailscale-mesh.remove.check",
        scriptParams,
        `${APT_FUNCTIONS}
${headscaleAddonHelper}
verify_state() {
${verifyBody}
}
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
        { tolerant: true },
      ),
      apply: buildScript(
        "tailscale-mesh.remove.apply",
        scriptParams,
        `trap '' HUP PIPE
${APT_FUNCTIONS}
${headscaleAddonHelper}
POLICY_TMP=/run/opscrew-headscale-policy.hujson
cleanup_temp() { rm -f "$POLICY_TMP"; }
trap cleanup_temp EXIT INT TERM
${policyApplySnippet}
if command -v tailscale >/dev/null 2>&1; then
  tailscale logout >/dev/null 2>&1 || tailscale down >/dev/null 2>&1 || true
fi
if command -v ufw >/dev/null 2>&1; then
  ufw --force delete allow in on "$IFACE" to any port "$SSH_PORT" proto tcp >/dev/null 2>&1 || true
  ufw --force delete allow in proto udp to any port 41641 >/dev/null 2>&1 || true
fi
if [ -f "$DOCKER_DROP_IN" ]; then
  rm -f "$DOCKER_DROP_IN"
  systemctl daemon-reload >/dev/null 2>&1 || true
fi`,
      ),
      verify: buildScript(
        "tailscale-mesh.remove.verify",
        scriptParams,
        `${APT_FUNCTIONS}
${headscaleAddonHelper}
verify_state() {
${verifyBody}
}
verify_state || fail 'Tailscale is still connected, its Docker drop-in or ufw SSH rule is still present, or the Headscale policy update did not take effect.' 5`,
      ),
      doing: `leaving the ${p.provider === "headscale" ? "Headscale" : "Tailscale"} mesh network`,
      timeoutMs: 3 * MINUTE,
    };
  }

  const verifyBody = `  command -v tailscale >/dev/null 2>&1 || return 1
  systemctl is-active --quiet tailscaled || return 1
  st=$(tailscale status --json --peers=false 2>/dev/null) || return 1
  prefs=$(tailscale debug prefs 2>/dev/null || true)
  self_mesh_matches "$st" "$HOSTNAME" "$TAGS_CSV" "$CONTROL_URL" "$prefs" || return 1
  [ -f "$DOCKER_DROP_IN" ] || return 1
  [ "$(sha256sum "$DOCKER_DROP_IN" | cut -d ' ' -f 1)" = "$DOCKER_DROP_IN_SHA256" ] || return 1
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | head -n 1 | grep -q 'Status: active'; then
    ufw status 2>/dev/null | grep -qE "(^|[[:space:]])$SSH_PORT/tcp[[:space:]]+on[[:space:]]+$IFACE([[:space:]]|$)" || ufw show added 2>/dev/null | grep -q "in on $IFACE to any port $SSH_PORT proto tcp" || return 1
  fi
${policyCheckSnippet}`;

  const applyBody = `trap '' HUP PIPE
${APT_FUNCTIONS}
${SELF_MESH_CHECK_HELPER}
${headscaleAddonHelper}
umask 077
IFS= read -r AUTH_KEY || true
KEY_FILE=/run/opscrew-tailscale.key
POLICY_TMP=/run/opscrew-headscale-policy.hujson
cleanup_temp() { rm -f "$KEY_FILE" "$POLICY_TMP"; }
trap cleanup_temp EXIT INT TERM
${policyApplySnippet}
if ! command -v tailscale >/dev/null 2>&1; then
  . /etc/os-release
  distro="\${ID:-ubuntu}"
  codename="\${UBUNTU_CODENAME:-\${VERSION_CODENAME:-}}"
  [ -n "$codename" ] || fail 'OpsCrew could not read the release codename from /etc/os-release.'
  apt_get update || fail 'apt-get update failed before installing Tailscale.'
  apt_get install ca-certificates curl || fail 'Installing ca-certificates and curl failed.'
  install -m 0755 -d /usr/share/keyrings
  curl -fsSL "https://pkgs.tailscale.com/stable/$distro/$codename.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg ||
    fail 'OpsCrew could not download Tailscale signing key.'
  curl -fsSL "https://pkgs.tailscale.com/stable/$distro/$codename.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list ||
    fail 'OpsCrew could not download Tailscale apt source list.'
  apt_get update || fail 'apt-get update failed after adding Tailscale repository.'
  apt_get install tailscale || fail 'Installing tailscale package failed.'
fi
systemctl enable --now tailscaled || fail 'tailscaled service failed to start.'
live_st=$(tailscale status --json --peers=false 2>/dev/null || true)
live_prefs=$(tailscale debug prefs 2>/dev/null || true)
if [ -n "$live_st" ] && self_mesh_identity_matches "$live_st" "$HOSTNAME" "$TAGS_CSV" "$CONTROL_URL" "$live_prefs"; then
  unset AUTH_KEY
  tailscale set --netfilter-mode=off --accept-dns="$ACCEPT_DNS" ||
    fail 'tailscale set --netfilter-mode=off failed on the already-joined node.'
else
  [ -n "$AUTH_KEY" ] || fail 'Missing Tailscale/Headscale auth key on standard input.'
  printf '%s' "$AUTH_KEY" > "$KEY_FILE"
  chmod 0600 "$KEY_FILE"
  unset AUTH_KEY
  if [ -n "$CONTROL_URL" ]; then
    tailscale up --auth-key="file:$KEY_FILE" --login-server="$CONTROL_URL" --hostname="$HOSTNAME" --advertise-tags="$TAGS_CSV" --accept-dns="$ACCEPT_DNS" --netfilter-mode=off ||
      fail 'tailscale up failed against the Headscale control plane.'
  else
    tailscale up --auth-key="file:$KEY_FILE" --hostname="$HOSTNAME" --advertise-tags="$TAGS_CSV" --accept-dns="$ACCEPT_DNS" --netfilter-mode=off ||
      fail 'tailscale up failed against Tailscale.'
  fi
  rm -f "$KEY_FILE"
fi
install -d -m 0755 "$(dirname "$DOCKER_DROP_IN")"
printf '%s' "$DOCKER_DROP_IN_B64" | base64 -d > "$DOCKER_DROP_IN"
chmod 0644 "$DOCKER_DROP_IN"
systemctl daemon-reload >/dev/null 2>&1 || true
if command -v ufw >/dev/null 2>&1; then
  ufw allow in on "$IFACE" to any port "$SSH_PORT" proto tcp comment "$SSH_COMMENT" >/dev/null ||
    fail "Could not add ufw SSH rule on $IFACE."
  ufw allow in proto udp to any port 41641 comment "opscrew-tailscale-direct" >/dev/null 2>&1 || true
fi`;

  return {
    check: buildScript(
      "tailscale-mesh.check",
      scriptParams,
      `${APT_FUNCTIONS}
${SELF_MESH_CHECK_HELPER}
${headscaleAddonHelper}
verify_state() {
${verifyBody}
}
if command -v tailscale >/dev/null 2>&1; then echo prev.installed=true; else echo prev.installed=false; fi
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript("tailscale-mesh.apply", scriptParams, applyBody),
    verify: buildScript(
      "tailscale-mesh.verify",
      scriptParams,
      `${APT_FUNCTIONS}
${SELF_MESH_CHECK_HELPER}
${headscaleAddonHelper}
verify_state() {
${verifyBody}
}
verify_state || fail 'The server is not connected to the mesh network as planned.' 5`,
    ),
    secrets: { names: ["tailscaleAuthKey"], required: false },
    doing: `joining the ${p.provider === "headscale" ? "Headscale" : "Tailscale"} mesh network`,
    timeoutMs: 10 * MINUTE,
  };
}

/** Raw peer/self entry from `tailscale status --json`. */
const RawTailscaleNodeSchema = z.object({
  HostName: z.string().optional().default(""),
  DNSName: z.string().optional(),
  TailscaleIPs: z.array(z.string()).nullable().optional(),
  Online: z.boolean().optional().default(false),
  LastHandshake: z.string().optional(),
  Tags: z.array(z.string()).nullable().optional(),
});

const RawTailscaleStatusSchema = z.object({
  BackendState: z.string(),
  Self: RawTailscaleNodeSchema.nullable().optional(),
  Peer: z.record(z.string(), RawTailscaleNodeSchema).nullable().optional(),
});

/** Normalized node status returned by {@link readTailscaleStatus}. */
export interface TailscalePeerStatus {
  hostname: string;
  dnsName?: string;
  tailscaleIps: string[];
  online: boolean;
  /** Absent when the peer has never completed a handshake (Go zero time `0001-01-01T00:00:00Z`). */
  lastHandshake?: Date;
  tags: string[];
}

/** Normalized output of `tailscale status --json`. */
export interface TailscaleStatus {
  backendState: string;
  self?: TailscalePeerStatus;
  peers: TailscalePeerStatus[];
}

function parseHandshake(raw: string | undefined): Date | undefined {
  if (raw === undefined || raw === "" || raw.startsWith("0001-01-01")) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1 ? undefined : date;
}

function toPeerStatus(raw: z.infer<typeof RawTailscaleNodeSchema>): TailscalePeerStatus {
  const handshake = parseHandshake(raw.LastHandshake);
  const dnsName = raw.DNSName?.replace(/\.$/, "");
  return {
    hostname: raw.HostName,
    ...(dnsName !== undefined && dnsName !== "" ? { dnsName } : {}),
    tailscaleIps: raw.TailscaleIPs ?? [],
    online: raw.Online,
    ...(handshake !== undefined ? { lastHandshake: handshake } : {}),
    tags: raw.Tags ?? [],
  };
}

/** Parses raw JSON text from `tailscale status --json`. */
export function parseTailscaleStatus(jsonText: string): TailscaleStatus {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not parse the JSON output of `tailscale status --json`.",
      { hint: "Check `tailscale status` on the server.", cause: error },
    );
  }
  const parsed = RawTailscaleStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "The output of `tailscale status --json` did not match the expected structure.",
      { hint: "Check `tailscale status` on the server.", cause: parsed.error },
    );
  }
  const self =
    parsed.data.Self !== undefined && parsed.data.Self !== null
      ? toPeerStatus(parsed.data.Self)
      : undefined;
  const peers = Object.values(parsed.data.Peer ?? {}).map(toPeerStatus);
  return {
    backendState: parsed.data.BackendState,
    ...(self !== undefined ? { self } : {}),
    peers,
  };
}

/**
 * Reads the server's Tailscale/Headscale mesh status via `tailscale status --json` (read-only).
 * Never reads or returns any auth key or private key.
 */
export async function readTailscaleStatus(remote: RemoteExec): Promise<TailscaleStatus> {
  const result = await remote.run("tailscale status --json", { timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read Tailscale status on ${remote.host}.`,
      { hint: "Check that tailscaled is installed and running (`tailscale status`)." },
    );
  }
  return parseTailscaleStatus(result.stdout);
}

/**
 * How `headscale policy get` says that no policy is set, which it ends with an error too. From
 * Headscale's source at the version the add-on pins (v0.29.9):
 * - `policy.mode: database` with no row: `hscontrol/types/policy.go`,
 *   `ErrPolicyNotFound = errors.New("acl policy not found")`.
 * - `policy.mode: file` with no `policy.path`: `hscontrol/grpcv1.go` opens the empty path and returns
 *   `fmt.Errorf("reading policy from path %q: %w", absPath, err)`.
 *
 * v0.23.0, v0.25.0, v0.26.0 and v0.28.0 have the same lines. Any other error may hide a policy.
 */
const NO_HEADSCALE_POLICY = ["acl policy not found", 'reading policy from path "": '] as const;

/**
 * Reads the current Headscale policy on `remote` (read-only): Headscale's own answer
 * (`headscale policy get`) where its command is installed, else the policy file (`policyPath`, then
 * the add-on's). Returns `""` only when Headscale says that none is set
 * ({@link NO_HEADSCALE_POLICY}), or without its command and a file. With `access` it reads as root,
 * as the apply writes it: on a server the user owns the add-on's policy is in root's folder.
 * @throws OpsCrewError when the policy can't be read: it is never taken for an empty one, which
 * would replace the user's rules.
 */
export async function readHeadscalePolicy(
  remote: RemoteExec,
  policyPath: string = DEFAULT_HEADSCALE_POLICY_PATH,
  access?: { privilege: HostPrivilege; rootImage: string },
): Promise<string> {
  const parsed = HeadscalePolicyPathSchema.safeParse(policyPath);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Headscale policy path: ${policyPath}.`);
  }
  const [noRow, noPath] = NO_HEADSCALE_POLICY;
  const script = buildScript(
    "headscale-policy.read",
    { POLICY_PATH: parsed.data },
    `if command -v headscale >/dev/null 2>&1; then
  if out=$(headscale policy get 2>/dev/null); then
    [ -z "$out" ] || printf '%s\\n' "$out"
    exit 0
  fi
  # The command's own words, which name no policy text when it fails.
  if why=$(headscale policy get 2>&1); then why=''; fi
  case "$why" in
    *${shellQuote(noRow)}*) exit 0 ;;
    *${shellQuote(noPath)}*) ;;
    *)
      echo "opscrew: Headscale is installed on the server, but it didn't say which access policy it has (\`headscale policy get\` failed)." >&2
      exit 1
      ;;
  esac
fi
for _policy in "$POLICY_PATH" '${ADDONS_DIR}/headscale/config/policy.hujson' '${CLOUD_ADDONS_DIR}/headscale/config/policy.hujson'; do
  if [ -e "$_policy" ] || [ -L "$_policy" ]; then
    [ ! -L "$_policy" ] && cat "$_policy" && exit 0
    echo "opscrew: OpsCrew could not read Headscale's access policy in $_policy on the server." >&2
    exit 1
  fi
done`,
    { tolerant: true },
  );
  const read =
    access === undefined
      ? await remote.run(script, { timeoutMs: 30_000 })
      : await readAsRoot(
          remote,
          access.privilege,
          access.rootImage,
          script,
          "OpsCrew lost the connection while reading Headscale's policy.",
        );
  if (read.exitCode === 0) return read.stdout;
  throw readFailure(
    read,
    "OpsCrew could not read Headscale's policy on the server.",
    "Check on the server that `headscale policy get` answers and that Docker runs, then run the command again.",
  );
}

/**
 * Read-only inspection snippet for `INSPECT_SECTIONS` ("tailscale"): reports whether `tailscale`
 * and `headscale` are installed, whether `tailscaled` is active, whether the Docker `tailscaled`
 * ordering drop-in is present, documented `tailscale status --json --peers=false` (single line)
 * for state/hostname/IPs/tags, and `tailscale debug prefs` strictly for `ControlURL` and
 * `NetfilterMode` (the two fields absent from `tailscale status --json`). Never reads any auth
 * key or private key.
 */
export const TAILSCALE_INSPECT_SNIPPET = `if command -v tailscale >/dev/null 2>&1; then echo installed=yes; else echo installed=no; fi
if command -v headscale >/dev/null 2>&1 || (docker_up && docker compose -p ${HEADSCALE_HOST_PROJECT} ps --status running --services 2>/dev/null | grep -Fxq headscale); then echo headscale=yes; else echo headscale=no; fi
if systemctl is-active --quiet tailscaled 2>/dev/null; then echo running=yes; else echo running=no; fi
if [ -f ${TAILSCALE_DOCKER_DROP_IN} ]; then echo dropin=yes; else echo dropin=no; fi
if command -v tailscale >/dev/null 2>&1; then
  st=$(tailscale status --json --peers=false 2>/dev/null | tr '\\r\\n' '  ') || st=''
  if [ -n "$st" ]; then printf 'status=%s\\n' "$st"; fi
  prefs=$(tailscale debug prefs 2>/dev/null) || prefs=''
  if [ -n "$prefs" ]; then
    ctrl=$(printf '%s' "$prefs" | sed -n 's/.*"ControlURL"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1) || ctrl=''
    if [ -n "$ctrl" ]; then printf 'controlUrl=%s\\n' "$ctrl"; fi
    nf=$(printf '%s' "$prefs" | sed -n 's/.*"NetfilterMode"[[:space:]]*:[[:space:]]*"\\?\\([a-zA-Z0-9_-]*\\)"\\?.*/\\1/p' | head -n 1) || nf=''
    if [ -n "$nf" ]; then printf 'netfilterMode=%s\\n' "$nf"; fi
  fi
fi`;

/** Normalizes Tailscale's `NetfilterMode` enum (`0`/`"off"`, `1`/`"nodivert"`, `2`/`"on"`). */
export function normalizeNetfilterMode(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "") return null;
  if (v === "0" || v === "off") return "off";
  if (v === "1" || v === "nodivert") return "nodivert";
  if (v === "2" || v === "on") return "on";
  return v;
}

/** Read-only mesh state parsed from {@link TAILSCALE_INSPECT_SNIPPET}. */
export interface TailscaleFacts {
  installed: boolean;
  running: boolean;
  backendState: string | null;
  hostname: string | null;
  ips: string[];
  dnsName: string | null;
  tags: string[];
  headscaleInstalled: boolean;
  controlUrl?: string | null;
  netfilterMode?: string | null;
  dockerDropInPresent?: boolean;
}

/** Parses the output of {@link TAILSCALE_INSPECT_SNIPPET}; undefined when the section was absent. */
export function parseTailscaleInspect(text: string): TailscaleFacts | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  let installed = false;
  let running = false;
  let headscaleInstalled = false;
  let dockerDropInPresent: boolean | undefined;
  let statusJson: string | undefined;
  let controlUrl: string | null = null;
  let netfilterMode: string | null | undefined;
  for (const line of lines) {
    if (line === "installed=yes") installed = true;
    else if (line === "running=yes") running = true;
    else if (line === "headscale=yes") headscaleInstalled = true;
    else if (line === "dropin=yes") dockerDropInPresent = true;
    else if (line === "dropin=no") dockerDropInPresent = false;
    else if (line.startsWith("status=")) statusJson = line.slice("status=".length);
    else if (line.startsWith("controlUrl=")) controlUrl = line.slice("controlUrl=".length) || null;
    else if (line.startsWith("netfilterMode=")) {
      netfilterMode = normalizeNetfilterMode(line.slice("netfilterMode=".length));
    }
  }
  let backendState: string | null = null;
  let hostname: string | null = null;
  let ips: string[] = [];
  let dnsName: string | null = null;
  let tags: string[] = [];
  if (statusJson !== undefined && statusJson !== "") {
    try {
      const parsed = parseTailscaleStatus(statusJson);
      backendState = parsed.backendState;
      hostname = parsed.self?.hostname || null;
      ips = parsed.self?.tailscaleIps ?? [];
      dnsName = parsed.self?.dnsName ?? null;
      tags = parsed.self?.tags ?? [];
    } catch {
      // Malformed or partial output leaves fields null; drift treats it as not connected.
    }
  }
  return {
    installed,
    running,
    backendState,
    hostname,
    ips,
    dnsName,
    tags,
    headscaleInstalled,
    controlUrl,
    ...(netfilterMode !== undefined ? { netfilterMode } : {}),
    ...(dockerDropInPresent !== undefined ? { dockerDropInPresent } : {}),
  };
}
