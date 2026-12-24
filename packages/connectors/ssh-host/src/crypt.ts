// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX sh, not JS templates.
/**
 * The `data-crypt` host step (feature 081, T8104; Plan design 3, 6, 7):
 * sets up one LUKS2 container per encrypted environment (on a provider `/dev/disk/by-id/` volume
 * or a pre-allocated file under `/srv/opscrew-crypt/<app>.luks`), mounts it `nodev,nosuid` at an
 * immutable `/srv/crypt/<app>`, writes/checks `.opscrew-crypt`, installs the unlock/header scripts,
 * systemd unit, tmpfiles line, root-only config and `visudo -cf`-checked sudoers rule, links
 * `.snapshots`, enforces swap rules, supports online growth, and returns a base64 LUKS2 header
 * backup on stdout between markers.
 *
 * The key never enters the plan, arguments, environment variables, files, logs or audit entries:
 * it arrives only as the step's first stdin line and is piped only to `cryptsetup … --key-file=-`.
 */
import { createHash } from "node:crypto";
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import {
  CRYPT_CONFIG_DIR,
  CRYPT_FILE_DIR,
  CRYPT_FS_LABEL,
  CRYPT_LOG_LINE_RE,
  CRYPT_MARKER_FILE,
  CRYPT_MOUNT_OPTIONS,
  CRYPT_RUN_DIR,
  CRYPT_TMPFILES_LINE,
  CRYPT_TMPFILES_PATH,
  CryptAppNameSchema,
  CryptDeployUserSchema,
  CryptDevicePathSchema,
  CryptFilePathSchema,
  CryptKeyIdSchema,
  cryptConfigPath,
  cryptConfigSha256,
  cryptFilePath,
  cryptLogPath,
  cryptMapperName,
  cryptMapperPath,
  cryptMarkerText,
  cryptMountPoint,
  cryptSudoersPath,
  cryptSudoersSha256,
  cryptTmpfilesSha256,
  cryptUnitName,
  cryptUnitPath,
  cryptUnitSha256,
  cryptUnlockedMarker,
  HEADER_SCRIPT,
  headerScriptSha256,
  renderCryptConfig,
  renderCryptSudoers,
  renderCryptUnit,
  renderHeaderScript,
  renderUnlockScript,
  UNLOCK_SCRIPT,
  UNLOCKED_DIR,
  unlockScriptSha256,
} from "./crypt-files";
import { DATA_VOLUME_GROW_SLACK, GIB } from "./data-volume";
import { runAsRoot } from "./privilege";
import { APT_FUNCTIONS, buildScript } from "./shell";
import type { StepScripts } from "./steps";
import { HOST_PLAN_SCHEMA_VERSION, type HostFinding, type HostPlan, type HostStep } from "./types";

/** Markers framing the base64 LUKS2 header backup emitted on stdout by `data-crypt`. */
export const CRYPT_HEADER_BEGIN = "---OPSCREW-CRYPT-HEADER-BEGIN---";
export const CRYPT_HEADER_END = "---OPSCREW-CRYPT-HEADER-END---";

/** Extra free GiB required on `/srv` beyond a LUKS2 file's size (design 3). */
export const CRYPT_FILE_FREE_SLACK_GIB = 2;

/** Argon2id memory cap in KiB (64 MiB, design C11). */
export const CRYPT_PBKDF_MEMORY_KB = 65_536;

/** Exact base64 shape of 32 random bytes (44 ASCII characters ending in `=`, one line). */
export const CRYPT_DATA_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

/** Subdirectories created inside `/srv/crypt/<app>` for the deploy user. */
export const CRYPT_SUBDIRS = ["data", "volumes", "snapshots", "drill"] as const;

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** Returns the 12-hex key id (`sha256(rawBytes).slice(0, 12)`) for a 32-byte base64 key. */
export function cryptKeyId(base64Key: string): string {
  if (!CRYPT_DATA_KEY_RE.test(base64Key)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The encryption key must be 32 random bytes encoded as one line of base64 (44 characters).",
    );
  }
  const bytes = Buffer.from(base64Key, "base64");
  if (bytes.length !== 32) {
    throw new OpsCrewError("INVALID_INPUT", "The encryption key must decode to exactly 32 bytes.");
  }
  return createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

/** One active swap device reported by read-only inspection. */
export const SwapDeviceFactSchema = z.strictObject({
  name: z.string().min(1).max(256),
  type: z.string().min(1).max(64),
  /** True when `/dev/zram*` or dm-crypt `CRYPT-PLAIN-` with `/dev/urandom` in `/etc/crypttab`. */
  safe: z.boolean(),
});
export type SwapDeviceFact = z.infer<typeof SwapDeviceFactSchema>;

/** Read-only facts about an encrypted environment on the server (FR-8119, design 3). */
export const CryptFactsSchema = z.strictObject({
  backing: z.enum(["file", "volume"]).nullable(),
  backingPresent: z.boolean(),
  unlockedMarker: z.string().nullable(),
  mounted: z.boolean(),
  marker: z.string().nullable(),
  unitState: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  usedBytes: z.number().int().nonnegative().nullable(),
  diskBytes: z.number().int().nonnegative().nullable(),
  filesystemBytes: z.number().int().nonnegative().nullable(),
  unlockLog: z.array(z.string().regex(CRYPT_LOG_LINE_RE)).max(5),
  swap: z.array(SwapDeviceFactSchema),
});
export type CryptFacts = z.infer<typeof CryptFactsSchema>;

/** Input to {@link planDataCrypt} (never contains the key, only its 12-hex {@link keyId}). */
export const DataCryptInputSchema = z.union([
  z
    .strictObject({
      app: CryptAppNameSchema,
      serverKind: z.enum(["created", "own"]),
      deployUser: CryptDeployUserSchema.default("deploy"),
      backing: z.literal("file"),
      filePath: CryptFilePathSchema.optional(),
      sizeGb: z.int().min(1).max(1024),
      keyId: CryptKeyIdSchema,
      unencryptedSwap: z.literal("accepted").optional(),
    })
    .refine((i) => i.filePath === undefined || i.filePath === cryptFilePath(i.app), {
      message: "filePath must match /srv/opscrew-crypt/<app>.luks",
      path: ["filePath"],
    })
    .refine((i) => i.unencryptedSwap === undefined || i.serverKind === "own", {
      message: "unencryptedSwap is only allowed on an own server",
      path: ["unencryptedSwap"],
    }),
  z.strictObject({
    app: CryptAppNameSchema,
    serverKind: z.literal("created"),
    deployUser: CryptDeployUserSchema.default("deploy"),
    backing: z.literal("volume"),
    devicePath: CryptDevicePathSchema,
    sizeGb: z.int().min(1).max(1_048_576),
    keyId: CryptKeyIdSchema,
  }),
]);
export type DataCryptInput = z.input<typeof DataCryptInputSchema>;

/** Plan-bound parameters of a `data-crypt` step (never contains the key). */
export const DataCryptParamsSchema = z.strictObject({
  app: CryptAppNameSchema,
  serverKind: z.enum(["created", "own"]),
  deployUser: CryptDeployUserSchema,
  backing: z.enum(["file", "volume"]),
  target: z.string().min(1),
  sizeGb: z.int().min(1).max(1_048_576),
  sizeBytes: z.int().positive(),
  mountPoint: z.string().min(1),
  mapper: z.string().min(1),
  marker: z.string().min(1),
  keyId: CryptKeyIdSchema,
  unencryptedSwap: z.enum(["none", "accepted"]),
  unsafeSwapDevices: z.string(),
  unlockScriptSha256: Sha256Schema,
  headerScriptSha256: Sha256Schema,
  unitSha256: Sha256Schema,
  configSha256: Sha256Schema,
  sudoersSha256: Sha256Schema,
  tmpfilesSha256: Sha256Schema,
});
export type DataCryptParams = z.infer<typeof DataCryptParamsSchema>;

/** Builds the hash-bound parameters for a validated {@link DataCryptInput}. */
export function dataCryptParams(
  facts: CryptFacts,
  input: z.infer<typeof DataCryptInputSchema>,
): DataCryptParams {
  const target =
    input.backing === "file" ? (input.filePath ?? cryptFilePath(input.app)) : input.devicePath;
  const configInput =
    input.backing === "file"
      ? ({ app: input.app, backing: "file", filePath: target, keyId: input.keyId } as const)
      : ({ app: input.app, backing: "volume", devicePath: target, keyId: input.keyId } as const);
  const unsafeSwap = facts.swap
    .filter((s) => !s.safe)
    .map((s) => s.name)
    .sort()
    .join(" ");
  return DataCryptParamsSchema.parse({
    app: input.app,
    serverKind: input.serverKind,
    deployUser: input.deployUser,
    backing: input.backing,
    target,
    sizeGb: input.sizeGb,
    sizeBytes: input.sizeGb * GIB,
    mountPoint: cryptMountPoint(input.app),
    mapper: cryptMapperName(input.app),
    marker: cryptMarkerText(input.app),
    keyId: input.keyId,
    unencryptedSwap:
      input.backing === "file" && input.unencryptedSwap === "accepted" ? "accepted" : "none",
    unsafeSwapDevices: unsafeSwap,
    unlockScriptSha256: unlockScriptSha256(),
    headerScriptSha256: headerScriptSha256(),
    unitSha256: cryptUnitSha256(input.app),
    configSha256: cryptConfigSha256(configInput),
    sudoersSha256: cryptSudoersSha256(input.app, input.deployUser),
    tmpfilesSha256: cryptTmpfilesSha256(),
  });
}

