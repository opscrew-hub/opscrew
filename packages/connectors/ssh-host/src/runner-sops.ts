// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * The runner's pinned `sops` binary and local age key (`runner-sops` step, feature 116, FR-11608,
 * D5, D7):
 * - Installed under `/srv/runners/<app>/.sops/` owned by `deploy` (`0700` dir, `0600` `age.key`,
 *   `0644` `age.pub`, `0755` `sops`).
 * - The age key is generated ON the runner itself (never on the user's computer) using OpenSSL
 *   X25519 + portable POSIX awk Bech32 encoding; the private half never appears on stdout, stderr,
 *   or any command line, and a second run keeps an existing key unchanged.
 * - `sops` is downloaded from the pinned GitHub release URL and verified against its SHA-256
 *   before installation.
 * - Removal deletes `/srv/runners/<app>/.sops` and prints only the removed public recipient so
 *   OpsCrew can remind the user to remove it from `.sops.yaml` and rotate the values.
 */
import { isAgeRecipient, listText, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { RUNNERS_DIR, runnerDir } from "./constants";
import type { HostFacts, RunnerFact, RunnerSopsFact } from "./facts";
import {
  blockedRunnerKeyStep,
  RUNNER_KEYS_REMOVED,
  RUNNER_SOPS_DIR_NAME,
  runnerKeyNames,
  runnerKeyParams,
  runnerKeyScripts,
  runnerKeyStep,
  runnerSopsDir,
} from "./runner-keys";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  type DesiredRunnerKey,
  DesiredRunnerSopsSchema,
  type HostPlan,
  type HostStep,
} from "./types";

/** Exact paths on the runner for `app`'s age key, public recipient and pinned `sops` binary. */
export function runnerSopsPaths(app: string): {
  dir: string;
  keyFile: string;
  pubFile: string;
  bin: string;
} {
  const dir = runnerSopsDir(app);
  return {
    dir,
    keyFile: `${dir}/age.key`,
    pubFile: `${dir}/age.pub`,
    bin: `${dir}/sops`,
  };
}

/** Valid legacy X25519 age recipient (`age1` + 58 Bech32 chars). */
const AGE_RECIPIENT_RE = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

/** Valid lower-case 64-hex SHA-256 digest. */
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Read-only inspection snippet for `runner-sops` (included in both `inspectHost` and
 * `inspectRunners`). Never reads `age.key`'s contents: checks only non-empty regular file
 * existence and octal mode, reads the public recipient from `age.pub`, and hashes `sops`.
 */
export const RUNNER_SOPS_SNIPPET = `if [ -d "${RUNNERS_DIR}" ] && [ ! -L "${RUNNERS_DIR}" ]; then
  for d in "${RUNNERS_DIR}"/*; do
    app_name "\${d##*/}" || continue
    if [ -L "$d" ] || [ ! -d "$d" ]; then continue; fi
    sd="$d/${RUNNER_SOPS_DIR_NAME}"
    if [ -L "$sd" ] || [ ! -d "$sd" ]; then continue; fi
    kp=no
    km=-
    if [ ! -L "$sd/age.key" ] && [ -f "$sd/age.key" ] && [ -s "$sd/age.key" ]; then
      kp=yes
      km=$(stat -c %a "$sd/age.key" 2>/dev/null) || km=-
    fi
    pub=-
    if [ ! -L "$sd/age.pub" ] && [ -f "$sd/age.pub" ]; then
      cand=$(head -n 1 "$sd/age.pub" 2>/dev/null | tr -d '\\r\\n') || cand=''
      case "$cand" in age1*) pub="$cand" ;; esac
    fi
    sh=-
    if [ ! -L "$sd/sops" ] && [ -f "$sd/sops" ] && [ -x "$sd/sops" ]; then
      sh=$(sha256sum "$sd/sops" 2>/dev/null | cut -d ' ' -f 1) || sh=-
    fi
    echo "\${d##*/} $kp \${km:--} \${pub:--} \${sh:--}"
  done
fi`;

/** Parses the `runner-sops` inspection section into a map of app name -> `RunnerSopsFact`. */
export function parseRunnerSops(text: string): Map<string, RunnerSopsFact> {
  const out = new Map<string, RunnerSopsFact>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const [app, kp, km, pub, sh] = line.split(/\s+/);
    if (!app || !AppNameSchema.safeParse(app).success || (kp !== "yes" && kp !== "no")) continue;
    out.set(app, {
      keyPresent: kp === "yes",
      keyMode: km && /^[0-7]{3,4}$/.test(km) ? km : null,
      recipient: pub && AGE_RECIPIENT_RE.test(pub) && isAgeRecipient(pub) ? pub : null,
      sopsSha256: sh && SHA256_RE.test(sh) ? sh : null,
    });
  }
  return out;
}

