// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  ownerGuardLines,
  reloadEdgeCommand,
  type ServerAddonEdgeProxy,
  ServerAddonEdgeProxySchema,
} from "./addon-shell";
import {
  ADDONS_DIR,
  CLOUD_ADDONS_DIR,
  EDGE_DIR,
  HEADSCALE_HOST_PROJECT,
  MAX_COMPOSE_BYTES,
} from "./constants";
import { shellQuote } from "./shell";
import type { HostPlan, HostStep } from "./types";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, HostnameSchema } from "./types";

export { HEADSCALE_HOST_PROJECT };

/** Named Docker volume holding Headscale's SQLite database and Noise private key. */
export const HEADSCALE_HOST_VOLUME = `${HEADSCALE_HOST_PROJECT}_headscale_data`;

/** Prefix for proxy site file params stored inside a Headscale host step (never secrets). */
export const HEADSCALE_PROXY_PARAM_PREFIX = "proxy:";

/** Supported server edge proxies for Headscale site installation and reload. */
export const HeadscaleEdgeProxySchema = ServerAddonEdgeProxySchema;
export type HeadscaleEdgeProxy = ServerAddonEdgeProxy;

const HeadscaleVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/, {
  message: "must be a pinned semver version such as 0.29.8",
});

const ProxyFilenameSchema = z
  .string()
  .regex(/^opscrew-headscale\.(?:caddy|conf|vhost|map|vhconf)$/, {
    message: "must be an opscrew-headscale reverse proxy site file name",
  });

/** Directory holding Headscale's Compose file, config, policy, and upgrade backups on the server. */
export function headscaleHostDir(runAs: "root" | "login"): string {
  return `${runAs === "root" ? ADDONS_DIR : CLOUD_ADDONS_DIR}/headscale`;
}

export interface HeadscaleEnablePlanInput {
  composeYaml: string;
  configYaml: string;
  /** Initial least-privilege `policy.hujson` seeded ONLY if no policy file exists yet on host. */
  initialPolicyJson: string;
  proxy: HeadscaleEdgeProxy;
  proxyFiles: readonly { filename: string; content: string }[];
  hostname: string;
  version: string;
}

export interface HeadscaleDisablePlanInput {
  proxy: HeadscaleEdgeProxy;
  /** Default `true` (keep Docker volume, backups, policy, and `.version`). `false` destroys all data (`allowDestroy` required). */
  keepData?: boolean;
}

export interface PlanHeadscaleOptions {
  app: string;
  runAs: "root" | "login";
  enable?: HeadscaleEnablePlanInput;
  disable?: HeadscaleDisablePlanInput;
}

/**
 * Builds a deterministic, hash-bindable {@link HostPlan} to install, sequentially upgrade, or
 * remove OpsCrew's self-hosted Headscale coordinator add-on on a server. Contains zero secrets.
 */