/**
 * Extracts the base64 LUKS2 header backup framed by {@link CRYPT_HEADER_BEGIN} and
 * {@link CRYPT_HEADER_END} from `data-crypt` stdout, or `undefined` when absent.
 */
export function parseCryptHeaderBackup(stdout: string): string | undefined {
  const lines = stdout.split(/\r?\n/);
  const start = lines.indexOf(CRYPT_HEADER_BEGIN);
  if (start < 0) return undefined;
  const end = lines.indexOf(CRYPT_HEADER_END, start + 1);
  if (end < 0) return undefined;
  const b64 = lines
    .slice(start + 1, end)
    .join("")
    .replace(/\s+/g, "");
  if (b64.length === 0 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) return undefined;
  return b64;
}

/** Parses the key=value output of {@link cryptInspectScript} into zod-checked {@link CryptFacts}. */
export function parseCryptFacts(stdout: string): CryptFacts {
  let backing: "file" | "volume" | null = null;
  let backingPresent = false;
  let unlockedMarker: string | null = null;
  let mounted = false;
  let marker: string | null = null;
  let unitState: string | null = null;
  let sizeBytes: number | null = null;
  let usedBytes: number | null = null;
  let diskBytes: number | null = null;
  let filesystemBytes: number | null = null;
  const unlockLog: string[] = [];
  const swap: SwapDeviceFact[] = [];

  const intOrNull = (v: string): number | null => (/^\d+$/.test(v) ? Number(v) : null);

  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const k = line.slice(0, eq);
    const v = line.slice(eq + 1);
    switch (k) {
      case "backing":
        if (v === "file" || v === "volume") backing = v;
        break;
      case "backingPresent":
        backingPresent = v === "yes";
        break;
      case "unlocked":
        if (v !== "") unlockedMarker = v;
        break;
      case "mounted":
        mounted = v === "yes";
        break;
      case "marker":
        if (v !== "") marker = v;
        break;
      case "unit":
        if (v !== "") unitState = v;
        break;
      case "size":
        sizeBytes = intOrNull(v);
        break;
      case "used":
        usedBytes = intOrNull(v);
        break;
      case "disk":
        diskBytes = intOrNull(v);
        break;
      case "filesystem":
        filesystemBytes = intOrNull(v);
        break;
      case "log":
        if (CRYPT_LOG_LINE_RE.test(v)) unlockLog.push(v);
        break;
      case "swap": {
        const parts = v.split("\t");
        if (
          parts.length === 3 &&
          parts[0] &&
          parts[1] &&
          (parts[2] === "safe" || parts[2] === "unsafe")
        ) {
          swap.push({ name: parts[0], type: parts[1], safe: parts[2] === "safe" });
        }
        break;
      }
      default:
        break;
    }
  }

  return CryptFactsSchema.parse({
    backing,
    backingPresent,
    unlockedMarker,
    mounted,
    marker,
    unitState,
    sizeBytes,
    usedBytes,
    diskBytes,
    filesystemBytes,
    unlockLog: unlockLog.slice(-5),
    swap,
  });
}

/**
 * Plans the one-step `data-crypt` host plan for an encrypted environment (design 3).
 * Refuses (blocks) on a foreign marker or on active unencrypted swap on an own server when
 * `unencryptedSwap` is not `"accepted"`.
 */
export function planDataCrypt(facts: CryptFacts, input: DataCryptInput): HostPlan {
  const f = CryptFactsSchema.parse(facts);
  const parsed = DataCryptInputSchema.parse(input);
  const p = dataCryptParams(f, parsed);
  const findings: HostFinding[] = [];

  if (f.marker !== null && f.marker !== p.marker) {
    findings.push({
      code: "data-crypt-foreign",
      message: `${p.mountPoint} is marked "${f.marker}", not "${p.marker}": it belongs to another app.`,
      hint: "Check that the plan names the right volume or app; OpsCrew never writes to another app's encrypted container.",
    });
  }

  const unsafeSwap = f.swap.filter((s) => !s.safe);
  if (p.serverKind === "own" && unsafeSwap.length > 0 && p.unencryptedSwap !== "accepted") {
    const names = unsafeSwap.map((s) => s.name).join(", ");
    findings.push({
      code: "data-crypt-unencrypted-swap",
      message: `Unencrypted swap is active on this server (${names}), which could hold plaintext pages from memory.`,
      hint: `Turn it off (swapoff ${unsafeSwap[0]?.name} and remove its line from /etc/fstab), or set dataEncryption.unencryptedSwap: accepted in the plan and confirm ${p.app}-swap.`,
    });
  }

  const sized =
    f.diskBytes !== null &&
    Math.abs(f.diskBytes - p.sizeBytes) <= GIB &&
    f.filesystemBytes !== null &&
    f.diskBytes - f.filesystemBytes <= DATA_VOLUME_GROW_SLACK;
  const grow = f.mounted && f.marker === p.marker && f.diskBytes !== null && !sized;

  const swapNote =
    p.serverKind === "created" && unsafeSwap.length > 0
      ? ` Turns off unencrypted swap (${unsafeSwap.map((s) => s.name).join(", ")}) and comments its /etc/fstab line with # opscrew-crypt:.`
      : p.serverKind === "own" && unsafeSwap.length > 0
        ? ` Leaves unencrypted swap (${unsafeSwap.map((s) => s.name).join(", ")}) on as accepted in the plan.`
        : "";

  const title = grow
    ? `Grow encrypted LUKS2 container for ${p.app} to ${p.sizeGb} GB at ${p.mountPoint}`
    : `Set up encrypted LUKS2 container (${p.backing}, ${p.sizeGb} GB) for ${p.app} at ${p.mountPoint}`;

  const step: HostStep = {
    id: "data-crypt",
    scope: "app",
    title,
    state: findings.length > 0 ? "blocked" : "change",
    ...(findings[0] !== undefined ? { blockedBy: findings[0].message } : {}),
    reason:
      findings[0]?.message ??
      `Prepares ${p.target} (${p.backing}, ${p.sizeGb} GB, key ${p.keyId}) with LUKS2 (argon2id 64 MiB), makes ${p.mountPoint} immutable while empty, mounts nodev,nosuid, writes/verifies ${CRYPT_MARKER_FILE}, installs ${UNLOCK_SCRIPT}, ${HEADER_SCRIPT}, ${cryptUnitName(p.app)}, config and visudo-checked sudoers rule, links .snapshots (unless it holds snapshots, which the data's move brings in), and returns a base64 header backup.${swapNote}`,
    params: p as unknown as HostStep["params"],
  };

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: p.app,
    steps: [step],
    findings,
  };
}

const FAIL_FN = `fail() { echo "opscrew: $1" >&2; exit "\${2:-1}"; }\n`;

/** Whether the server's sudo is sudo-rs (Ubuntu 26.04's default), which its `visudo` names. */
const SUDO_RS_FN = `is_sudo_rs() {
  case "$(visudo --version 2>/dev/null | head -n 1)" in visudo-rs*) return 0 ;; esac
  return 1
}`;

/** Whether folder `$1` holds a file, however deep: what a data move moves. */
const HOLDS_FILES_FN = `holds_files() {
  [ -n "$(find "$1" -type f 2>/dev/null | head -n 1)" ]
}`;

/** Shell snippet checking whether swap device `$1` is safe (`/dev/zram*` or random-key dm-crypt). */
export const SWAP_SAFE_FN = `swap_is_safe() {
  _sw="$1"
  case "$_sw" in /dev/zram*) return 0 ;; esac
  _real=$(readlink -f "$_sw" 2>/dev/null || printf '%s' "$_sw")
  _base=\${_real##*/}
  _uuid=$(cat "/sys/block/$_base/dm/uuid" 2>/dev/null || true)
  case "$_uuid" in
    CRYPT-PLAIN-*)
      _dmname=$(cat "/sys/block/$_base/dm/name" 2>/dev/null || true)
      if [ -n "$_dmname" ] && [ -f /etc/crypttab ] && awk -v n="$_dmname" '$1 == n && $3 == "/dev/urandom" { ok = 1 } END { exit !ok }' /etc/crypttab; then
        return 0
      fi ;;
  esac
  return 1
}`;

/**
 * Read-only inspection script for an encrypted app (T8104): reports backing presence, tmpfs
 * unlocked marker, mount status, marker line, systemd unit state, df size/used, mapper & ext4
 * sizes, last 5 unlock log lines, and active swap devices with safe/unsafe classification.
 */