/** True when inspection found any `runner-sops` state on disk for an app. */
export function hasRunnerSops(sops: RunnerSopsFact | undefined): boolean {
  return (
    sops !== undefined &&
    (sops.keyPresent ||
      sops.recipient !== null ||
      sops.sopsSha256 !== null ||
      runnerKeyNames(sops).length > 0)
  );
}

/**
 * Pure POSIX `awk` Bech32 encoder (compatible with mawk, gawk and BusyBox awk — no bitwise
 * built-ins). Reads hex bytes on stdin (`od -An -tx1 -v`) and prints one Bech32 string using
 * `-v hrp=<hrp> -v upper=<0|1>`.
 */
export const AGE_KEYGEN_AWK = `BEGIN {
  cs = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
  hex = "0123456789abcdef"
  ascii = " !\\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\\\]^_\`abcdefghijklmnopqrstuvwxyz{|}~"
  for (i = 1; i <= length(ascii); i++) ord[substr(ascii, i, 1)] = i + 31
  g[0] = 996825010; g[1] = 642813549; g[2] = 513874426; g[3] = 1027748829; g[4] = 705979059
  p2[0] = 1
  for (i = 1; i <= 30; i++) p2[i] = p2[i - 1] * 2
  nb = 0
}
function bxor(a, b,   r, p, da, db) {
  r = 0; p = 1
  while (a > 0 || b > 0) {
    da = a % 2; db = b % 2
    if (da != db) r += p
    a = int(a / 2); b = int(b / 2); p *= 2
  }
  return r
}
function poly_step(chk, v,   top, i) {
  top = int(chk / 33554432)
  chk = bxor((chk % 33554432) * 32, v)
  for (i = 0; i < 5; i++) {
    if (int(top / p2[i]) % 2 == 1) chk = bxor(chk, g[i])
  }
  return chk
}
{
  line = tolower($0)
  n = split(line, toks, /[ \\t]+/)
  for (i = 1; i <= n; i++) {
    if (length(toks[i]) == 2) {
      hi = index(hex, substr(toks[i], 1, 1)) - 1
      lo = index(hex, substr(toks[i], 2, 1)) - 1
      if (hi >= 0 && lo >= 0) bytes[++nb] = hi * 16 + lo
    }
  }
}
END {
  if (nb != 32) exit 2
  acc = 0; bits = 0; nd = 0
  for (i = 1; i <= nb; i++) {
    acc = acc * 256 + bytes[i]
    bits += 8
    while (bits >= 5) {
      bits -= 5
      d = p2[bits]
      data[++nd] = int(acc / d) % 32
      acc = acc % d
    }
  }
  if (bits > 0) data[++nd] = (acc * p2[5 - bits]) % 32
  chk = 1
  hl = length(hrp)
  for (i = 1; i <= hl; i++) chk = poly_step(chk, int(ord[substr(hrp, i, 1)] / 32))
  chk = poly_step(chk, 0)
  for (i = 1; i <= hl; i++) chk = poly_step(chk, ord[substr(hrp, i, 1)] % 32)
  for (i = 1; i <= nd; i++) chk = poly_step(chk, data[i])
  for (i = 0; i < 6; i++) chk = poly_step(chk, 0)
  mod = bxor(chk, 1)
  out = hrp "1"
  for (i = 1; i <= nd; i++) out = out substr(cs, data[i] + 1, 1)
  for (i = 0; i < 6; i++) out = out substr(cs, (int(mod / p2[5 * (5 - i)]) % 32) + 1, 1)
  if (upper == 1) print toupper(out)
  else print out
}`;

