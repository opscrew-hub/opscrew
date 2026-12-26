// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fixed remote shell snippets
/**
 * Public-IP helper for bare-metal LinuxGSM Minecraft Bedrock (`mcbserver`) servers behind NAT
 * (issue #651, ADR 0043).
 *
 * Since Bedrock 1.26.50, NetherNet signalling advertises only the host's own interface address
 * unless `server-public-ip` is set in `serverfiles/server.properties`. LinuxGSM writes the
 * server's public address to `lgsm/tmp/publicip.json` during `command_start.sh` (`info_game.sh`),
 * right before launching the game with `"${preexecutable} ${executable} ${startparameters}"`.
 *
 * For `mcbserver` only (no other game's unit, plan or hash changes):
 * - `ExecStartPre=-<helper> --clear-cache` clears any stale non-symlink `lgsm/tmp/publicip.json`
 *   so LinuxGSM refreshes it on every service start (still zero network access in this helper).
 * - `ExecStart=` passes `preexecutable=<helper>` to `mcbserver start`, so LinuxGSM runs this
 *   root-owned helper as the game user right after `info_game.sh` writes `publicip.json` and right
 *   before `bedrock_server` starts.
 * - The helper validates a single globally routable public IPv4 or IPv6 address, leaves
 *   `server.properties` alone when the server owns that address on an interface (removing only a
 *   value OpsCrew previously wrote), preserves any owner-set value, keeps the last OpsCrew value
 *   if lookup fails, preserves other lines/CRLF/owner/mode, refuses symlinks and read-only files,
 *   and always ends in `exec "$@"` so a failure never prevents the game from starting.
 */
import { sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { AppNameSchema, Sha256Schema } from "./types";

/** The LinuxGSM server script this helper applies to. */
export const BEDROCK_SERVER_SCRIPT = "mcbserver";

/** State file in the game's home recording the last value OpsCrew wrote to `server.properties`. */
export const BEDROCK_PUBLIC_IP_STATE_FILE = ".opscrew-public-ip";

const HEADER = "# Managed by OpsCrew (issue #651, ADR 0043). Do not edit by hand.";
export const BEDROCK_PUBLIC_IP_HELPER_STAT = "0:0:755";

const PreexecutableFileSchema = z.enum([
  "common.cfg",
  "secrets-common.cfg",
  "mcbserver.cfg",
  "secrets-mcbserver.cfg",
]);
export type BedrockPreexecutableFile = z.infer<typeof PreexecutableFileSchema>;

/** Root-owned helper installed for `mcbserver`: `/usr/local/libexec/opscrew-linuxgsm-public-ip-<app>`. */
export function bedrockPublicIpHelperPath(app: string): string {
  return `/usr/local/libexec/opscrew-linuxgsm-public-ip-${AppNameSchema.parse(app)}`;
}

/** Unit additions for `mcbserver` only; empty for every other game. */
export function bedrockPublicIpUnitLines(
  app: string,
  serverScript: string,
): { before: string[]; execStartPrefix: string } {
  if (serverScript !== BEDROCK_SERVER_SCRIPT) {
    return { before: [], execStartPrefix: "" };
  }
  const helper = bedrockPublicIpHelperPath(app);
  return {
    before: [`ExecStartPre=-${helper} --clear-cache`],
    execStartPrefix: `preexecutable=${helper} `,
  };
}

/** Host-step parameter bound into `hostPlanHash` for `mcbserver` only. */
export const BEDROCK_PUBLIC_IP_PARAMS = {
  bedrockPublicIpHelperSha256: Sha256Schema.optional(),
};
export interface BedrockPublicIpParams {
  bedrockPublicIpHelperSha256?: string | undefined;
}

/** Host-inspection facts for the Bedrock public-IP helper and owner `preexecutable` override. */
export const BEDROCK_PUBLIC_IP_FACTS = {
  bedrockPublicIpHelperSha256: Sha256Schema.optional(),
  bedrockPublicIpHelperStat: z.string().optional(),
  bedrockPreexecutable: PreexecutableFileSchema.optional(),
};
export interface BedrockPublicIpFacts {
  bedrockPublicIpHelperSha256?: string | undefined;
  bedrockPublicIpHelperStat?: string | undefined;
  bedrockPreexecutable?: BedrockPreexecutableFile | undefined;
}

/** Renders the root-owned (`0755`, `root:root`) Bedrock public-IP helper script. */
export function renderBedrockPublicIpHelper(input: { app: string; home: string }): string {
  AppNameSchema.parse(input.app);
  const { home } = input;
  return `#!/bin/sh
${HEADER}
# Clears LinuxGSM's cached public IP (--clear-cache) or updates server-public-ip in
# serverfiles/server.properties right before bedrock_server starts (via preexecutable).
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
home='${home}'
lookup="$home/lgsm/tmp/publicip.json"
props_dir="$home/serverfiles"
props="$props_dir/server.properties"
state="$home/${BEDROCK_PUBLIC_IP_STATE_FILE}"

log() {
  printf 'opscrew: %s\\n' "$1" >&2
  if [ -n "\${INVOCATION_ID:-}" ] && command -v systemd-cat >/dev/null 2>&1; then
    printf 'opscrew: %s\\n' "$1" | systemd-cat -t opscrew-bedrock-public-ip 2>/dev/null || :
  fi
}

if [ "\${1:-}" = --clear-cache ]; then
  if [ ! -L "$home" ] && [ ! -L "$home/lgsm" ] && [ ! -L "$home/lgsm/tmp" ] &&
     [ -f "$lookup" ] && [ ! -L "$lookup" ]; then
    rm -f -- "$lookup" 2>/dev/null || :
  fi
  exit 0
fi

# Prints canonical IPv4 (a.b.c.d) or IPv6 (8x4 lowercase hex) if valid, else empty.
# When need_public=1, rejects private, loopback, link-local, CGNAT, ULA, multicast,
# reserved, unspecified, and documentation ranges (RFC 5737, RFC 3849, RFC 9637).
canon_ip() {
  awk -v ip="$1" -v need_public="$2" '
    function hexval(s,    i, c, v, n) {
      v = 0
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        n = index("0123456789abcdef", c) - 1
        if (n < 0) return -1
        v = v * 16 + n
      }
      return v
    }
    function canon_v4(s,    o, i, a, b, c, d) {
      if (s !~ /^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$/) return ""
      if (split(s, o, ".") != 4) return ""
      for (i = 1; i <= 4; i++) {
        if (length(o[i]) < 1 || length(o[i]) > 3) return ""
        if (length(o[i]) > 1 && substr(o[i], 1, 1) == "0") return ""
        if (o[i] + 0 > 255) return ""
      }
      a = o[1] + 0; b = o[2] + 0; c = o[3] + 0; d = o[4] + 0
      if (need_public) {
        if (a == 0 || a == 10 || a == 127 || a >= 224) return ""
        if (a == 100 && b >= 64 && b <= 127) return ""
        if (a == 169 && b == 254) return ""
        if (a == 172 && b >= 16 && b <= 31) return ""
        if (a == 192 && b == 168) return ""
        if (a == 192 && b == 0 && (c == 0 || c == 2)) return ""
        if (a == 198 && (b == 18 || b == 19)) return ""
        if (a == 198 && b == 51 && c == 100) return ""
        if (a == 203 && b == 0 && c == 113) return ""
      }
      return a "." b "." c "." d
    }
    function canon_v6(s,    p, left, right, nl, nr, nz, L, R, G, i, k, g1, g2, v, out) {
      if (s !~ /^[0-9A-Fa-f:]+$/ || index(s, ":") == 0) return ""
      s = tolower(s)
      if (index(s, ":::") > 0) return ""
      if (substr(s, 1, 1) == ":" && substr(s, 1, 2) != "::") return ""
      if (substr(s, length(s), 1) == ":" && substr(s, length(s) - 1, 2) != "::") return ""
      p = index(s, "::")
      if (p > 0) {
        left = substr(s, 1, p - 1)
        right = substr(s, p + 2)
        if (index(right, "::") > 0) return ""
        nl = (left == "" ? 0 : split(left, L, ":"))
        nr = (right == "" ? 0 : split(right, R, ":"))
        nz = 8 - nl - nr
        if (nz < 1) return ""
        k = 0
        for (i = 1; i <= nl; i++) G[++k] = L[i]
        for (i = 1; i <= nz; i++) G[++k] = "0"
        for (i = 1; i <= nr; i++) G[++k] = R[i]
      } else {
        if (split(s, G, ":") != 8) return ""
      }
      out = ""
      for (i = 1; i <= 8; i++) {
        if (length(G[i]) < 1 || length(G[i]) > 4) return ""
        v = hexval(G[i])
        if (v < 0) return ""
        if (i == 1) g1 = v
        if (i == 2) g2 = v
        out = out (i > 1 ? ":" : "") sprintf("%04x", v)
      }
      if (need_public) {
        # Global unicast 2000::/3 only; reject RFC 3849 (2001:db8::/32) and RFC 9637 (3fff::/20).
        if (g1 < 8192 || g1 > 16383) return ""
        if (g1 == 8193 && g2 == 3512) return ""
        if (g1 == 16383 && g2 <= 4095) return ""
      }
      return out
    }
    BEGIN {
      res = canon_v4(ip)
      if (res == "") res = canon_v6(ip)
      if (res != "") print res
    }
  '
}

read_lookup_ip() {
  [ ! -L "$home" ] && [ ! -L "$home/lgsm" ] && [ ! -L "$home/lgsm/tmp" ] || return 0
  [ -f "$lookup" ] && [ ! -L "$lookup" ] || return 0
  if command -v jq >/dev/null 2>&1; then
    head -c 4096 "$lookup" 2>/dev/null |
      jq -r 'if type == "object" and (.ip | type) == "string" then .ip else "" end' 2>/dev/null
  else
    head -c 4096 "$lookup" 2>/dev/null |
      sed -n 's/.*"ip"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1
  fi
}

has_own_interface() {
  target=$1
  if command -v ip >/dev/null 2>&1; then
    addrs=$(ip -o addr show 2>/dev/null | awk '{ sub(/\\/.*/, "", $4); print $4 }')
  elif command -v hostname >/dev/null 2>&1; then
    addrs=$(hostname -I 2>/dev/null | tr ' ' '\\n')
  else
    addrs=""
  fi
  for candidate in $addrs; do
    c=$(canon_ip "$candidate" 0)
    [ -n "$c" ] && [ "$c" = "$target" ] && return 0
  done
  return 1
}

rewrite_props() {
  op=$1
  val=$2
  if [ ! -w "$props" ]; then
    log "cannot update $props because it is not writable; starting anyway. Set server-public-ip=\${val:-<public-ip>} in $props if players cannot join from outside."
    return 1
  fi
  mode=$(stat -c '%a' "$props" 2>/dev/null || echo 644)
  tmp=$(mktemp "$props_dir/.server.properties.opscrew.XXXXXX" 2>/dev/null) || return 1
  if awk -v mode="$op" -v val="$val" '
    {
      lines[NR] = $0
      if ($0 ~ /\\r$/) crlf = 1
    }
    END {
      eol = crlf ? "\\r" : ""
      done = 0
      for (i = 1; i <= NR; i++) {
        if (lines[i] ~ /^server-public-ip=/) {
          if (mode == "set" && !done) {
            printf "server-public-ip=%s%s\\n", val, eol
            done = 1
          }
        } else {
          print lines[i]
        }
      }
      if (mode == "set" && !done) {
        printf "server-public-ip=%s%s\\n", val, eol
      }
    }
  ' "$props" > "$tmp" 2>/dev/null && chmod "$mode" "$tmp" 2>/dev/null && mv -f -- "$tmp" "$props" 2>/dev/null; then
    return 0
  fi
  rm -f -- "$tmp" 2>/dev/null || :
  log "could not update $props; starting anyway."
  return 1
}

is_noted() {
  [ -n "$1" ] && [ -f "$state" ] && [ ! -L "$state" ] || return 1
  awk -v want="$1" '
    { sub(/\\r$/, "", $0); if ($0 == want) { found = 1; exit 0 } }
    END { exit(found ? 0 : 1) }
  ' "$state" 2>/dev/null
}

write_state_lines() {
  [ ! -L "$state" ] || return 1
  stmp=$(mktemp "$home/.opscrew-public-ip.XXXXXX" 2>/dev/null) || return 1
  if {
    for val in "$@"; do
      [ -n "$val" ] && printf '%s\\n' "$val"
    done | awk '!seen[$0]++'
  } > "$stmp" 2>/dev/null && chmod 0644 "$stmp" 2>/dev/null && mv -f -- "$stmp" "$state" 2>/dev/null; then
    return 0
  fi
  rm -f -- "$stmp" 2>/dev/null || :
  return 1
}

sync_public_ip() {
  if [ -L "$home" ] || [ -L "$props_dir" ]; then
    log "refusing to modify $props: its directory is a symbolic link."
    return 0
  fi
  if [ -L "$props" ]; then
    log "refusing to modify $props: it is a symbolic link."
    return 0
  fi
  [ -f "$props" ] || return 0

  # Any server-public-ip line with leading spaces or spaces before '=' belongs to the owner.
  if awk '/^[[:space:]]*server-public-ip[[:space:]]*=/ && $0 !~ /^server-public-ip=/ { found = 1; exit 0 } END { exit(found ? 0 : 1) }' "$props" 2>/dev/null; then
    return 0
  fi

  current=$(awk '/^server-public-ip=/{ v = substr($0, 18); sub(/\\r$/, "", v) } END { print v }' "$props" 2>/dev/null)
  owned_by_opscrew=0
  if [ -n "$current" ] && is_noted "$current"; then
    owned_by_opscrew=1
  fi

  raw_ip=$(read_lookup_ip | tr -d '\\r\\n')
  canon_pub=""
  if [ -n "$raw_ip" ]; then
    canon_pub=$(canon_ip "$raw_ip" 1)
  fi

  if [ -z "$canon_pub" ]; then
    if [ -n "$current" ] && [ "$owned_by_opscrew" -eq 0 ]; then
      return 0
    fi
    if [ -n "$current" ]; then
      log "no valid public IP address in $lookup; keeping the last server-public-ip ($current) in $props. If your public IP changed, set server-public-ip=<public-ip> in $props and restart the server."
    else
      log "no valid public IP address in $lookup; starting anyway. If players cannot join from outside, set server-public-ip=<public-ip> in $props and restart the server."
    fi
    return 0
  fi

  if has_own_interface "$canon_pub"; then
    if [ -n "$current" ] && [ "$owned_by_opscrew" -eq 1 ]; then
      if rewrite_props remove ""; then
        [ -L "$state" ] || rm -f -- "$state" 2>/dev/null || :
        log "removed OpsCrew's server-public-ip from $props (the server has that public address on its own interface)."
      fi
    elif [ -z "$current" ] && [ -f "$state" ] && [ ! -L "$state" ]; then
      rm -f -- "$state" 2>/dev/null || :
    fi
    return 0
  fi

  if [ -n "$current" ] && [ "$owned_by_opscrew" -eq 0 ]; then
    return 0
  fi
  if [ "$current" = "$raw_ip" ]; then
    return 0
  fi
  # Note the new value beside the old one before changing server.properties, so a crash or
  # failed second write never leaves OpsCrew's own address mistaken for the owner's.
  write_state_lines "$raw_ip" "$current" || :
  if rewrite_props set "$raw_ip"; then
    write_state_lines "$raw_ip" || :
    log "set server-public-ip=$raw_ip in $props."
  fi
}

sync_public_ip || :

if [ "$#" -gt 0 ]; then
  while [ "$#" -gt 0 ]; do
    case "$1" in
      [A-Za-z_]*=*)
        var=\${1%%=*}
        case "$var" in
          *[!A-Za-z0-9_]*) break ;;
        esac
        export "$1"
        shift
        ;;
      *) break ;;
    esac
  done
  [ "$#" -gt 0 ] || exit 0
  exec "$@"
fi
exit 0
`;
}

/** Step parameters for `mcbserver` only; empty for every other game. */
export function bedrockPublicIpParams(
  app: string,
  home: string,
  serverScript: string,
): BedrockPublicIpParams {
  if (serverScript !== BEDROCK_SERVER_SCRIPT) return {};
  return {
    bedrockPublicIpHelperSha256: sha256Hex(renderBedrockPublicIpHelper({ app, home })),
  };
}

/** Validates `bedrockPublicIpHelperSha256` against `serverScript` and the rendered helper. */
export function bedrockPublicIpParamsIssue(
  input: { app: string; home: string; serverScript: string },
  params: BedrockPublicIpParams,
): string | undefined {
  if (input.serverScript !== BEDROCK_SERVER_SCRIPT) {
    return params.bedrockPublicIpHelperSha256 === undefined
      ? undefined
      : "bedrockPublicIpHelperSha256 is only allowed for mcbserver";
  }
  const expected = sha256Hex(renderBedrockPublicIpHelper(input));
  return params.bedrockPublicIpHelperSha256 === expected
    ? undefined
    : "bedrockPublicIpHelperSha256 does not match the rendered Bedrock public-IP helper";
}

/** True when the server matches the step's Bedrock public-IP helper expectation. */
export function bedrockPublicIpInPlace(
  params: BedrockPublicIpParams,
  current: BedrockPublicIpFacts | undefined,
): boolean {
  if (params.bedrockPublicIpHelperSha256 === undefined) return true;
  return (
    current?.bedrockPublicIpHelperSha256 === params.bedrockPublicIpHelperSha256 &&
    current?.bedrockPublicIpHelperStat === BEDROCK_PUBLIC_IP_HELPER_STAT
  );
}

/** Approval-title addition for `mcbserver` only; empty for every other game. */
export function bedrockPublicIpTitle(params: BedrockPublicIpParams): string {
  if (params.bedrockPublicIpHelperSha256 === undefined) return "";
  return ", install a root-owned helper that updates server-public-ip in serverfiles/server.properties from LinuxGSM's public address before each start when behind NAT (leaving any value you set alone)";
}

/** Shell path variable for inspection and removal. */
export function bedrockPublicIpPaths(app: string): Record<string, string> {
  return {
    BEDROCK_IP_HELPER: bedrockPublicIpHelperPath(app),
  };
}

/** Install-step variables for `mcbserver` only; empty for every other game. */
export function bedrockPublicIpVariables(
  app: string,
  home: string,
  params: BedrockPublicIpParams,
): Record<string, string> {
  if (params.bedrockPublicIpHelperSha256 === undefined) return {};
  const helper = renderBedrockPublicIpHelper({ app, home });
  return {
    ...bedrockPublicIpPaths(app),
    BEDROCK_IP_HELPER_SHA: params.bedrockPublicIpHelperSha256,
    BEDROCK_IP_HELPER_B64: Buffer.from(helper, "utf8").toString("base64"),
  };
}

/** Install-step check/apply/verify snippets; all empty for non-`mcbserver` games. */
export function bedrockPublicIpLines(params: BedrockPublicIpParams): {
  check: string;
  apply: string;
  verify: string;
} {
  if (params.bedrockPublicIpHelperSha256 === undefined) {
    return { check: "", apply: "", verify: "" };
  }
  return {
    check: `if [ -f "$BEDROCK_IP_HELPER" ] && [ ! -L "$BEDROCK_IP_HELPER" ]; then
  bip_perm=$(stat -c '%u:%g:%a' "$BEDROCK_IP_HELPER" 2>/dev/null || echo '')
  bip_sha=$(sha256sum "$BEDROCK_IP_HELPER" | awk '{print $1}')
  [ "$bip_perm" = "${BEDROCK_PUBLIC_IP_HELPER_STAT}" ] && [ "$bip_sha" = "$BEDROCK_IP_HELPER_SHA" ] || ok=0
else
  ok=0
fi
`,
    apply: `install -d -m 0755 -o root -g root "$LIBEXEC_DIR"
tmp_bip="$BEDROCK_IP_HELPER.tmp.$$"
rm -f "$tmp_bip"
printf '%s' "$BEDROCK_IP_HELPER_B64" | base64 -d > "$tmp_bip"
chown root:root "$tmp_bip"
chmod 0755 "$tmp_bip"
mv -f "$tmp_bip" "$BEDROCK_IP_HELPER"
`,
    verify: `
[ -f "$BEDROCK_IP_HELPER" ] && [ ! -L "$BEDROCK_IP_HELPER" ] || fail "Bedrock public-IP helper $BEDROCK_IP_HELPER is missing." 5
[ "$(stat -c '%u:%g:%a' "$BEDROCK_IP_HELPER" 2>/dev/null || echo '')" = "${BEDROCK_PUBLIC_IP_HELPER_STAT}" ] || fail "Bedrock public-IP helper $BEDROCK_IP_HELPER permissions drifted." 5
actual_bip=$(sha256sum "$BEDROCK_IP_HELPER" | awk '{print $1}')
[ "$actual_bip" = "$BEDROCK_IP_HELPER_SHA" ] || fail "Bedrock public-IP helper SHA-256 mismatch ($actual_bip != $BEDROCK_IP_HELPER_SHA)." 5`,
  };
}

/** Read-only inspection snippet for `linuxgsm.inspect`. */
export const INSPECT_BEDROCK_PUBLIC_IP = `if [ -f "$BEDROCK_IP_HELPER" ] && [ ! -L "$BEDROCK_IP_HELPER" ]; then
  printf 'bedrock_ip_helper_sha256=%s\\n' "$(sha256sum "$BEDROCK_IP_HELPER" | awk '{print $1}')"
  printf 'bedrock_ip_helper_stat=%s\\n' "$(stat -c '%u:%g:%a' "$BEDROCK_IP_HELPER")"
fi
if [ "$SCRIPT_PATH" = "$HOME_DIR/mcbserver" ] && id -u "$GAME_USER" >/dev/null 2>&1; then
  bedrock_preexec=$(runuser -u "$GAME_USER" -- timeout -k 2s 15s /bin/sh -c '
    for f in common.cfg secrets-common.cfg mcbserver.cfg secrets-mcbserver.cfg; do
      p="$1/$f"
      [ -f "$p" ] && [ ! -L "$p" ] || continue
      if grep -Eq "^[[:space:]]*(export[[:space:]]+)?preexecutable[[:space:]]*=" "$p" 2>/dev/null; then
        printf "%s\\n" "$f"
        exit 0
      fi
    done' opscrew "$HOME_DIR/lgsm/config-lgsm/mcbserver" </dev/null 2>/dev/null) || bedrock_preexec=""
  [ -z "$bedrock_preexec" ] || printf 'bedrock_preexecutable=%s\\n' "$bedrock_preexec"
fi`;

/** Parses {@link INSPECT_BEDROCK_PUBLIC_IP} output lines. */
export function parseBedrockPublicIpFacts(map: ReadonlyMap<string, string>): BedrockPublicIpFacts {
  const sha = map.get("bedrock_ip_helper_sha256") ?? "";
  const stat = map.get("bedrock_ip_helper_stat") ?? "";
  const preexec = PreexecutableFileSchema.safeParse(map.get("bedrock_preexecutable"));
  return {
    ...(/^[0-9a-f]{64}$/.test(sha) ? { bedrockPublicIpHelperSha256: sha } : {}),
    ...(/^\d+:\d+:[0-7]{3,4}$/.test(stat) ? { bedrockPublicIpHelperStat: stat } : {}),
    ...(preexec.success ? { bedrockPreexecutable: preexec.data } : {}),
  };
}