export function cryptInspectScript(
  app: string,
  expected?: { backing: "file" | "volume"; target: string },
): string {
  const name = CryptAppNameSchema.parse(app);
  const mnt = cryptMountPoint(name);
  const cfg = cryptConfigPath(name);
  const unlocked = cryptUnlockedMarker(name);
  const unit = cryptUnitName(name);
  const log = cryptLogPath(name);
  const mapperDev = cryptMapperPath(name);
  return buildScript(
    "data-crypt.inspect",
    {
      APP: name,
      MNT: mnt,
      CFG: cfg,
      UNLOCKED: unlocked,
      UNIT: unit,
      LOG: log,
      MAPPER_DEV: mapperDev,
      EXP_BACKING: expected?.backing ?? "",
      EXP_TARGET: expected?.target ?? "",
    },
    `${SWAP_SAFE_FN}
b="$EXP_BACKING"
t="$EXP_TARGET"
if [ -f "$CFG" ]; then
  cb=$(awk -F= '$1 == "backing" { print $2; exit }' "$CFG" 2>/dev/null || true)
  ct=$(awk -F= '$1 == "target" { print $2; exit }' "$CFG" 2>/dev/null || true)
  [ -z "$cb" ] || b="$cb"
  [ -z "$ct" ] || t="$ct"
fi
[ -z "$b" ] || echo "backing=$b"
if [ "$b" = "file" ] && [ -n "$t" ] && [ -f "$t" ]; then
  echo backingPresent=yes
elif [ "$b" = "volume" ] && [ -n "$t" ] && [ -e "$t" ]; then
  echo backingPresent=yes
else
  echo backingPresent=no
fi
if [ -f "$UNLOCKED" ]; then
  printf 'unlocked=%s\\n' "$(head -c 128 "$UNLOCKED" | head -n 1)"
fi
if mountpoint -q "$MNT"; then
  echo mounted=yes
  if [ -f "$MNT/${CRYPT_MARKER_FILE}" ]; then
    printf 'marker=%s\\n' "$(head -c 256 "$MNT/${CRYPT_MARKER_FILE}" | head -n 1)"
  fi
  df -P -B1 "$MNT" 2>/dev/null | awk 'NR == 2 { print "size=" $2; print "used=" $3 }'
  if [ -e "$MAPPER_DEV" ]; then
    printf 'disk=%s\\n' "$(lsblk -bdnro SIZE "$MAPPER_DEV" 2>/dev/null || true)"
    dumpe2fs -h "$MAPPER_DEV" 2>/dev/null | awk -F: '/^Block count:/ { c = $2 } /^Block size:/ { s = $2 } END { if (c > 0 && s > 0) printf "filesystem=%.0f\\n", c * s }'
  fi
else
  echo mounted=no
fi
ust=$(systemctl show -p ActiveState --value "$UNIT" 2>/dev/null || true)
[ -z "$ust" ] || echo "unit=$ust"
if [ -f "$LOG" ]; then
  tail -n 5 "$LOG" 2>/dev/null | while IFS= read -r l; do
    [ -z "$l" ] || printf 'log=%s\\n' "$l"
  done
fi
swapon --show=NAME,TYPE --noheadings 2>/dev/null | while read -r sw swt _rest; do
  [ -n "$sw" ] || continue
  if swap_is_safe "$sw"; then
    printf 'swap=%s\\t%s\\tsafe\\n' "$sw" "$swt"
  else
    printf 'swap=%s\\t%s\\tunsafe\\n' "$sw" "$swt"
  fi
done || true`,
    { tolerant: true },
  );
}

/**
 * Renders a standalone read-only swap inspection script (no app name needed) that classifies each
 * active swap device as `safe` (`/dev/zram*` or dm-crypt random-key swap) or `unsafe`.
 */
export function swapInspectScript(): string {
  return buildScript(
    "swap-inspect",
    {},
    `${SWAP_SAFE_FN}
swapon --show=NAME,TYPE --noheadings 2>/dev/null | while read -r sw swt _rest; do
  [ -n "$sw" ] || continue
  if swap_is_safe "$sw"; then
    printf 'swap=%s\\t%s\\tsafe\\n' "$sw" "$swt"
  else
    printf 'swap=%s\\t%s\\tunsafe\\n' "$sw" "$swt"
  fi
done || true`,
    { tolerant: true },
  );
}

/** Parses the `swap=` lines emitted by {@link swapInspectScript} into {@link SwapDeviceFact}s. */
export function parseSwapFacts(stdout: string): SwapDeviceFact[] {
  return parseCryptFacts(stdout).swap;
}