/** Parses `runner.ageRecipient=<age1…>` emitted by `runner-sops.apply`, validating Bech32. */
export function parseRunnerAgeRecipient(stdout: string): string | undefined {
  const match = /^runner\.ageRecipient=(age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58})$/m.exec(stdout);
  const value = match?.[1];
  return value !== undefined && isAgeRecipient(value) ? value : undefined;
}

/** Parses `runner.removedAgeRecipient=<age1…>` emitted by `runner-sops.remove.apply`. */
export function parseRemovedRunnerAgeRecipient(stdout: string): string | undefined {
  const match = /^runner\.removedAgeRecipient=(age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58})$/m.exec(
    stdout,
  );
  const value = match?.[1];
  return value !== undefined && isAgeRecipient(value) ? value : undefined;
}

/** `runner-sops` removal step for `planHost`, `planRunner`, `planRunnerHost`, `planTeardown`, `planUndo`. */
export function runnerSopsRemovalStep(
  app: string,
  extra: HostStep["params"] = {},
  why = "",
  scope: HostStep["scope"] = "app",
  fact?: RunnerSopsFact,
): HostStep {
  const sopsOnly = fact?.gpg === undefined && fact?.given === undefined;
  if (fact !== undefined && (!sopsOnly || (fact.sopsSha256 === null && fact.keyPresent))) {
    return {
      id: "runner-sops",
      title: `Remove the keys for encrypted files from the runner of "${app}"`,
      state: "change",
      params: { app, remove: true, ...extra },
      reason: `${why}As deploy, removes ${runnerSopsDir(app)} with ${listText(runnerKeyNames(fact))}${fact.sopsSha256 === null ? "" : " and the program sops"}. OpsCrew then says how to close the repository's files to each key. Replace every value it could open.`,
      scope,
    };
  }
  return {
    id: "runner-sops",
    title: `Remove the runner's age key and sops for "${app}"`,
    state: "change",
    params: { app, remove: true, ...extra },
    reason: `${why}As deploy, removes ${runnerSopsDir(app)} (including the runner's age private key and sops binary). After removal, take its public key out of .sops.yaml and rotate every value it could open.`,
    scope,
  };
}

/** Blocked `runner-sops` step when the host has fatal findings. */
export function blockedRunnerSopsStep(
  app: string,
  desired: DesiredRunnerKey | undefined,
  reason: string,
): HostStep[] {
  if (desired === undefined) return [];
  if ("kind" in desired) return blockedRunnerKeyStep(app, desired, reason);
  const step: HostStep = {
    id: "runner-sops",
    title: `Install sops ${desired.version} and create the runner's age key`,
    state: "blocked",
    params: {},
    reason,
    scope: "app",
  };
  return [step];
}

/**
 * Plans the `runner-sops` step for `app`:
 * - When `desired` is omitted: removes `/srv/runners/<app>/.sops` if inspection found any part of it.
 * - When `desired` is present: checks architecture & URL match, marks `in-place` when `age.key`
 *   exists with mode `0600`, `age.pub` holds a valid recipient, and `sops` matches `desired.sha256`;
 *   otherwise plans a `change` that keeps an existing `age.key` intact.
 */