export function planHeadscale(options: PlanHeadscaleOptions): HostPlan {
  const parsedApp = AppNameSchema.safeParse(options.app);
  if (!parsedApp.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The app name for Headscale host planning is not valid.",
    );
  }
  const { app, runAs, enable, disable } = options;
  if ((enable === undefined) === (disable === undefined)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Turn self-hosted Headscale either on or off, not both.",
    );
  }

  if (disable !== undefined) {
    const proxy = HeadscaleEdgeProxySchema.parse(disable.proxy);
    const keepData = disable.keepData !== false;
    const step: HostStep = {
      id: "headscale",
      title: keepData
        ? "Stop and remove self-hosted Headscale container and proxy route (keep data volume, backups, policy, and version marker)"
        : "Remove self-hosted Headscale container, proxy route, and ALL SQLite/Noise key data",
      state: "change",
      scope: "shared",
      params: {
        runAs,
        owner: app,
        remove: true,
        keepData,
        proxy,
      },
    };
    return {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "teardown",
      app,
      findings: [],
      steps: [step],
      ...(keepData ? {} : { deleteData: true }),
    };
  }

  const input = enable as HeadscaleEnablePlanInput;
  if (!HostnameSchema.safeParse(input.hostname).success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Headscale hostname: ${input.hostname}.`);
  }
  if (!HeadscaleVersionSchema.safeParse(input.version).success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid pinned Headscale version: ${input.version} (expected major.minor.patch such as 0.29.8).`,
    );
  }
  if (Buffer.byteLength(input.composeYaml, "utf8") > MAX_COMPOSE_BYTES) {
    throw new OpsCrewError("INVALID_INPUT", "The rendered Headscale Compose file is too large.");
  }
  if (Buffer.byteLength(input.configYaml, "utf8") > MAX_COMPOSE_BYTES) {
    throw new OpsCrewError("INVALID_INPUT", "The rendered Headscale config.yaml is too large.");
  }
  if (
    input.initialPolicyJson.trim() === "" ||
    Buffer.byteLength(input.initialPolicyJson, "utf8") > MAX_COMPOSE_BYTES
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The initial Headscale policy file must be non-empty and within the size limit.",
    );
  }
  const proxy = HeadscaleEdgeProxySchema.parse(input.proxy);
  if (input.proxyFiles.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Headscale host plan requires at least one edge proxy file.",
    );
  }

  const proxyParams: Record<string, string> = {};
  for (const file of input.proxyFiles) {
    const validName = ProxyFilenameSchema.safeParse(file.filename);
    if (!validName.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Invalid Headscale proxy file name: ${file.filename}.`,
      );
    }
    proxyParams[`${HEADSCALE_PROXY_PARAM_PREFIX}${file.filename}`] = file.content;
  }

  const step: HostStep = {
    id: "headscale",
    title: `Deploy self-hosted Headscale v${input.version} at https://${input.hostname}`,
    state: "change",
    scope: "shared",
    params: {
      runAs,
      owner: app,
      hostname: input.hostname,
      version: input.version,
      proxy,
      composeYaml: input.composeYaml,
      composeSha256: sha256Hex(input.composeYaml),
      configYaml: input.configYaml,
      configSha256: sha256Hex(input.configYaml),
      initialPolicyJson: input.initialPolicyJson,
      ...proxyParams,
    },
  };

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings: [],
    steps: [step],
  };
}

/**
 * POSIX shell function enforcing Headscale's official sequential minor-version upgrade rule on
 * the host itself (defense-in-depth alongside `plan.yaml` validation). Refuses downgrades,
 * skipped minor versions (`0.28 -> 0.30`), and major jumps.
 */
export const HEADSCALE_UPGRADE_GUARD_SH = `check_headscale_upgrade() {
  _from="$1"
  _to="$2"
  [ -z "$_from" ] && return 0
  [ "$_from" = "$_to" ] && return 0
  _old_ifs="$IFS"; IFS=.
  set -- $_from
  _f_maj="\${1:-}"; _f_min="\${2:-}"; _f_pat="\${3:-}"
  set -- $_to
  _t_maj="\${1:-}"; _t_min="\${2:-}"; _t_pat="\${3:-}"
  IFS="$_old_ifs"
  if [ -z "$_f_maj" ] || [ -z "$_f_min" ] || [ -z "$_f_pat" ] || [ -z "$_t_maj" ] || [ -z "$_t_min" ] || [ -z "$_t_pat" ]; then
    echo "Invalid Headscale version recorded on server ($_from -> $_to)." >&2
    return 1
  fi
  case "$_f_maj$_f_min$_f_pat$_t_maj$_t_min$_t_pat" in
    ''|*[!0-9]*)
      echo "Invalid Headscale version recorded on server ($_from -> $_to)." >&2
      return 1
      ;;
  esac
  if [ "$_t_maj" -lt "$_f_maj" ] || { [ "$_t_maj" -eq "$_f_maj" ] && [ "$_t_min" -lt "$_f_min" ]; } || { [ "$_t_maj" -eq "$_f_maj" ] && [ "$_t_min" -eq "$_f_min" ] && [ "$_t_pat" -lt "$_f_pat" ]; }; then
    echo "Refusing to downgrade Headscale from $_from to $_to: SQLite migrations are forward-only. Restore a pre-upgrade backup instead." >&2
    return 1
  fi
  if [ "$_t_maj" -gt "$_f_maj" ] || [ "$_t_min" -gt $((_f_min + 1)) ]; then
    echo "Refusing to skip minor Headscale versions ($_from -> $_to): upgrade sequentially to $_f_maj.$((_f_min + 1)).x first." >&2
    return 1
  fi
  return 0
}`;