/** Builds the check, preApply, apply and verify scripts for a `data-crypt` host step. */
export function dataCryptStepScripts(step: HostStep): StepScripts {
  const p = DataCryptParamsSchema.parse(step.params);
  const configInput =
    p.backing === "file"
      ? ({ app: p.app, backing: "file", filePath: p.target, keyId: p.keyId } as const)
      : ({ app: p.app, backing: "volume", devicePath: p.target, keyId: p.keyId } as const);

  const unlockText = renderUnlockScript();
  const headerText = renderHeaderScript();
  const unitText = renderCryptUnit(p.app);
  const configText = renderCryptConfig(configInput);
  const sudoersText = renderCryptSudoers(p.app, p.deployUser);
  const sudoersRsText = renderCryptSudoers(p.app, p.deployUser, { sudoRs: true });
  const tmpfilesText = `${CRYPT_TMPFILES_LINE}\n`;

  // Verify params hashes match freshly rendered files before building scripts.
  if (
    sha256Hex(unlockText) !== p.unlockScriptSha256 ||
    sha256Hex(headerText) !== p.headerScriptSha256 ||
    sha256Hex(unitText) !== p.unitSha256 ||
    sha256Hex(configText) !== p.configSha256 ||
    sha256Hex(sudoersText) !== p.sudoersSha256 ||
    sha256Hex(tmpfilesText) !== p.tmpfilesSha256
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The data-crypt step's file hashes no longer match the current OpsCrew scripts.",
      { hint: "Make a fresh host plan and approve it." },
    );
  }

  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const payload = [
    b64(unlockText),
    b64(headerText),
    b64(unitText),
    b64(configText),
    b64(sudoersText),
    b64(tmpfilesText),
  ].join("\n");

  const scriptParams = {
    APP: p.app,
    SERVER_KIND: p.serverKind,
    DEPLOY_USER: p.deployUser,
    BACKING: p.backing,
    TARGET: p.target,
    SIZE_BYTES: p.sizeBytes,
    GIB,
    SLACK: DATA_VOLUME_GROW_SLACK,
    FILE_SLACK_BYTES: CRYPT_FILE_FREE_SLACK_GIB * GIB,
    MOUNT_POINT: p.mountPoint,
    MAPPER: p.mapper,
    MAPPER_DEV: cryptMapperPath(p.app),
    MARKER: p.marker,
    KEY_ID: p.keyId,
    UNENCRYPTED_SWAP: p.unencryptedSwap,
    APP_DIR: `${APPS_DIR}/${p.app}`,
    SNAP_LINK: `${APPS_DIR}/${p.app}/.snapshots`,
    LOG_FILE: cryptLogPath(p.app),
    UNLOCKED_FILE: cryptUnlockedMarker(p.app),
    UNLOCK_PATH: UNLOCK_SCRIPT,
    HEADER_PATH: HEADER_SCRIPT,
    UNIT_NAME: cryptUnitName(p.app),
    UNIT_PATH: cryptUnitPath(p.app),
    CONFIG_PATH: cryptConfigPath(p.app),
    SUDOERS_PATH: cryptSudoersPath(p.app),
    TMPFILES_PATH: CRYPT_TMPFILES_PATH,
    UNLOCK_SHA: p.unlockScriptSha256,
    HEADER_SHA: p.headerScriptSha256,
    UNIT_SHA: p.unitSha256,
    CONFIG_SHA: p.configSha256,
    SUDOERS_SHA: p.sudoersSha256,
    SUDOERS_RS_SHA: sha256Hex(sudoersRsText),
    TMPFILES_SHA: p.tmpfilesSha256,
  };

  const verifyBody = `${SWAP_SAFE_FN}
${SUDO_RS_FN}
${HOLDS_FILES_FN}
file_sha() { sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1; }
mountpoint -q "$MOUNT_POINT" || return 1
[ -e "$MAPPER_DEV" ] || return 1
[ -f "$MOUNT_POINT/${CRYPT_MARKER_FILE}" ] || return 1
[ "$(head -c 256 "$MOUNT_POINT/${CRYPT_MARKER_FILE}" | head -n 1)" = "$MARKER" ] || return 1
# Snapshots taken before encryption stay a folder until the data's move brings them in.
if [ -L "$SNAP_LINK" ]; then
  [ "$(readlink "$SNAP_LINK")" = "$MOUNT_POINT/snapshots" ] || return 1
else
  holds_files "$SNAP_LINK" || return 1
fi
for _d in ${CRYPT_SUBDIRS.join(" ")}; do [ -d "$MOUNT_POINT/$_d" ] || return 1; done
[ "$(file_sha "$UNLOCK_PATH")" = "$UNLOCK_SHA" ] || return 1
[ "$(file_sha "$HEADER_PATH")" = "$HEADER_SHA" ] || return 1
[ "$(file_sha "$UNIT_PATH")" = "$UNIT_SHA" ] || return 1
[ "$(file_sha "$CONFIG_PATH")" = "$CONFIG_SHA" ] || return 1
_ssha=$SUDOERS_SHA
if is_sudo_rs; then _ssha=$SUDOERS_RS_SHA; fi
[ "$(file_sha "$SUDOERS_PATH")" = "$_ssha" ] || return 1
[ "$(file_sha "$TMPFILES_PATH")" = "$TMPFILES_SHA" ] || return 1
if systemctl is-enabled --quiet "$UNIT_NAME" 2>/dev/null; then return 1; fi
if [ "$SERVER_KIND" = "created" ]; then
  _bad_sw=0
  for _sw in $(swapon --show=NAME --noheadings 2>/dev/null || true); do
    if ! swap_is_safe "$_sw"; then _bad_sw=1; fi
  done
  [ "$_bad_sw" -eq 0 ] || return 1
fi
# The planned size, then what is open against it: a grown file or volume is larger than its mapper.
if [ "$BACKING" = "file" ]; then
  [ -f "$TARGET" ] || return 1
  _bbytes=$(stat -c %s "$TARGET" 2>/dev/null || echo 0)
  [ "$_bbytes" -ge "$SIZE_BYTES" ] || return 1
else
  _bbytes=$(lsblk -bdnro SIZE "$(readlink -f "$TARGET")" 2>/dev/null || true)
  [ -n "$_bbytes" ] && [ $((SIZE_BYTES - _bbytes)) -le "$GIB" ] || return 1
fi
_mbytes=$(lsblk -bdnro SIZE "$MAPPER_DEV" 2>/dev/null || true)
_fsbytes=$(dumpe2fs -h "$MAPPER_DEV" 2>/dev/null | awk -F: '/^Block count:/ { c = $2 } /^Block size:/ { s = $2 } END { if (c > 0 && s > 0) printf "%.0f\\n", c * s }')
[ -n "$_mbytes" ] && [ -n "$_fsbytes" ] || return 1
[ $((_bbytes - _mbytes)) -le "$SLACK" ] || return 1
[ $((_mbytes - _fsbytes)) -le "$SLACK" ]`;

  const applyBody = `${FAIL_FN}${SWAP_SAFE_FN}
${SUDO_RS_FN}
${HOLDS_FILES_FN}
# 1. Read the key once from stdin (never written to disk, argv, env or logs) and verify keyId.
_KEY=''
IFS= read -r _KEY || true
[ -n "$_KEY" ] || fail "The data encryption key did not arrive on standard input." 2
_got_kid=$(printf '%s' "$_KEY" | base64 -d 2>/dev/null | sha256sum | cut -c 1-12)
if [ "$_got_kid" != "$KEY_ID" ]; then
  _KEY=''
  fail "The supplied encryption key does not match the key id ($KEY_ID) approved in the host plan." 2
fi

# Read the 6 base64 file payloads from stdin now before any command consumes stdin.
_P_UNLOCK=''; IFS= read -r _P_UNLOCK || true
_P_HEADER=''; IFS= read -r _P_HEADER || true
_P_UNIT=''; IFS= read -r _P_UNIT || true
_P_CONFIG=''; IFS= read -r _P_CONFIG || true
_P_SUDOERS=''; IFS= read -r _P_SUDOERS || true
_P_TMPFILES=''; IFS= read -r _P_TMPFILES || true

probe() {
  probe_rc=0
  probed=$(blkid -p -o export "$1" 2>/dev/null) || probe_rc=$?
}
tag() {
  printf '%s\\n' "$probed" | sed -n "s/^$1=//p" | head -n 1
}
disk_bytes() {
  _b=$(lsblk -bdnro SIZE "$1" 2>/dev/null) || return 0
  case "$_b" in ''|*[!0-9]*) ;; *) printf '%s\\n' "$_b" ;; esac
}
fs_bytes() {
  dumpe2fs -h "$1" 2>/dev/null | awk -F: '/^Block count:/ { c = $2 } /^Block size:/ { s = $2 } END { if (c > 0 && s > 0) printf "%.0f\\n", c * s }'
}
planned_size() {
  _d=$(($1 - SIZE_BYTES))
  [ "$_d" -le "$GIB" ] && [ "$_d" -ge "-$GIB" ]
}
write_b64_checked() {
  _b64=$1 _dest=$2 _mode=$3 _exp_sha=$4
  [ -n "$_b64" ] || fail "Missing file payload for $_dest." 2
  [ ! -L "$_dest" ] || fail "$_dest is a symbolic link; refusing to overwrite." 2
  _dir=$(dirname "$_dest")
  install -d -m 0755 "$_dir"
  _tmp=$(mktemp "$_dir/.opscrew-crypt.XXXXXX")
  printf '%s' "$_b64" | base64 -d > "$_tmp" || { rm -f "$_tmp"; fail "Could not decode payload for $_dest." 2; }
  _got=$(sha256sum "$_tmp" | cut -d ' ' -f 1)
  if [ "$_got" != "$_exp_sha" ]; then
    rm -f "$_tmp"
    fail "SHA-256 mismatch while installing $_dest." 2
  fi
  chmod "$_mode" "$_tmp"
  chown 0:0 "$_tmp" 2>/dev/null || true
  mv -f "$_tmp" "$_dest"
}

# 2. Swap handling (FR-8113, C12).
_unsafe_swaps=''
for _sw in $(swapon --show=NAME --noheadings 2>/dev/null || true); do
  if ! swap_is_safe "$_sw"; then
    _unsafe_swaps="\${_unsafe_swaps:+$_unsafe_swaps }$_sw"
  fi
done
if [ -n "$_unsafe_swaps" ]; then
  if [ "$SERVER_KIND" = "created" ]; then
    for _sw in $_unsafe_swaps; do
      swapoff "$_sw" || fail "Could not turn off swap device $_sw, so OpsCrew changed nothing."
      if [ -f /etc/fstab ]; then
        _ftmp=$(mktemp /etc/.fstab.opscrew.XXXXXX)
        _sw_real=$(readlink -f "$_sw" 2>/dev/null || echo "$_sw")
        _sw_uuid=$(blkid -s UUID -o value "$_sw" 2>/dev/null || true)
        _sw_partuuid=$(blkid -s PARTUUID -o value "$_sw" 2>/dev/null || true)
        _sw_label=$(blkid -s LABEL -o value "$_sw" 2>/dev/null || true)
        awk -v sw="$_sw" -v swr="$_sw_real" -v u="$_sw_uuid" -v pu="$_sw_partuuid" -v lb="$_sw_label" '$1 !~ /^#/ && ($1 == sw || $1 == swr || ($3 == "swap" && ((u != "" && $1 == ("UUID=" u)) || (pu != "" && $1 == ("PARTUUID=" pu)) || (lb != "" && $1 == ("LABEL=" lb))))) { print "# opscrew-crypt: " $0; next } { print }' /etc/fstab > "$_ftmp"
        chmod 0644 "$_ftmp"
        mv -f "$_ftmp" /etc/fstab
      fi
    done
  elif [ "$UNENCRYPTED_SWAP" != "accepted" ]; then
    _KEY=''
    fail "Unencrypted swap is active on $_unsafe_swaps, so OpsCrew changed nothing. Turn it off or set unencryptedSwap: accepted in the plan."
  fi
fi

# 3. Backing preparation (file or volume) — never reformat (SC-8104).
attached_loop=''
if [ "$BACKING" = "file" ]; then
  install -d -m 0700 "${CRYPT_FILE_DIR}"
  chmod 0700 "${CRYPT_FILE_DIR}"
  if [ ! -e "$TARGET" ]; then
    _avail=$(df -P -B1 "${CRYPT_FILE_DIR}" | awk 'NR == 2 { print $4 }')
    case "$_avail" in ''|*[!0-9]*) _KEY=''; fail "OpsCrew could not read free space under ${CRYPT_FILE_DIR}, so it changed nothing." ;; esac
    _need=$((SIZE_BYTES + FILE_SLACK_BYTES))
    if [ "$_avail" -lt "$_need" ]; then
      _KEY=''
      fail "${CRYPT_FILE_DIR} has $_avail bytes free, which is less than the container size plus 2 GiB ($_need bytes), so OpsCrew changed nothing."
    fi
    if ! fallocate -l "$SIZE_BYTES" "$TARGET"; then
      rm -f "$TARGET"
      _KEY=''
      fail "fallocate failed for $TARGET (no sparse fallback is used), so OpsCrew changed nothing."
    fi
    chmod 0600 "$TARGET"
  else
    [ -f "$TARGET" ] && [ ! -L "$TARGET" ] || { _KEY=''; fail "$TARGET is not a regular file, so OpsCrew changed nothing."; }
    _cur=$(stat -c %s "$TARGET")
    if [ "$_cur" -lt "$SIZE_BYTES" ]; then
      _delta=$((SIZE_BYTES - _cur))
      _avail=$(df -P -B1 "${CRYPT_FILE_DIR}" | awk 'NR == 2 { print $4 }')
      _need=$((_delta + FILE_SLACK_BYTES))
      if [ "$_avail" -lt "$_need" ]; then
        _KEY=''
        fail "${CRYPT_FILE_DIR} has $_avail bytes free, not enough to grow $TARGET by $_delta bytes plus 2 GiB, so OpsCrew changed nothing."
      fi
      fallocate -l "$SIZE_BYTES" "$TARGET" || { _KEY=''; fail "fallocate failed while growing $TARGET."; }
    elif [ $((_cur - SIZE_BYTES)) -gt "$GIB" ]; then
      _KEY=''
      fail "$TARGET is $_cur bytes, larger than the planned $SIZE_BYTES bytes (shrinking is refused), so OpsCrew changed nothing."
    fi
    chmod 0600 "$TARGET"
  fi
  dev=$(losetup -j "$TARGET" 2>/dev/null | awk -F: 'NR==1{print $1}')
  if [ -z "$dev" ]; then
    dev=$(losetup --find --show --nooverlap "$TARGET") || { _KEY=''; fail "losetup could not attach $TARGET."; }
    attached_loop="$dev"
  else
    # The file may have grown in this run, or in one that stopped before this line.
    losetup -c "$dev" || { _KEY=''; fail "losetup -c could not resize loop device $dev."; }
  fi
else
  [ -e "$TARGET" ] || { _KEY=''; fail "The volume's disk $TARGET is not on the server, so OpsCrew changed nothing."; }
  dev=$(readlink -f "$TARGET")
  _tree=$(lsblk -nrpo NAME,TYPE,MOUNTPOINT "$dev" 2>/dev/null) || { _KEY=''; fail "$TARGET ($dev) is not a disk lsblk can read, so OpsCrew changed nothing."; }
  if printf '%s\\n' "$_tree" | awk '$3 == "/" { r = 1 } END { exit !r }'; then
    _KEY=''
    fail "$TARGET ($dev) holds the server's root file system. OpsCrew never touches the root disk."
  fi
  _dtype=$(printf '%s\\n' "$_tree" | awk 'NR == 1 { print $2 }')
  [ "$_dtype" = disk ] || { _KEY=''; fail "$TARGET ($dev) is a $_dtype, not a whole disk, so OpsCrew changed nothing."; }
  _others=$(printf '%s\\n' "$_tree" | awk -v m="$MAPPER" 'NR > 1 && $1 != m && $1 != ("/dev/mapper/" m) { printf "%s%s", s, $1; s = ", " }')
  [ -z "$_others" ] || { _KEY=''; fail "$TARGET ($dev) has partitions or other devices on it ($_others), so OpsCrew changed nothing."; }
  _dbytes=$(disk_bytes "$dev")
  [ -n "$_dbytes" ] || { _KEY=''; fail "OpsCrew could not read the size of $TARGET ($dev), so it changed nothing."; }
  planned_size "$_dbytes" || { _KEY=''; fail "$TARGET ($dev) is $_dbytes bytes, not the planned $SIZE_BYTES bytes, so OpsCrew changed nothing."; }
fi

cleanup_loop() {
  [ -z "$attached_loop" ] || losetup -d "$attached_loop" 2>/dev/null || true
}

# 4. Never reformat: blkid -p exit 2 formats LUKS2; existing must be LUKS2.
probe "$dev"
case "$probe_rc" in
  2)
    if ! printf '%s\\n' "$_KEY" | cryptsetup luksFormat --type luks2 --pbkdf argon2id --pbkdf-memory ${CRYPT_PBKDF_MEMORY_KB} --batch-mode --key-file=- "$dev"; then
      _KEY=''
      cleanup_loop
      fail "cryptsetup luksFormat failed on $TARGET ($dev)."
    fi
    probe "$dev"
    [ "$probe_rc" = 0 ] && [ "$(tag TYPE)" = crypto_LUKS ] || { _KEY=''; cleanup_loop; fail "blkid did not find LUKS2 after formatting $TARGET ($dev)."; }
    ;;
  0)
    _pt=$(tag PTTYPE)
    _ft=$(tag TYPE)
    [ -z "$_pt" ] || { _KEY=''; cleanup_loop; fail "$TARGET ($dev) holds a $_pt partition table, so OpsCrew changed nothing: it formats only an empty device."; }
    [ "$_ft" = crypto_LUKS ] || { _KEY=''; cleanup_loop; fail "$TARGET ($dev) holds a \${_ft:-unknown} file system, so OpsCrew changed nothing: it formats only an empty device."; }
    cryptsetup isLuks --type luks2 "$dev" || { _KEY=''; cleanup_loop; fail "$TARGET ($dev) is not a LUKS2 container, so OpsCrew changed nothing."; }
    ;;
  *)
    _KEY=''
    cleanup_loop
    fail "blkid could not tell what is on $TARGET ($dev) (exit code $probe_rc), so OpsCrew changed nothing."
    ;;
esac

# 5. Open LUKS2 container, create ext4 only on empty mapper, immutable mount point, mount nodev,nosuid, check/write marker.
opened_now=no
if [ ! -e "$MAPPER_DEV" ]; then
  if ! printf '%s\\n' "$_KEY" | cryptsetup open --type luks2 --key-file=- "$dev" "$MAPPER"; then
    _KEY=''
    cleanup_loop
    fail "Could not open LUKS2 container $TARGET ($dev): wrong key or another LUKS container, so OpsCrew changed nothing."
  fi
  opened_now=yes
fi

fresh_fs=no
probe "$MAPPER_DEV"
case "$probe_rc" in
  2)
    mkfs.ext4 -q -L "${CRYPT_FS_LABEL}" "$MAPPER_DEV" </dev/null || { _KEY=''; [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true; cleanup_loop; fail "mkfs.ext4 failed on $MAPPER_DEV."; }
    fresh_fs=yes
    ;;
  0)
    _mft=$(tag TYPE)
    _mlbl=$(tag LABEL)
    if [ "$_mft" != ext4 ] || [ "$_mlbl" != "${CRYPT_FS_LABEL}" ]; then
      _KEY=''
      [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true
      cleanup_loop
      fail "LUKS2 container $TARGET holds \${_mft:-unknown} labelled \\"$_mlbl\\", not ext4 labelled ${CRYPT_FS_LABEL}, so OpsCrew changed nothing."
    fi
    ;;
  *)
    _KEY=''
    [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true
    cleanup_loop
    fail "blkid could not read inside $MAPPER_DEV (exit code $probe_rc), so OpsCrew changed nothing."
    ;;
esac

if ! mountpoint -q "$MOUNT_POINT"; then
  install -d -m 0755 "$MOUNT_POINT"
  # The hold of the data's move is there too, for a deploy that finds the volume locked.
  [ -z "$(find "$MOUNT_POINT" -mindepth 1 ! -path "$MOUNT_POINT/snapshots" ! -path "$MOUNT_POINT/snapshots/.held" ! -path "$MOUNT_POINT/snapshots/.held.new" | head -n 1)" ] || { _KEY=''; [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true; cleanup_loop; fail "$MOUNT_POINT already holds files on the root disk, so OpsCrew changed nothing."; }
  chattr +i "$MOUNT_POINT" || { _KEY=''; [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true; cleanup_loop; fail "OpsCrew could not make the empty folder $MOUNT_POINT immutable (chattr +i), so it did not mount the encrypted container. Check that the root file system supports file attributes (ext4 and xfs do), then run the command again."; }
  mount -o ${CRYPT_MOUNT_OPTIONS} "$MAPPER_DEV" "$MOUNT_POINT" || { _KEY=''; [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true; cleanup_loop; fail "Could not mount $MAPPER_DEV at $MOUNT_POINT."; }
  mountpoint -q "$MOUNT_POINT" || { _KEY=''; [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true; cleanup_loop; fail "$MOUNT_POINT is not mounted after mount."; }
fi

if [ -e "$MOUNT_POINT/${CRYPT_MARKER_FILE}" ]; then
  _found=$(head -c 256 "$MOUNT_POINT/${CRYPT_MARKER_FILE}" | head -n 1)
  if [ "$_found" != "$MARKER" ]; then
    _KEY=''
    umount "$MOUNT_POINT" 2>/dev/null || true
    [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true
    cleanup_loop
    fail "$MOUNT_POINT is marked \\"$_found\\", not \\"$MARKER\\": it belongs to another app, so OpsCrew changed nothing."
  fi
elif [ "$fresh_fs" = yes ]; then
  printf '%s\\n' "$MARKER" > "$MOUNT_POINT/${CRYPT_MARKER_FILE}"
  chmod 0644 "$MOUNT_POINT/${CRYPT_MARKER_FILE}"
else
  _KEY=''
  umount "$MOUNT_POINT" 2>/dev/null || true
  [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true
  cleanup_loop
  fail "The LUKS2 container at $TARGET has no OpsCrew marker (${CRYPT_MARKER_FILE}), so OpsCrew refuses to use it."
fi

# 6. Online growth when backing grew beyond mapper or filesystem.
_dev_b=$(disk_bytes "$dev")
_map_b=$(disk_bytes "$MAPPER_DEV")
if [ -n "$_dev_b" ] && [ -n "$_map_b" ] && [ $((_dev_b - _map_b)) -gt "$SLACK" ]; then
  printf '%s\\n' "$_KEY" | cryptsetup resize --key-file=- "$MAPPER" || { _KEY=''; fail "cryptsetup resize failed on $MAPPER."; }
  _map_b=$(disk_bytes "$MAPPER_DEV")
fi
_KEY=''
_fs_b=$(fs_bytes "$MAPPER_DEV")
if [ -n "$_map_b" ] && [ -n "$_fs_b" ] && [ $((_map_b - _fs_b)) -gt "$SLACK" ]; then
  resize2fs "$MAPPER_DEV" || fail "resize2fs failed on $MAPPER_DEV."
fi

# 7. Subdirectories owned by deploy user and .snapshots symlink.
for _d in ${CRYPT_SUBDIRS.join(" ")}; do
  install -d -m 0755 "$MOUNT_POINT/$_d"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$MOUNT_POINT/$_d" 2>/dev/null || true
done
[ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] || fail "$APP_DIR does not exist on the server."
if [ -L "$SNAP_LINK" ]; then
  [ "$(readlink "$SNAP_LINK")" = "$MOUNT_POINT/snapshots" ] || fail "$SNAP_LINK points to $(readlink "$SNAP_LINK"), not $MOUNT_POINT/snapshots."
elif [ -d "$SNAP_LINK" ]; then
  # Snapshots from before encryption stay where they are: the data's move brings them in and links.
  if ! holds_files "$SNAP_LINK"; then
    find "$SNAP_LINK" -depth -type d -exec rmdir {} + || fail "$SNAP_LINK holds something that is neither a snapshot nor a folder, so OpsCrew left it as it is."
    ln -s "$MOUNT_POINT/snapshots" "$SNAP_LINK"
  fi
elif [ ! -e "$SNAP_LINK" ]; then
  ln -s "$MOUNT_POINT/snapshots" "$SNAP_LINK"
else
  fail "$SNAP_LINK exists and is not a directory or symlink."
fi

# 8. Install scripts, unit (never enabled), tmpfiles, config, visudo-checked sudoers, unlock.log & unlocked marker.
write_b64_checked "$_P_UNLOCK" "$UNLOCK_PATH" 0755 "$UNLOCK_SHA"
write_b64_checked "$_P_HEADER" "$HEADER_PATH" 0755 "$HEADER_SHA"
write_b64_checked "$_P_UNIT" "$UNIT_PATH" 0644 "$UNIT_SHA"
install -d -m 0700 "${CRYPT_CONFIG_DIR}"
write_b64_checked "$_P_CONFIG" "$CONFIG_PATH" 0600 "$CONFIG_SHA"
write_b64_checked "$_P_TMPFILES" "$TMPFILES_PATH" 0644 "$TMPFILES_SHA"
if command -v systemd-tmpfiles >/dev/null 2>&1; then
  systemd-tmpfiles --create "$TMPFILES_PATH" >/dev/null 2>&1 || true
fi
install -d -m 0755 "${UNLOCKED_DIR}"

_sdir=$(dirname "$SUDOERS_PATH")
install -d -m 0750 "$_sdir"
_stmp=$(mktemp "$_sdir/.opscrew-crypt-sudoers.XXXXXX")
printf '%s' "$_P_SUDOERS" | base64 -d > "$_stmp" || { rm -f "$_stmp"; fail "Could not decode sudoers payload." 2; }
if [ "$(sha256sum "$_stmp" | cut -d ' ' -f 1)" != "$SUDOERS_SHA" ]; then
  rm -f "$_stmp"
  fail "SHA-256 mismatch while installing $SUDOERS_PATH." 2
fi
if is_sudo_rs; then
  # The same rules without sudo's I/O logging settings, which sudo-rs has no logging for and refuses.
  _rules=$(grep -v '^Defaults!' "$_stmp" || true)
  printf '%s\\n' "$_rules" > "$_stmp" || { rm -f "$_stmp"; fail "Could not write $_stmp." 2; }
  if [ "$(sha256sum "$_stmp" | cut -d ' ' -f 1)" != "$SUDOERS_RS_SHA" ]; then
    rm -f "$_stmp"
    fail "SHA-256 mismatch while installing $SUDOERS_PATH." 2
  fi
fi
chmod 0440 "$_stmp"
chown 0:0 "$_stmp" 2>/dev/null || true
if ! visudo -cf "$_stmp" >/dev/null 2>&1; then
  rm -f "$_stmp"
  fail "visudo -cf rejected the sudoers rule for $APP, so it was not installed."
fi
mv -f "$_stmp" "$SUDOERS_PATH"

[ ! -L "$APP_DIR/.crypt" ] || fail "$APP_DIR/.crypt is a symbolic link; refusing to write there." 2
install -d -m 0755 "$APP_DIR/.crypt"
[ ! -L "$LOG_FILE" ] || fail "$LOG_FILE is a symbolic link; refusing to write there." 2
[ -f "$LOG_FILE" ] || (umask 022 && : > "$LOG_FILE")
if [ ! -f "$UNLOCKED_FILE" ]; then
  (umask 022 && printf '%s user\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$UNLOCKED_FILE")
fi
systemctl daemon-reload

# 9. Emit base64 LUKS2 header backup between markers, removing the tmpfs file immediately.
mkdir -p "${CRYPT_RUN_DIR}"
_htmp=$(umask 077 && mktemp -d "${CRYPT_RUN_DIR}/crypt-header.XXXXXX")
trap 'rm -rf "$_htmp"' EXIT HUP INT TERM
cryptsetup luksHeaderBackup --header-backup-file "$_htmp/header.img" "$dev" >/dev/null || fail "cryptsetup luksHeaderBackup failed on $TARGET."
echo '${CRYPT_HEADER_BEGIN}'
base64 "$_htmp/header.img"
echo '${CRYPT_HEADER_END}'
rm -rf "$_htmp"
trap - EXIT HUP INT TERM`;

  return {
    check: buildScript(
      "data-crypt.check",
      scriptParams,
      `check() {\n${verifyBody}\n}\nif check; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    preApply: buildScript(
      "data-crypt.packages",
      {},
      `if ! command -v cryptsetup >/dev/null 2>&1 || ! command -v sudo >/dev/null 2>&1 || ! command -v mkfs.ext4 >/dev/null 2>&1 || ! command -v chattr >/dev/null 2>&1 || ! command -v losetup >/dev/null 2>&1 || ! command -v fallocate >/dev/null 2>&1 || ! command -v mountpoint >/dev/null 2>&1 || ! command -v blkid >/dev/null 2>&1; then
${APT_FUNCTIONS}
apt_install cryptsetup sudo e2fsprogs util-linux
fi`,
    ),
    apply: buildScript("data-crypt.apply", scriptParams, applyBody),
    verify: buildScript(
      "data-crypt.verify",
      scriptParams,
      `${FAIL_FN}check() {\n${verifyBody}\n}\ncheck || fail "The encrypted container at ${p.mountPoint} is not mounted, marked, sized and configured as planned." 5`,
    ),
    secrets: { names: ["cryptDataKey"], required: true },
    payload: `${payload}\n`,
    doing: `setting up the encrypted data container for ${p.app}`,
    timeoutMs: 30 * 60_000,
  };
}

// ---------------------------------------------------------------------------
// Key rotation (feature 081, T8117; Plan design 3, 10; FR-8122):
// add (luksAddKey via fd 3/4 + open --test-passphrase) -> save stores ->
// kill (luksKillSlot of old slot + update keyId in config + fresh header backup).
// The app keeps running throughout; keys travel only on stdin, never in plans,
// argv, environment variables, files or logs.
// ---------------------------------------------------------------------------

/** Required disclosure in every `rotate data-key` plan (T8117 Accept, FR-8122). */
export const CRYPT_ROTATE_BACKUP_NOTE =
  "backups and provider snapshots made before this rotation still open with the old key; the volume key itself doesn't change";

/** Target backing for a LUKS2 key rotation operation (never contains any key material). */
export const CryptRotateTargetSchema = z.union([
  z
    .strictObject({
      app: CryptAppNameSchema,
      backing: z.literal("file"),
      filePath: CryptFilePathSchema.optional(),
    })
    .refine((i) => i.filePath === undefined || i.filePath === cryptFilePath(i.app), {
      message: "filePath must match /srv/opscrew-crypt/<app>.luks",
      path: ["filePath"],
    }),
  z.strictObject({
    app: CryptAppNameSchema,
    backing: z.literal("volume"),
    devicePath: CryptDevicePathSchema,
  }),
]);
export type CryptRotateTarget = z.input<typeof CryptRotateTargetSchema>;

/** Plan input for {@link planCryptDataKeyRotate} (holds only 12-hex key ids, never keys). */
export const CryptRotatePlanInputSchema = z.strictObject({
  target: CryptRotateTargetSchema,
  oldKeyId: CryptKeyIdSchema,
  newKeyId: CryptKeyIdSchema,
  stage: z.enum(["rotate", "finish"]),
  activeSlots: z.array(z.int().nonnegative()).max(32),
});
export type CryptRotatePlanInput = z.input<typeof CryptRotatePlanInputSchema>;

/** Hash-bound plan for rotating an encrypted environment's LUKS2 data key. */
export const CryptRotatePlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  app: CryptAppNameSchema,
  backing: z.enum(["file", "volume"]),
  target: z.string().min(1),
  oldKeyId: CryptKeyIdSchema,
  newKeyId: CryptKeyIdSchema,
  stage: z.enum(["rotate", "finish"]),
  activeSlots: z.array(z.int().nonnegative()),
  backupNote: z.string().min(1),
  summary: z.string().min(1),
});
export type CryptRotatePlan = z.infer<typeof CryptRotatePlanSchema>;

function resolveRotateTarget(raw: CryptRotateTarget): {
  app: string;
  backing: "file" | "volume";
  target: string;
} {
  const parsed = CryptRotateTargetSchema.parse(raw);
  return {
    app: parsed.app,
    backing: parsed.backing,
    target:
      parsed.backing === "file"
        ? (parsed.filePath ?? cryptFilePath(parsed.app))
        : parsed.devicePath,
  };
}

function assertValidDataKey(key: string, label: string): void {
  if (!CRYPT_DATA_KEY_RE.test(key) || Buffer.from(key, "base64").length !== 32) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${label} must be 32 random bytes encoded as one line of base64 (44 characters).`,
    );
  }
}