export function runnerSopsStep(
  facts: Pick<HostFacts, "arch" | "runners" | "gpg">,
  app: string,
  desired: DesiredRunnerKey | undefined,
  runAs: "root" | "login",
): HostStep | undefined {
  const found: RunnerFact | undefined = facts.runners.find((item) => item.app === app);
  const sops = found?.sops;
  const login: HostStep["params"] = runAs === "login" ? { runAs } : {};
  if (desired === undefined) {
    if (!hasRunnerSops(sops)) return undefined;
    return runnerSopsRemovalStep(
      app,
      login,
      "This environment no longer decrypts an encrypted values file on the runner. ",
      "app",
      sops,
    );
  }
  if ("kind" in desired) return runnerKeyStep(app, desired, sops, { gpg: facts.gpg, runAs });
  const hostArch = facts.arch === "arm64" ? "arm64" : "amd64";
  if (desired.arch !== hostArch) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The sops binary is for ${desired.arch}, but this host is ${facts.arch}.`,
      { hint: `Plan again with the sops ${hostArch} binary.` },
    );
  }
  const expectedAsset = `sops-v${desired.version}.linux.${desired.arch}`;
  if (!desired.url.endsWith(`/v${desired.version}/${expectedAsset}`)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The sops binary URL is not the one of version ${desired.version} for ${desired.arch}.`,
      { hint: "Plan again with the pinned sops URL." },
    );
  }
  const params: HostStep["params"] = {
    app,
    user: "deploy",
    ...login,
    version: desired.version,
    url: desired.url,
    sha256: desired.sha256,
    arch: desired.arch,
  };
  const title = `Install sops ${desired.version} and the runner's age key for "${app}"`;
  const diffs: string[] = [];
  if (!sops?.keyPresent) diffs.push("the runner has no age key yet");
  else if (sops.keyMode !== "600")
    diffs.push(`age.key mode is ${sops.keyMode ?? "unknown"}, not 600`);
  if (!sops?.recipient) diffs.push("the runner's public key file is missing");
  if (sops?.sopsSha256 !== desired.sha256) {
    diffs.push(
      sops?.sopsSha256 === null || sops?.sopsSha256 === undefined
        ? `sops ${desired.version} is not installed`
        : `sops does not match SHA-256 ${desired.sha256}`,
    );
  }
  if (diffs.length === 0 && sops?.recipient) {
    return {
      id: "runner-sops",
      title,
      state: "in-place",
      params,
      reason: `Already installed (sops ${desired.version}, public key ${sops.recipient}).`,
      scope: "app",
    };
  }
  const paths = runnerSopsPaths(app);
  const keyNote = sops?.keyPresent
    ? `Keeps the existing age key at ${paths.keyFile} (mode 0600, readable by deploy alone).`
    : `Creates a new age key on this runner at ${paths.keyFile} (mode 0600, readable by deploy alone; the private key never leaves the runner) and prints only its public key for .sops.yaml.`;
  return {
    id: "runner-sops",
    title,
    state: "change",
    params,
    reason: `${diffs.length > 0 ? `Needed because ${listText(diffs)}. ` : ""}As deploy, downloads sops ${desired.version} (${expectedAsset}, SHA-256 ${desired.sha256}) to ${paths.bin}. ${keyNote}`,
    scope: "app",
  };
}

const RunAsSchema = z.enum(["root", "login"]);

const RunnerSopsInstallParams = DesiredRunnerSopsSchema.extend({
  app: AppNameSchema,
  user: z.literal("deploy"),
  runAs: RunAsSchema.optional(),
});

const RunnerSopsRemoveParams = z.object({
  app: AppNameSchema,
  remove: z.literal(true),
  runAs: RunAsSchema.optional(),
});

const FAIL_FN = `fail() { echo "opscrew: $1" >&2; exit 1; }`;

const NO_LINKS = `no_links() {
  for d in "$@"; do
    if [ -L "$d" ]; then fail "$d is a symbolic link; OpsCrew does not follow it."; fi
  done
}`;