/**
 * Generates check, apply, and verify shell scripts for the `"headscale"` host step.
 * Contains zero secrets; performs an automatic fail-closed `0600` pre-upgrade SQLite backup
 * whenever the pinned Headscale version advances.
 */
export function headscaleStepScripts(step: HostStep): {
  doing: string;
  timeoutMs: number;
  check: string;
  apply: string;
  verify: string;
} {
  const runAs: "root" | "login" = step.params.runAs === "login" ? "login" : "root";
  const owner = AppNameSchema.parse(step.params.owner);
  const dir = headscaleHostDir(runAs);
  const otherDir = headscaleHostDir(runAs === "root" ? "login" : "root");
  const proxy = HeadscaleEdgeProxySchema.parse(step.params.proxy ?? "caddy");
  const remove = step.params.remove === true;
  const ownerGuard = ownerGuardLines(dir, owner, {
    title: "Self-hosted Headscale",
    noun: "Headscale coordinator",
    command: "headscale",
    otherDirs: [otherDir],
    activeFiles: ["compose.yaml", "config/config.yaml"],
    project: HEADSCALE_HOST_PROJECT,
  });

  if (remove) {
    const keepData = step.params.keepData !== false;
    const downFlags = keepData ? "" : " -v";
    const stopFailedMsg =
      "Could not stop Headscale's container, so nothing was removed. Check Docker on the server, then run the disable again.";
    return {
      doing: keepData
        ? "removing self-hosted Headscale (keeping data volume, backups, policy, owner, and version marker)"
        : "removing self-hosted Headscale and its data volume",
      timeoutMs: 180_000,
      check: [
        "set -eu",
        ...ownerGuard,
        keepData
          ? `if [ -f ${shellQuote(`${dir}/compose.yaml`)} ] || [ -f ${shellQuote(`${dir}/config/config.yaml`)} ] || [ -n "$(docker compose -p ${HEADSCALE_HOST_PROJECT} ps -aq 2>/dev/null || true)" ] || ls ${EDGE_DIR}/sites/opscrew-headscale.* >/dev/null 2>&1; then`
          : `if [ -d ${shellQuote(dir)} ] || [ -n "$(docker compose -p ${HEADSCALE_HOST_PROJECT} ps -aq 2>/dev/null || true)" ] || ls ${EDGE_DIR}/sites/opscrew-headscale.* >/dev/null 2>&1 || docker volume inspect ${HEADSCALE_HOST_VOLUME} >/dev/null 2>&1; then`,
        "  echo state=change",
        "else",
        "  echo state=in-place",
        "fi",
      ].join("\n"),
      apply: [
        "set -eu",
        ...ownerGuard,
        `if [ -f ${shellQuote(`${dir}/compose.yaml`)} ]; then`,
        `  if ! docker compose -p ${HEADSCALE_HOST_PROJECT} -f ${shellQuote(`${dir}/compose.yaml`)} down${downFlags} >/dev/null 2>&1; then`,
        `    echo ${shellQuote(stopFailedMsg)} >&2`,
        "    exit 1",
        "  fi",
        "else",
        `  if ! docker compose -p ${HEADSCALE_HOST_PROJECT} down${downFlags} >/dev/null 2>&1; then`,
        `    echo ${shellQuote(stopFailedMsg)} >&2`,
        "    exit 1",
        "  fi",
        "fi",
        `if [ -n "$(docker compose -p ${HEADSCALE_HOST_PROJECT} ps -aq 2>/dev/null || true)" ]; then`,
        `  echo ${shellQuote(stopFailedMsg)} >&2`,
        "  exit 1",
        "fi",
        ...(keepData
          ? []
          : [`docker volume rm -f ${HEADSCALE_HOST_VOLUME} >/dev/null 2>&1 || true`]),
        `rm -f ${EDGE_DIR}/sites/opscrew-headscale.caddy ${EDGE_DIR}/sites/opscrew-headscale.conf ${EDGE_DIR}/sites/opscrew-headscale.vhost ${EDGE_DIR}/sites/opscrew-headscale.map ${EDGE_DIR}/sites/opscrew-headscale.vhconf`,
        reloadEdgeCommand(proxy),
        // Keep backups/, config/policy.hujson, .owner, and .version when keepData is true so
        // re-enabling preserves the user's merged ACL policy, pre-upgrade backups, upgrade guard,
        // and ownership of the kept data (blocking another app from taking over the tailnet).
        ...(keepData
          ? [
              `rm -f ${shellQuote(`${dir}/compose.yaml`)} ${shellQuote(`${dir}/config/config.yaml`)}`,
            ]
          : [`rm -rf ${shellQuote(dir)}`]),
      ].join("\n"),
      verify: [
        "set -eu",
        ...(keepData
          ? [
              `[ ! -f ${shellQuote(`${dir}/compose.yaml`)} ] || { echo "Headscale compose.yaml still present" >&2; exit 1; }`,
              `[ ! -f ${shellQuote(`${dir}/config/config.yaml`)} ] || { echo "Headscale config.yaml still present" >&2; exit 1; }`,
            ]
          : [
              `[ ! -d ${shellQuote(dir)} ] || { echo "Headscale directory still present" >&2; exit 1; }`,
            ]),
        `[ -z "$(docker compose -p ${HEADSCALE_HOST_PROJECT} ps -aq 2>/dev/null || true)" ] || { echo "Headscale container still exists" >&2; exit 1; }`,
        ...(keepData
          ? []
          : [
              `if docker volume inspect ${HEADSCALE_HOST_VOLUME} >/dev/null 2>&1; then echo "Headscale data volume ${HEADSCALE_HOST_VOLUME} still exists" >&2; exit 1; fi`,
            ]),
      ].join("\n"),
    };
  }

  const version = HeadscaleVersionSchema.parse(step.params.version);
  const composeYaml = String(step.params.composeYaml ?? "");
  const composeSha = String(step.params.composeSha256 ?? "");
  const configYaml = String(step.params.configYaml ?? "");
  const configSha = String(step.params.configSha256 ?? "");
  const initialPolicyJson = step.params.initialPolicyJson;
  if (typeof initialPolicyJson !== "string" || initialPolicyJson.trim() === "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Headscale host step requires a non-empty initialPolicyJson.",
    );
  }

  const proxyEntries = Object.entries(step.params)
    .filter(([key]) => key.startsWith(HEADSCALE_PROXY_PARAM_PREFIX))
    .map(([key, val]) => ({
      filename: key.slice(HEADSCALE_PROXY_PARAM_PREFIX.length),
      content: String(val),
    }))
    .sort((a, b) => a.filename.localeCompare(b.filename));

  const checkLines = [
    "set -eu",
    ...ownerGuard,
    HEADSCALE_UPGRADE_GUARD_SH,
    `DIR=${shellQuote(dir)}`,
    `TARGET_VER=${shellQuote(version)}`,
    'if [ -f "$DIR/.version" ]; then',
    '  CUR_VER="$(cat "$DIR/.version")"',
    '  check_headscale_upgrade "$CUR_VER" "$TARGET_VER"',
    '  if [ "$CUR_VER" != "$TARGET_VER" ]; then echo state=change; exit 0; fi',
    "fi",
    'if [ ! -f "$DIR/compose.yaml" ] || [ ! -f "$DIR/config/config.yaml" ] || [ ! -f "$DIR/config/policy.hujson" ] || [ ! -f "$DIR/.owner" ] || [ ! -f "$DIR/.version" ]; then echo state=change; exit 0; fi',
    `if [ "$(sha256sum "$DIR/compose.yaml" | awk '{print $1}')" != ${shellQuote(composeSha)} ]; then echo state=change; exit 0; fi`,
    `if [ "$(sha256sum "$DIR/config/config.yaml" | awk '{print $1}')" != ${shellQuote(configSha)} ]; then echo state=change; exit 0; fi`,
    ...proxyEntries.map((entry) => {
      const target = `${EDGE_DIR}/sites/${entry.filename}`;
      const wantSha = sha256Hex(entry.content);
      return `if [ ! -f ${shellQuote(target)} ] || [ "$(sha256sum ${shellQuote(target)} | awk '{print $1}')" != ${shellQuote(wantSha)} ]; then echo state=change; exit 0; fi`;
    }),
    `if ! docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$DIR/compose.yaml" ps --status running --services 2>/dev/null | grep -Fxq headscale; then echo state=change; exit 0; fi`,
    "echo state=in-place",
  ];

  const b64Compose = Buffer.from(composeYaml, "utf8").toString("base64");
  const b64Config = Buffer.from(configYaml, "utf8").toString("base64");
  const b64InitialPolicy = Buffer.from(initialPolicyJson, "utf8").toString("base64");

  const applyLines = [
    "set -eu",
    "umask 077",
    ...ownerGuard,
    HEADSCALE_UPGRADE_GUARD_SH,
    `DIR=${shellQuote(dir)}`,
    `TARGET_VER=${shellQuote(version)}`,
    'CUR_VER=""',
    'if [ -f "$DIR/.version" ]; then',
    '  CUR_VER="$(cat "$DIR/.version")"',
    '  check_headscale_upgrade "$CUR_VER" "$TARGET_VER"',
    "fi",
    'mkdir -p "$DIR/config"',
    'chmod 700 "$DIR"',
    'chmod 755 "$DIR/config"',
    // Fail-closed pre-upgrade SQLite backup: stop Headscale to flush SQLite WAL, require a
    // container id and a successful non-empty `docker cp` of `db.sqlite` (mode 0600); on any
    // failure restart the previous version and abort before touching compose/config.
    'if [ -n "$CUR_VER" ] && [ "$CUR_VER" != "$TARGET_VER" ]; then',
    // Kept data without compose.yaml (a keep-data disable) can't be backed up by stopping the
    // container, so an upgrade over it is refused rather than migrated without a backup.
    '  if [ ! -f "$DIR/compose.yaml" ]; then',
    '    echo "Headscale\x27s data on this server is from v$CUR_VER. Enable v$CUR_VER first, then upgrade one minor release at a time." >&2',
    "    exit 1",
    "  fi",
    '  mkdir -p "$DIR/backups"',
    '  chmod 700 "$DIR/backups"',
    `  if ! docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$DIR/compose.yaml" stop headscale >/dev/null 2>&1; then`,
    '    echo "Failed to stop Headscale cleanly for the pre-upgrade SQLite backup; refusing to upgrade from v$CUR_VER to v$TARGET_VER." >&2',
    "    exit 1",
    "  fi",
    `  CID="$(docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$DIR/compose.yaml" ps -aq headscale 2>/dev/null | head -n 1 || true)"`,
    '  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"',
    '  BACKUP_FILE="$DIR/backups/db-v${CUR_VER}-to-v${TARGET_VER}-${STAMP}.sqlite"',
    '  if [ -z "$CID" ] || ! docker cp "$CID:/var/lib/headscale/db.sqlite" "$BACKUP_FILE" >/dev/null 2>&1 || [ ! -s "$BACKUP_FILE" ]; then',
    '    rm -f "$BACKUP_FILE"',
    `    docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$DIR/compose.yaml" up -d >/dev/null 2>&1 || true`,
    '    echo "Failed to back up Headscale\'s SQLite database before upgrading from v$CUR_VER to v$TARGET_VER; restarted the previous version and aborted." >&2',
    "    exit 1",
    "  fi",
    '  chmod 600 "$BACKUP_FILE"',
    '  docker cp "$CID:/var/lib/headscale/db.sqlite-wal" "${BACKUP_FILE}-wal" >/dev/null 2>&1 && chmod 600 "${BACKUP_FILE}-wal" || true',
    "fi",
    `printf '%s\\n' ${shellQuote(owner)} > "$DIR/.owner.tmp"`,
    'chmod 600 "$DIR/.owner.tmp" && mv "$DIR/.owner.tmp" "$DIR/.owner"',
    `printf '%s' ${shellQuote(b64Compose)} | base64 -d > "$DIR/compose.yaml.tmp"`,
    'chmod 644 "$DIR/compose.yaml.tmp" && mv "$DIR/compose.yaml.tmp" "$DIR/compose.yaml"',
    `printf '%s' ${shellQuote(b64Config)} | base64 -d > "$DIR/config/config.yaml.tmp"`,
    'chmod 644 "$DIR/config/config.yaml.tmp" && mv "$DIR/config/config.yaml.tmp" "$DIR/config/config.yaml"',
    // Seed initial least-privilege policy ONLY when policy.hujson does not already exist.
    'if [ ! -f "$DIR/config/policy.hujson" ]; then',
    `  printf '%s' ${shellQuote(b64InitialPolicy)} | base64 -d > "$DIR/config/policy.hujson.tmp"`,
    '  chmod 644 "$DIR/config/policy.hujson.tmp" && mv "$DIR/config/policy.hujson.tmp" "$DIR/config/policy.hujson"',
    "fi",
    `mkdir -p ${shellQuote(`${EDGE_DIR}/sites`)}`,
    ...proxyEntries.flatMap((entry) => {
      const target = `${EDGE_DIR}/sites/${entry.filename}`;
      const b64 = Buffer.from(entry.content, "utf8").toString("base64");
      return [
        `printf '%s' ${shellQuote(b64)} | base64 -d > ${shellQuote(`${target}.tmp`)}`,
        `chmod 644 ${shellQuote(`${target}.tmp`)} && mv ${shellQuote(`${target}.tmp`)} ${shellQuote(target)}`,
      ];
    }),
    'cd "$DIR"',
    `docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$DIR/compose.yaml" up -d --wait >/dev/null`,
    'printf \'%s\\n\' "$TARGET_VER" > "$DIR/.version.tmp"',
    'chmod 600 "$DIR/.version.tmp" && mv "$DIR/.version.tmp" "$DIR/.version"',
    reloadEdgeCommand(proxy),
  ];

  const verifyLines = [
    "set -eu",
    `DIR=${shellQuote(dir)}`,
    '[ -f "$DIR/.owner" ] || { echo "Missing Headscale owner marker" >&2; exit 1; }',
    `[ "$(cat "$DIR/.owner")" = ${shellQuote(owner)} ] || { echo "Headscale owner marker mismatch" >&2; exit 1; }`,
    '[ "$(stat -c %a "$DIR/.owner")" = "600" ] || { echo "Headscale owner marker must be mode 600" >&2; exit 1; }',
    '[ -f "$DIR/.version" ] || { echo "Missing Headscale version marker" >&2; exit 1; }',
    `[ "$(cat "$DIR/.version")" = ${shellQuote(version)} ] || { echo "Headscale version marker mismatch" >&2; exit 1; }`,
    '[ -f "$DIR/compose.yaml" ] || { echo "Missing Headscale compose.yaml" >&2; exit 1; }',
    '[ -f "$DIR/config/config.yaml" ] || { echo "Missing Headscale config.yaml" >&2; exit 1; }',
    '[ -f "$DIR/config/policy.hujson" ] || { echo "Missing Headscale policy.hujson" >&2; exit 1; }',
    ...proxyEntries.map(
      (entry) =>
        `[ -f ${shellQuote(`${EDGE_DIR}/sites/${entry.filename}`)} ] || { echo "Missing Headscale edge site ${entry.filename}" >&2; exit 1; }`,
    ),
    `docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$DIR/compose.yaml" ps --status running --services | grep -Fxq headscale || { echo "Headscale container is not running" >&2; exit 1; }`,
    `docker compose -p ${HEADSCALE_HOST_PROJECT} -f "$DIR/compose.yaml" exec -T headscale headscale health >/dev/null 2>&1 || { echo "Headscale health check failed" >&2; exit 1; }`,
  ];

  return {
    doing: "deploying self-hosted Headscale coordinator",
    timeoutMs: 300_000,
    check: checkLines.join("\n"),
    apply: applyLines.join("\n"),
    verify: verifyLines.join("\n"),
  };
}