/** Deterministic SHA-256 hash of a {@link CryptRotatePlan}. */
export function cryptRotatePlanHash(plan: CryptRotatePlan): string {
  return sha256Hex(canonicalJson(CryptRotatePlanSchema.parse(plan)));
}

/** Plans a LUKS2 key rotation (or finishes an interrupted two-slot rotation) without key values. */
export function planCryptDataKeyRotate(raw: CryptRotatePlanInput): {
  plan: CryptRotatePlan;
  planHash: string;
} {
  const input = CryptRotatePlanInputSchema.parse(raw);
  const { app, backing, target } = resolveRotateTarget(input.target);
  const slots = [...input.activeSlots].sort((a, b) => a - b);
  const steps =
    input.stage === "finish"
      ? [
          `Finish rotating the data encryption key for "${app}" (${backing} ${target}; active LUKS2 slots: ${slots.join(", ")}):`,
          `1. Keep the key already stored in your SOPS recovery copy and GitHub environment (key id ${input.newKeyId}).`,
          "2. Remove the other LUKS2 key slot (luksKillSlot) while the app keeps running.",
          "3. Write a fresh LUKS2 header backup locally (and off-site at the next snapshot).",
          `Note: ${CRYPT_ROTATE_BACKUP_NOTE}.`,
        ]
      : [
          `Rotate the data encryption key for "${app}" (${backing} ${target}; ${input.oldKeyId} -> ${input.newKeyId}):`,
          "1. Add the new key to a free LUKS2 slot (luksAddKey) and verify it (open --test-passphrase); the app keeps running.",
          "2. Save the new key to your SOPS recovery copy and GitHub environment.",
          "3. Remove the old LUKS2 key slot (luksKillSlot) and write a fresh LUKS2 header backup locally (and off-site at the next snapshot).",
          `Note: ${CRYPT_ROTATE_BACKUP_NOTE}.`,
        ];
  const plan = CryptRotatePlanSchema.parse({
    schemaVersion: 1,
    app,
    backing,
    target,
    oldKeyId: input.oldKeyId,
    newKeyId: input.newKeyId,
    stage: input.stage,
    activeSlots: slots,
    backupNote: CRYPT_ROTATE_BACKUP_NOTE,
    summary: steps.join("\n"),
  });
  return { plan, planHash: cryptRotatePlanHash(plan) };
}