/** Shell: makes the age key in the folder `$tmp`, keeps one that is there, and prints its public half. */
const AGE_KEY = `if [ ! -s "$KEY_FILE" ]; then
  for tool in openssl awk od; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is required to generate the runner's age key."
  done
  cat <<'OPSCREW_BECH32_AWK' > "$tmp/bech32.awk"
${AGE_KEYGEN_AWK}
OPSCREW_BECH32_AWK
  openssl genpkey -algorithm X25519 -outform DER -out "$tmp/pkcs8.der" 2>/dev/null ||
    fail "openssl could not generate an X25519 key for the runner."
  chmod 0600 "$tmp/pkcs8.der"
  openssl pkey -in "$tmp/pkcs8.der" -inform DER -pubout -outform DER -out "$tmp/spki.der" 2>/dev/null ||
    fail "openssl could not derive the runner's public key."
  tail -c 32 "$tmp/pkcs8.der" | od -An -tx1 -v | awk -v hrp='age-secret-key-' -v upper=1 -f "$tmp/bech32.awk" > "$tmp/age.key" ||
    fail "Could not encode the runner's age identity."
  tail -c 32 "$tmp/spki.der" | od -An -tx1 -v | awk -v hrp='age' -v upper=0 -f "$tmp/bech32.awk" > "$tmp/age.pub" ||
    fail "Could not encode the runner's age public key."
  rm -f "$tmp/pkcs8.der" "$tmp/spki.der" "$tmp/bech32.awk"
  chmod 0600 "$tmp/age.key"
  chmod 0644 "$tmp/age.pub"
  grep -qE '^AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}$' "$tmp/age.key" ||
    fail "Generated runner age identity did not match expected format."
  grep -qE '^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$' "$tmp/age.pub" ||
    fail "Generated runner age recipient did not match expected format."
  if [ ! -s "$KEY_FILE" ]; then
    # The key last: a run cut off between the two makes a new pair, and never keeps a key without
    # its public half.
    mv -f "$tmp/age.pub" "$PUB_FILE"
    mv -f "$tmp/age.key" "$KEY_FILE"
  fi
else
  chmod 0600 "$KEY_FILE"
  if [ ! -s "$PUB_FILE" ] || ! grep -qE '^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$' "$PUB_FILE"; then
    fail "The runner's age key exists at $KEY_FILE, but $PUB_FILE is missing or invalid."
  fi
fi

pub=$(head -n 1 "$PUB_FILE" | tr -d '\\r\\n')
echo "runner.ageRecipient=$pub"`;

/** Shell: the age key is whole and deploy's alone. */
const AGE_STATE = `  [ ! -L "$SOPS_DIR" ] && [ -d "$SOPS_DIR" ] || return 1
  [ ! -L "$KEY_FILE" ] && [ -f "$KEY_FILE" ] && [ -s "$KEY_FILE" ] || return 1
  [ "$(stat -c %a "$KEY_FILE" 2>/dev/null)" = "600" ] || return 1
  [ ! -L "$PUB_FILE" ] && [ -f "$PUB_FILE" ] || return 1
  grep -qE '^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$' "$PUB_FILE" || return 1`;

