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
import { OpsCrewError, sha256Hex } from "@opscrew/core";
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
      `Prepares ${p.target} (${p.backing}, ${p.sizeGb} GB, key ${p.keyId}) with LUKS2 (argon2id 64 MiB), makes ${p.mountPoint} immutable while empty, mounts nodev,nosuid, writes/verifies ${CRYPT_MARKER_FILE}, installs ${UNLOCK_SCRIPT}, ${HEADER_SCRIPT}, ${cryptUnitName(p.app)}, config and visudo-checked sudoers rule, links .snapshots, and returns a base64 header backup.${swapNote}`,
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
    TMPFILES_SHA: p.tmpfilesSha256,
  };

  const verifyBody = `${SWAP_SAFE_FN}
file_sha() { sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1; }
mountpoint -q "$MOUNT_POINT" || return 1
[ -e "$MAPPER_DEV" ] || return 1
[ -f "$MOUNT_POINT/${CRYPT_MARKER_FILE}" ] || return 1
[ "$(head -c 256 "$MOUNT_POINT/${CRYPT_MARKER_FILE}" | head -n 1)" = "$MARKER" ] || return 1
[ -L "$SNAP_LINK" ] && [ "$(readlink "$SNAP_LINK")" = "$MOUNT_POINT/snapshots" ] || return 1
for _d in ${CRYPT_SUBDIRS.join(" ")}; do [ -d "$MOUNT_POINT/$_d" ] || return 1; done
[ "$(file_sha "$UNLOCK_PATH")" = "$UNLOCK_SHA" ] || return 1
[ "$(file_sha "$HEADER_PATH")" = "$HEADER_SHA" ] || return 1
[ "$(file_sha "$UNIT_PATH")" = "$UNIT_SHA" ] || return 1
[ "$(file_sha "$CONFIG_PATH")" = "$CONFIG_SHA" ] || return 1
[ "$(file_sha "$SUDOERS_PATH")" = "$SUDOERS_SHA" ] || return 1
[ "$(file_sha "$TMPFILES_PATH")" = "$TMPFILES_SHA" ] || return 1
if systemctl is-enabled --quiet "$UNIT_NAME" 2>/dev/null; then return 1; fi
if [ "$SERVER_KIND" = "created" ]; then
  _bad_sw=0
  for _sw in $(swapon --show=NAME --noheadings 2>/dev/null || true); do
    if ! swap_is_safe "$_sw"; then _bad_sw=1; fi
  done
  [ "$_bad_sw" -eq 0 ] || return 1
fi
if [ "$BACKING" = "file" ]; then
  [ -f "$TARGET" ] || return 1
  _fsize=$(stat -c %s "$TARGET" 2>/dev/null || echo 0)
  [ "$_fsize" -ge "$SIZE_BYTES" ] || return 1
fi
_mbytes=$(lsblk -bdnro SIZE "$MAPPER_DEV" 2>/dev/null || true)
_fsbytes=$(dumpe2fs -h "$MAPPER_DEV" 2>/dev/null | awk -F: '/^Block count:/ { c = $2 } /^Block size:/ { s = $2 } END { if (c > 0 && s > 0) printf "%.0f\\n", c * s }')
[ -n "$_mbytes" ] && [ -n "$_fsbytes" ] || return 1
[ $((_mbytes - _fsbytes)) -le "$SLACK" ]`;

  const applyBody = `${FAIL_FN}${SWAP_SAFE_FN}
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
        awk -v sw="$_sw" '$1 !~ /^#/ && ($1 == sw || $3 == "swap") { print "# opscrew-crypt: " $0; next } { print }' /etc/fstab > "$_ftmp"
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
grew_backing=no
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
      grew_backing=yes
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
  elif [ "$grew_backing" = yes ]; then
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
  [ -z "$(ls -A "$MOUNT_POINT")" ] || { _KEY=''; [ "$opened_now" = no ] || cryptsetup close "$MAPPER" 2>/dev/null || true; cleanup_loop; fail "$MOUNT_POINT already holds files on the root disk, so OpsCrew changed nothing."; }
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
install -d -m 0755 "$APP_DIR"
if [ -L "$SNAP_LINK" ]; then
  [ "$(readlink "$SNAP_LINK")" = "$MOUNT_POINT/snapshots" ] || fail "$SNAP_LINK points to $(readlink "$SNAP_LINK"), not $MOUNT_POINT/snapshots."
elif [ -d "$SNAP_LINK" ]; then
  if [ -n "$(ls -A "$SNAP_LINK")" ]; then
    fail "$SNAP_LINK already holds snapshots on the root disk; move existing data with the encryption move plan before linking."
  fi
  rmdir "$SNAP_LINK"
  ln -s "$MOUNT_POINT/snapshots" "$SNAP_LINK"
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
chmod 0440 "$_stmp"
chown 0:0 "$_stmp" 2>/dev/null || true
if ! visudo -cf "$_stmp" >/dev/null 2>&1; then
  rm -f "$_stmp"
  fail "visudo -cf rejected the sudoers rule for $APP, so it was not installed."
fi
mv -f "$_stmp" "$SUDOERS_PATH"

install -d -m 0755 "$APP_DIR/.crypt"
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