/**
 * Shared POSIX `sh` helpers for rotation scripts: attaches a loop only if not already attached
 * (never disturbing the mounted container or running app) and parses active LUKS2 keyslots from
 * `cryptsetup luksDump`.
 */
const ROTATE_HELPERS = `fail() { echo "opscrew: $1" >&2; exit "\${2:-1}"; }

attached_loop=''
cleanup_loop() {
  if [ -n "$attached_loop" ]; then
    losetup -d "$attached_loop" 2>/dev/null || true
    attached_loop=''
  fi
}

resolve_dev() {
  if [ "$BACKING" = file ]; then
    [ -f "$TARGET" ] || fail "Encrypted backing file $TARGET does not exist."
    dev=$(losetup -j "$TARGET" -O NAME --noheadings 2>/dev/null | head -n 1 || true)
    if [ -z "$dev" ]; then
      dev=$(losetup --find --show --nooverlap "$TARGET") || fail "Could not attach a loop device to $TARGET."
      attached_loop="$dev"
    fi
  else
    [ -b "$TARGET" ] || fail "Encrypted volume device $TARGET is not attached."
    dev="$TARGET"
  fi
  cryptsetup isLuks --type luks2 "$dev" || { cleanup_loop; fail "$TARGET ($dev) is not a LUKS2 container."; }
}

list_luks_slots() {
  cryptsetup luksDump "$1" 2>/dev/null | awk '
    /^Keyslots:/ { in_ks = 1; next }
    /^[^[:space:]]/ { in_ks = 0 }
    in_ks && /^[[:space:]]+[0-9]+:[[:space:]]+luks2/ {
      gsub(/[^0-9]/, "", $1)
      print $1
    }
  '
}`;