/** Fixed shell scripts (`check`, `apply`, `verify`) for the `runner-sops` step. */
export function runnerSopsScripts(plan: HostPlan, step: HostStep): StepScripts {
  const parsedApp = z.object({ app: AppNameSchema }).safeParse(step.params);
  if (!parsedApp.success) {
    throw new OpsCrewError("INVALID_INPUT", `Host step "runner-sops" has invalid app parameter.`);
  }
  const { app } = parsedApp.data;
  if (plan.app !== "" && app !== plan.app) {
    throw new OpsCrewError("INVALID_INPUT", `Host step "runner-sops" app does not match the plan.`);
  }
  const paths = runnerSopsPaths(app);
  const base = {
    APP: app,
    RUNNERS_DIR,
    DIR: runnerDir(app),
    SOPS_DIR: paths.dir,
    KEY_FILE: paths.keyFile,
    PUB_FILE: paths.pubFile,
    SOPS_BIN: paths.bin,
  };
  const MINUTE = 60_000;

  if (plan.purpose !== "setup" || step.params.remove === true) {
    const valid = RunnerSopsRemoveParams.safeParse(step.params);
    if (!valid.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Host step "runner-sops" removal params are invalid.`,
      );
    }
    const verify = `[ ! -e "$SOPS_DIR" ] && [ ! -L "$SOPS_DIR" ]`;
    return {
      check: buildScript(
        "runner-sops.remove.check",
        base,
        `if ${verify}; then echo state=in-place; else echo state=change; fi`,
      ),
      apply: buildScript(
        "runner-sops.remove.apply",
        base,
        `set +x
${FAIL_FN}
${NO_LINKS}
no_links "$RUNNERS_DIR" "$DIR" "$SOPS_DIR"
if [ ! -L "$PUB_FILE" ] && [ -f "$PUB_FILE" ]; then
  pub=$(head -n 1 "$PUB_FILE" 2>/dev/null | tr -d '\\r\\n') || pub=''
  case "$pub" in
    age1*) if [ -e "$SOPS_BIN" ]; then echo "runner.removedAgeRecipient=$pub"; else echo "runner.removedKey=age $pub"; fi ;;
  esac
fi
${RUNNER_KEYS_REMOVED}
rm -rf "$SOPS_DIR"`,
      ),
      verify: buildScript(
        "runner-sops.remove.verify",
        base,
        `${FAIL_FN}
if ! (${verify}); then fail "The runner's .sops folder is still present on the host."; fi`,
      ),
      asDeploy: true,
      doing: "removing the runner's age key and sops",
      timeoutMs: 2 * MINUTE,
    };
  }

  const key = runnerKeyParams(step.params);
  if (key !== undefined) {
    return runnerKeyScripts(key, {
      helpers: `${FAIL_FN}\n${NO_LINKS}`,
      ageState: `check_state() {\n${AGE_STATE}\n}`,
      ageKey: `tmp=$(mktemp -d)\ntrap 'rm -rf "$tmp"' EXIT\n${AGE_KEY}`,
    });
  }
  const parsed = RunnerSopsInstallParams.safeParse(step.params);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Host step "runner-sops" install params are invalid.`);
  }
  const p = parsed.data;
  const installParams = {
    ...base,
    SOPS_VERSION: p.version,
    SOPS_URL: p.url,
    SOPS_SHA256: p.sha256,
  };
  const verifyFn = `check_state() {
${AGE_STATE}
  [ ! -L "$SOPS_BIN" ] && [ -x "$SOPS_BIN" ] || return 1
  [ "$(sha256sum "$SOPS_BIN" 2>/dev/null | cut -d ' ' -f 1)" = "$SOPS_SHA256" ] || return 1
}`;

  return {
    check: buildScript(
      "runner-sops.check",
      installParams,
      `${verifyFn}
if check_state; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "runner-sops.apply",
      installParams,
      `set +x
umask 077
${FAIL_FN}
${NO_LINKS}
no_links "$RUNNERS_DIR" "$DIR" "$SOPS_DIR" "$KEY_FILE" "$PUB_FILE" "$SOPS_BIN"
[ -d "$RUNNERS_DIR" ] && [ -w "$RUNNERS_DIR" ] ||
  fail "$RUNNERS_DIR is missing or not writable by deploy, so OpsCrew did not install sops."
install -d -m 0750 "$DIR"
install -d -m 0700 "$SOPS_DIR"
chmod 0700 "$SOPS_DIR"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. Pinned sops binary, verified by SHA-256 before installation.
if [ ! -x "$SOPS_BIN" ] || [ "$(sha256sum "$SOPS_BIN" 2>/dev/null | cut -d ' ' -f 1)" != "$SOPS_SHA256" ]; then
  command -v curl >/dev/null 2>&1 || fail "curl is required to download sops."
  command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required to verify sops."
  curl -fsSL --retry 3 -o "$tmp/sops" "$SOPS_URL" || fail "sops $SOPS_VERSION could not be downloaded."
  printf '%s  %s\\n' "$SOPS_SHA256" "$tmp/sops" | sha256sum -c - >/dev/null 2>&1 ||
    fail "The downloaded sops binary does not match its pinned SHA-256 ($SOPS_SHA256), so OpsCrew did not install it."
  chmod 0755 "$tmp/sops"
  mv -f "$tmp/sops" "$SOPS_BIN"
fi

# 2. Local X25519 age key (generated on the runner; existing key is always kept on a second run).
${AGE_KEY}`,
    ),
    verify: buildScript(
      "runner-sops.verify",
      installParams,
      `${FAIL_FN}
${verifyFn}
if ! check_state; then fail "The runner's age key or sops binary is not installed as planned."; fi`,
    ),
    asDeploy: true,
    doing: "installing sops and creating the runner's age key",
    timeoutMs: 5 * MINUTE,
  };
}