/**
 * Renders the read-only `test` script for LUKS2 key rotation: reads one base64 key on stdin,
 * inspects active keyslots, tests whether the key opens the container and which slot it matches.
 */
export function renderCryptRotateTestScript(input: CryptRotateTarget): string {
  const { app, backing, target } = resolveRotateTarget(input);
  return buildScript(
    "data-crypt.rotate.test",
    { APP: app, BACKING: backing, TARGET: target },
    `${ROTATE_HELPERS}
_KEY=''
IFS= read -r _KEY || true
[ -n "$_KEY" ] || fail "Missing encryption key on standard input." 2
trap '_KEY=""; cleanup_loop' EXIT HUP INT TERM

resolve_dev
_slots=$(list_luks_slots "$dev" | tr '\\n' ',' | sed 's/,$//')
echo "slots=$_slots"

_opens=no
if printf '%s\\n' "$_KEY" | cryptsetup open --test-passphrase --key-file=- "$dev" >/dev/null 2>&1; then
  _opens=yes
fi
echo "opens=$_opens"

_matched=''
if [ "$_opens" = yes ]; then
  for _s in $(list_luks_slots "$dev"); do
    if printf '%s\\n' "$_KEY" | cryptsetup open --test-passphrase --key-slot "$_s" --key-file=- "$dev" >/dev/null 2>&1; then
      _matched="$_s"
      break
    fi
  done
fi
echo "matched_slot=$_matched"
_KEY=''
cleanup_loop
trap - EXIT HUP INT TERM`,
  );
}

/**
 * Renders the `add` script for LUKS2 key rotation: reads old key (line 1) and new key (line 2)
 * from stdin, adds the new key via file descriptors (`/dev/fd/3`, `/dev/fd/4`) without touching
 * disk/argv/env, verifies with `open --test-passphrase`, and reports `old_slot` and `new_slot`.
 * Never stops the app or unmounts the container.
 */
export function renderCryptRotateAddScript(input: CryptRotateTarget): string {
  const { app, backing, target } = resolveRotateTarget(input);
  return buildScript(
    "data-crypt.rotate.add",
    { APP: app, BACKING: backing, TARGET: target },
    `${ROTATE_HELPERS}
_OLD=''
_NEW=''
IFS= read -r _OLD || true
IFS= read -r _NEW || true
[ -n "$_OLD" ] && [ -n "$_NEW" ] || fail "Missing old or new encryption key on standard input." 2
trap '_OLD=""; _NEW=""; cleanup_loop' EXIT HUP INT TERM

resolve_dev

if ! printf '%s\\n' "$_OLD" | {
  printf '%s\\n' "$_NEW" | {
    cryptsetup luksAddKey --pbkdf argon2id --pbkdf-memory ${CRYPT_PBKDF_MEMORY_KB} --batch-mode --key-file=/dev/fd/3 "$dev" /dev/fd/4 4<&0 </dev/null
  }
} 3<&0; then
  _OLD='' _NEW=''
  cleanup_loop
  fail "cryptsetup luksAddKey failed on $TARGET ($dev)."
fi

if ! printf '%s\\n' "$_NEW" | cryptsetup open --test-passphrase --key-file=- "$dev" >/dev/null 2>&1; then
  _OLD='' _NEW=''
  cleanup_loop
  fail "The new key did not pass cryptsetup open --test-passphrase on $TARGET ($dev)."
fi

_old_slot=''
_new_slot=''
_all_slots=''
for _s in $(list_luks_slots "$dev"); do
  _all_slots="\${_all_slots:+$_all_slots,}$_s"
  if [ -z "$_old_slot" ] && printf '%s\\n' "$_OLD" | cryptsetup open --test-passphrase --key-slot "$_s" --key-file=- "$dev" >/dev/null 2>&1; then
    _old_slot="$_s"
  elif [ -z "$_new_slot" ] && printf '%s\\n' "$_NEW" | cryptsetup open --test-passphrase --key-slot "$_s" --key-file=- "$dev" >/dev/null 2>&1; then
    _new_slot="$_s"
  fi
done
_OLD='' _NEW=''

[ -n "$_old_slot" ] && [ -n "$_new_slot" ] || { cleanup_loop; fail "Could not identify old and new LUKS2 keyslots after luksAddKey."; }
echo "slots=$_all_slots"
echo "old_slot=$_old_slot"
echo "new_slot=$_new_slot"
cleanup_loop
trap - EXIT HUP INT TERM`,
  );
}

/**
 * Renders the `kill` script for LUKS2 key rotation: reads the surviving key on stdin, verifies it
 * opens the container and does NOT belong to `killSlot`, removes `killSlot` via `luksKillSlot`,
 * re-verifies the surviving key, updates `keyId` in `/etc/opscrew/crypt/<app>.conf`, and emits a
 * base64 LUKS2 header backup between markers. Never stops the app.
 */
export function renderCryptRotateKillScript(
  input: CryptRotateTarget & { killSlot: number; newKeyId: string },
): string {
  const { killSlot: rawKillSlot, newKeyId: rawNewKeyId, ...targetInput } = input;
  const { app, backing, target } = resolveRotateTarget(targetInput);
  const killSlot = z.int().nonnegative().max(31).parse(rawKillSlot);
  const newKeyId = CryptKeyIdSchema.parse(rawNewKeyId);
  const configPath = cryptConfigPath(app);
  return buildScript(
    "data-crypt.rotate.kill",
    {
      APP: app,
      BACKING: backing,
      TARGET: target,
      KILL_SLOT: String(killSlot),
      NEW_KEY_ID: newKeyId,
      CONFIG_PATH: configPath,
    },
    `${ROTATE_HELPERS}
_KEY=''
IFS= read -r _KEY || true
[ -n "$_KEY" ] || fail "Missing surviving encryption key on standard input." 2
trap '_KEY=""; cleanup_loop' EXIT HUP INT TERM

resolve_dev

if ! printf '%s\\n' "$_KEY" | cryptsetup open --test-passphrase --key-file=- "$dev" >/dev/null 2>&1; then
  _KEY=''
  cleanup_loop
  fail "The surviving key does not open $TARGET ($dev), so OpsCrew kept slot $KILL_SLOT."
fi
if printf '%s\\n' "$_KEY" | cryptsetup open --test-passphrase --key-slot "$KILL_SLOT" --key-file=- "$dev" >/dev/null 2>&1; then
  _KEY=''
  cleanup_loop
  fail "Slot $KILL_SLOT belongs to the surviving key, so OpsCrew refused to kill it."
fi

if ! printf '%s\\n' "$_KEY" | cryptsetup luksKillSlot --batch-mode --key-file=- "$dev" "$KILL_SLOT"; then
  _KEY=''
  cleanup_loop
  fail "cryptsetup luksKillSlot failed for slot $KILL_SLOT on $TARGET ($dev)."
fi

if ! printf '%s\\n' "$_KEY" | cryptsetup open --test-passphrase --key-file=- "$dev" >/dev/null 2>&1; then
  _KEY=''
  cleanup_loop
  fail "The surviving key failed verification after killing slot $KILL_SLOT on $TARGET ($dev)."
fi
_KEY=''

if [ -f "$CONFIG_PATH" ] && [ ! -L "$CONFIG_PATH" ]; then
  _ctmp=$(mktemp "$(dirname "$CONFIG_PATH")/.opscrew-crypt-conf.XXXXXX")
  sed "s/^keyId=.*/keyId=$NEW_KEY_ID/" "$CONFIG_PATH" > "$_ctmp"
  chmod 0600 "$_ctmp"
  chown 0:0 "$_ctmp" 2>/dev/null || true
  mv -f "$_ctmp" "$CONFIG_PATH"
fi

mkdir -p "${CRYPT_RUN_DIR}"
_htmp=$(umask 077 && mktemp -d "${CRYPT_RUN_DIR}/crypt-header.XXXXXX")
trap 'rm -rf "$_htmp"; cleanup_loop' EXIT HUP INT TERM
cryptsetup luksHeaderBackup --header-backup-file "$_htmp/header.img" "$dev" >/dev/null || fail "cryptsetup luksHeaderBackup failed on $TARGET."
echo '${CRYPT_HEADER_BEGIN}'
base64 "$_htmp/header.img"
echo '${CRYPT_HEADER_END}'
rm -rf "$_htmp"
echo "killed_slot=$KILL_SLOT"
cleanup_loop
trap - EXIT HUP INT TERM`,
  );
}

function parseSlotList(value: string | undefined): number[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .map(Number);
}

function parseKv(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const eq = raw.indexOf("=");
    if (eq > 0) map.set(raw.slice(0, eq).trim(), raw.slice(eq + 1).trim());
  }
  return map;
}

/** Result of {@link applyCryptRotateTest}. */
export interface CryptRotateTestResult {
  slots: number[];
  opens: boolean;
  matchedSlot: number | undefined;
}

/** Options for privileged LUKS2 key rotation helpers on a remote server. */
export interface CryptRotateExecOptions {
  /** Pinned image used when the login becomes root through Docker (ADR 0022). */
  rootImage?: string;
}

/** Tests a candidate LUKS2 key against the server container without writing the key anywhere. */
export async function applyCryptRotateTest(
  remote: RemoteExec,
  input: CryptRotateTarget,
  key: string,
  options: CryptRotateExecOptions = {},
): Promise<CryptRotateTestResult> {
  assertValidDataKey(key, "Encryption key");
  const script = renderCryptRotateTestScript(input);
  const res = await runAsRoot(remote, script, {
    input: `${key}\n`,
    rootImage: options.rootImage,
    timeoutMs: 120_000,
  });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not inspect LUKS2 keyslots (exit code ${res.exitCode}): ${res.stderr.trim() || "no output"}.`,
    );
  }
  const kv = parseKv(res.stdout);
  const matched = kv.get("matched_slot");
  return {
    slots: parseSlotList(kv.get("slots")),
    opens: kv.get("opens") === "yes",
    matchedSlot: matched !== undefined && /^\d+$/.test(matched) ? Number(matched) : undefined,
  };
}

/** Result of {@link applyCryptRotateAdd}. */
export interface CryptRotateAddResult {
  slots: number[];
  oldSlot: number;
  newSlot: number;
}

/** Adds `newKey` to a new LUKS2 slot using `oldKey`, both passed solely on stdin. */
export async function applyCryptRotateAdd(
  remote: RemoteExec,
  input: CryptRotateTarget,
  keys: { oldKey: string; newKey: string },
  options: CryptRotateExecOptions = {},
): Promise<CryptRotateAddResult> {
  assertValidDataKey(keys.oldKey, "Old encryption key");
  assertValidDataKey(keys.newKey, "New encryption key");
  const script = renderCryptRotateAddScript(input);
  const res = await runAsRoot(remote, script, {
    input: `${keys.oldKey}\n${keys.newKey}\n`,
    rootImage: options.rootImage,
    timeoutMs: 180_000,
  });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not add the new LUKS2 encryption key (exit code ${res.exitCode}): ${res.stderr.trim() || "no output"}.`,
    );
  }
  const kv = parseKv(res.stdout);
  const oldSlotRaw = kv.get("old_slot");
  const newSlotRaw = kv.get("new_slot");
  if (!oldSlotRaw || !/^\d+$/.test(oldSlotRaw) || !newSlotRaw || !/^\d+$/.test(newSlotRaw)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "LUKS2 key rotation did not report the old and new keyslot numbers.",
    );
  }
  return {
    slots: parseSlotList(kv.get("slots")),
    oldSlot: Number(oldSlotRaw),
    newSlot: Number(newSlotRaw),
  };
}

/** Result of {@link applyCryptRotateKill}. */
export interface CryptRotateKillResult {
  killedSlot: number;
  headerBackup: string;
}

/** Removes `killSlot` using `survivingKey` on stdin, updates `keyId`, and returns the header backup. */
export async function applyCryptRotateKill(
  remote: RemoteExec,
  input: CryptRotateTarget & { killSlot: number; newKeyId: string },
  survivingKey: string,
  options: CryptRotateExecOptions = {},
): Promise<CryptRotateKillResult> {
  assertValidDataKey(survivingKey, "Surviving encryption key");
  const script = renderCryptRotateKillScript(input);
  const res = await runAsRoot(remote, script, {
    input: `${survivingKey}\n`,
    rootImage: options.rootImage,
    timeoutMs: 180_000,
  });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not remove the old LUKS2 keyslot ${input.killSlot} (exit code ${res.exitCode}): ${res.stderr.trim() || "no output"}.`,
    );
  }
  const headerBackup = parseCryptHeaderBackup(res.stdout);
  if (headerBackup === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "LUKS2 keyslot removal succeeded but did not return a header backup.",
    );
  }
  return { killedSlot: input.killSlot, headerBackup };
}
