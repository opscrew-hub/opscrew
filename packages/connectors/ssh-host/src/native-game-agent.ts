// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fixed remote shell snippets
/** The sibling systemd service for a native LinuxGSM game (ADR 0043). */
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR, OPSCREW_DIR } from "./constants";
import { GAME_AGENT_HOST_DIR } from "./game-agent";
import {
  LINUXGSM_LIBEXEC_DIR,
  LINUXGSM_SERVER_SCRIPT_RE,
  LINUXGSM_SYSTEMD_DIR,
  LINUXGSM_UNIT_HEADER,
  linuxGsmConfigDir,
  linuxGsmHomeDir,
  linuxGsmSendHelperPath,
  linuxGsmSudoersPath,
  linuxGsmUnitName,
  linuxGsmUpdateHelperPath,
  linuxGsmUser,
  renderLinuxGsmSendHelper,
} from "./linuxgsm";
import { nextSteamUpdate, STEAM_UPDATE_ANSWERS, STEAM_UPDATE_COMMAND } from "./linuxgsm-steam";
import { APT_FUNCTIONS, buildScript, FAIL_FUNCTION, shellQuote } from "./shell";
import { START_SCRIPT_MINUTES } from "./start-script";
import type { StepScripts } from "./steps";
import { AppNameSchema, type HostStep } from "./types";

export interface DesiredNativeAgent {
  script: string;
  boundsJson: string;
  /** The game runs a start script (issue #609): an update waits for it when it starts the game. */
  startScript?: true | undefined;
  /** The game has a Steam login (#636): an update that Steam refuses says why. */
  steamLogin?: true | undefined;
}

/**
 * A typed `writableConfigs` entry (feature 089). The plan's schema checked its limits and both
 * agents check them again; here, every field must spell out its access, which the edit core would
 * otherwise read as read-only.
 */
const typedConfigSchema = z.strictObject({
  path: z.string().min(1),
  root: z.enum(["data", "home"]).optional(),
  format: z.enum([
    "json",
    "ini",
    "properties",
    "keyvalue",
    "cvars",
    "xml",
    "yaml",
    "armacfg",
    "sii",
    "toml",
    "lua",
    "unturned",
    "miniyaml",
  ]),
  fields: z
    .array(
      z.object({
        pointer: z.string().min(2).max(256),
        type: z.enum(["string", "integer", "number", "boolean"]),
        access: z.enum(["read", "read-write"]),
      }),
    )
    .min(1)
    .max(200),
  requireStopped: z.boolean().optional(),
});

/**
 * RCON formats, protocols and dialect facts mirrored from `@opscrew/plan-schema`
 * (`LINUXGSM_RCON_FORMATS`, `GAME_RCON_PROTOCOLS`, `LINUXGSM_RCON_PROTOCOLS`, `GAME_RCON_DIALECTS`),
 * which this package doesn't import. `packages/agents/src/provision/game-rcon-parity.test.ts`
 * verifies exact parity with `plan-schema`.
 */
export const NATIVE_RCON_FORMATS = [
  "cvars",
  "ini",
  "properties",
  "keyvalue",
  "json",
  "packed",
  "battleye",
  "linuxgsm",
  "xml",
] as const;

export const NATIVE_RCON_PROTOCOLS = [
  "source",
  "bercon",
  "goldsrc",
  "quake",
  "fivem",
  "quakeworld",
  "darkplaces",
  "webrcon",
  "telnet",
  "satisfactory",
] as const;

export const NATIVE_RCON_DIALECTS = {
  "arma-reforger": { protocol: "bercon", configFile: "armarserver_config.json" },
  "minecraft-java": { protocol: "source" },
  quake3: { protocol: "quake" },
  rtcw: { protocol: "quake" },
  "enemy-territory": { protocol: "quake" },
  quake2: { protocol: "quake" },
  quakeworld: { protocol: "quakeworld" },
  cod4x: { protocol: "source" },
  rust: { protocol: "webrcon" },
  "source-engine": { protocol: "source" },
  cs2: { protocol: "source" },
  squad: { protocol: "source" },
  ark: { protocol: "source" },
  sandstorm: { protocol: "source" },
  factorio: { protocol: "source" },
  zomboid: { protocol: "source" },
  goldsrc: { protocol: "goldsrc" },
  battleye: { protocol: "bercon" },
  conan: { protocol: "source" },
  palworld: { protocol: "source" },
  "seven-days": { protocol: "telnet" },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly protocol: (typeof NATIVE_RCON_PROTOCOLS)[number];
      readonly configFile?: string;
    }
  >
>;

type NativeRconDialectId = keyof typeof NATIVE_RCON_DIALECTS;
const NATIVE_RCON_DIALECT_IDS = Object.keys(NATIVE_RCON_DIALECTS) as [
  NativeRconDialectId,
  ...NativeRconDialectId[],
];
const CONFIG_FILE_DIALECT_IDS = Object.entries(NATIVE_RCON_DIALECTS)
  .filter(([, spec]) => "configFile" in spec && spec.configFile !== undefined)
  .map(([id]) => id) as [NativeRconDialectId, ...NativeRconDialectId[]];

/**
 * RCON and the controls of version 3 bounds (feature 091). The plan's schema checked them and the
 * agent checks them again. Each dialect's protocol and config file come from {@link NATIVE_RCON_DIALECTS}.
 */
const dialectRconSchema = z
  .strictObject({
    port: z.int().min(1).max(65535),
    passwordVar: z.string().min(1),
    protocol: z.enum(NATIVE_RCON_PROTOCOLS),
    dialect: z.enum(CONFIG_FILE_DIALECT_IDS),
    configFile: z.string().min(1),
    permission: z.enum(["monitor", "admin"]),
  })
  .superRefine((rcon, ctx) => {
    const spec = NATIVE_RCON_DIALECTS[rcon.dialect];
    if (rcon.protocol !== spec.protocol) {
      ctx.addIssue({
        code: "custom",
        path: ["protocol"],
        message: `must be ${spec.protocol} for dialect ${rcon.dialect}`,
      });
    }
    if (!("configFile" in spec) || rcon.configFile !== spec.configFile) {
      ctx.addIssue({
        code: "custom",
        path: ["configFile"],
        message: `must match dialect ${rcon.dialect}'s config file`,
      });
    }
  });

/**
 * The files with RCON's settings of a game OpsCrew sets RCON up for (#600), as plan-schema's
 * `LINUXGSM_RCON_GAMES` has them: config files in the game user's home folder, by a relative path
 * whose parts start with a letter, a digit or an underscore, so no hidden file is among them.
 */
const pointer = z
  .string()
  .max(201)
  .regex(/^\/[ -~]+$/);
const rconFiles = {
  writes: z
    .array(
      z.strictObject({
        root: z.enum(["data", "home"]),
        file: z
          .string()
          .max(200)
          .regex(
            /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.(?:cfg|config|eco|ini|properties|xml)$/,
          ),
        format: z.enum(NATIVE_RCON_FORMATS),
        password: pointer.optional(),
        port: pointer.optional(),
        defaultPort: z.int().min(1).max(65535).optional(),
        enabled: z
          .strictObject({
            pointer,
            text: z.tuple([
              z.string().regex(/^[A-Za-z0-9]{1,16}$/),
              z.string().regex(/^[A-Za-z0-9]{1,16}$/),
            ]),
          })
          .optional(),
        address: pointer.optional(),
        create: z.literal(true).optional(),
      }),
    )
    .max(4),
  whenStopped: z.literal(true).optional(),
  emptyIsOff: z.literal(true).optional(),
  adminPassword: z.literal(true).optional(),
  keepPassword: z.literal(true).optional(),
  logsPassword: z.literal(true).optional(),
  token: z.literal(true).optional(),
  zeroId: z.literal(true).optional(),
};
const rconFilesSchema = z
  .strictObject(rconFiles)
  .refine((game) => (game.writes.length === 0) === (game.token === true), {
    message: "must name a file, except for a game whose console takes a token",
    path: ["writes"],
  });
const consoleRconSchema = z
  .strictObject({
    port: z.int().min(1).max(65535),
    passwordVar: z.string().min(1),
    protocol: z.enum(NATIVE_RCON_PROTOCOLS),
    dialect: z.enum(NATIVE_RCON_DIALECT_IDS).optional(),
    game: rconFilesSchema,
  })
  .superRefine((rcon, ctx) => {
    if (rcon.dialect === undefined) return;
    const spec = NATIVE_RCON_DIALECTS[rcon.dialect];
    if (rcon.protocol !== spec.protocol) {
      ctx.addIssue({
        code: "custom",
        path: ["protocol"],
        message: `must be ${spec.protocol} for dialect ${rcon.dialect}`,
      });
    }
  });
/** Either of the two, by its settings files, so that a refusal names the field that doesn't fit. */
const rconSchema = z.unknown().transform((value, ctx) => {
  const files = value !== null && typeof value === "object" && "game" in value;
  const parsed = (files ? consoleRconSchema : dialectRconSchema).safeParse(value);
  if (parsed.success) return parsed.data;
  for (const { path, message } of parsed.error.issues) {
    ctx.addIssue({ code: "custom", path: [...path], message });
  }
  return z.NEVER;
});
const controlSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,31}\.[a-z][a-z0-9-]{1,31}$/),
  version: z.int().min(1).max(999),
  handler: z.string().min(1).max(64),
  requires: z.record(z.string(), z.string()).optional(),
  params: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

const boundsSchema = z
  .object({
    schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    app: AppNameSchema,
    service: z.string(),
    environment: z.string().min(1),
    // rcon only with #600's bounds: its game's settings files beside it.
    console: z.enum(["linuxgsm", "rcon"]),
    allowedActions: z
      .array(
        z.enum([
          "status",
          "start",
          "stop",
          "restart",
          "console-command",
          "console-stream",
          "config-edit",
          "world-backup",
          "game-update",
        ]),
      )
      .min(1),
    writableConfigs: z
      .array(
        z.union([
          z.strictObject({
            path: z.string().min(1),
            allowedKeys: z.array(z.string().min(1)).min(1),
          }),
          typedConfigSchema,
        ]),
      )
      .optional(),
    worldDir: z.string().min(1).optional(),
    backupLimits: z
      .object({
        dir: z.string().min(1),
        maxCount: z.int().min(1).max(100),
        minFreeDiskMb: z.int().min(100),
      })
      .optional(),
    updateLimits: z
      .object({
        requireBackupFirst: z.literal(true),
        minIntervalSeconds: z.int().min(60),
        minFreeDiskMb: z.int().min(100),
      })
      .optional(),
    // The game's query (feature 090): the agent asks the game on the loopback address from its own
    // process, so it adds no sudo rule, helper or unit change.
    query: z
      .strictObject({ protocol: z.enum(["a2s"]), port: z.int().min(1).max(65535) })
      .optional(),
    // Feature 091: RCON on the loopback address and the controls, from the agent's own process.
    rcon: rconSchema.optional(),
    // Without RCON, the settings files the agent turns off after an earlier plan's RCON (#600).
    rconOff: rconFilesSchema.optional(),
    controls: z.array(controlSchema).max(32).optional(),
  })
  // The agent's script loads only its own version: 3 with RCON or controls (feature 091), else 2
  // with a typed entry, 1 without (089's plan.md D8).
  .superRefine((bounds, ctx) => {
    const typed = (bounds.writableConfigs ?? []).some((entry) => "fields" in entry);
    const controls = bounds.rcon !== undefined || bounds.controls !== undefined;
    if (bounds.schemaVersion !== (controls ? 3 : typed ? 2 : 1)) {
      ctx.addIssue({
        code: "custom",
        path: ["schemaVersion"],
        message: controls
          ? "must be 3 with rcon or controls"
          : "must be 2 with a typed writableConfigs entry and 1 without",
      });
    }
    const overRcon = bounds.rcon !== undefined && "game" in bounds.rcon;
    const dialectFiles =
      overRcon &&
      bounds.rcon !== undefined &&
      "dialect" in bounds.rcon &&
      bounds.rcon.dialect !== undefined;
    if (
      (bounds.console === "rcon" && !overRcon) ||
      (bounds.console !== "rcon" && overRcon && !dialectFiles)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["console"],
        message: "must be rcon with the settings files of the game's RCON, and only then",
      });
    }
    if (bounds.rconOff !== undefined && (bounds.rcon !== undefined || !controls)) {
      ctx.addIssue({
        code: "custom",
        path: ["rconOff"],
        message: "goes only with controls and without rcon",
      });
    }
    // The helper that writes RCON's settings into the game's config comes, with its sudo rule, only
    // with these actions: RCON adds no rule of its own.
    const helper = ["config-edit", "world-backup"].some((action) =>
      (bounds.allowedActions as string[]).includes(action),
    );
    if (bounds.rcon !== undefined && !helper) {
      ctx.addIssue({
        code: "custom",
        path: ["rcon"],
        message: "needs config-edit or world-backup in allowedActions",
      });
    }
  });

/** The bounds, or a plain error naming what doesn't fit. */
function parseBounds(boundsJson: string) {
  const parsed = boundsSchema.safeParse(JSON.parse(boundsJson));
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join(".") || "the bounds"} ${issue.message}`)
    .join("; ");
  throw new OpsCrewError(
    "INVALID_INPUT",
    `The native game agent's bounds don't fit what this version of OpsCrew installs: ${issues}.`,
    { hint: "Render the plan again with this version of OpsCrew, then apply it." },
  );
}

const packages = "nodejs node-ws sudo";
const paths = [
  ["AGENT_UNIT_PATH", "644"],
  ["AGENT_JS", "644"],
  ["AGENT_BOUNDS", "644"],
  ["AGENT_SEND", "755"],
  ["AGENT_TAIL", "755"],
  ["AGENT_DATA", "755"],
  ["AGENT_UPDATE", "755"],
  // An interrupted write must never leave a grant pointing to an older helper.
  ["AGENT_SUDO", "440"],
] as const;

export function nativeAgentPaths(app: string) {
  AppNameSchema.parse(app);
  const unit = `opscrew-game-agent-${app}.service`;
  const dir = `${GAME_AGENT_HOST_DIR}/${app}`;
  return {
    AGENT_UNIT: unit,
    AGENT_UNIT_PATH: `${LINUXGSM_SYSTEMD_DIR}/${unit}`,
    AGENT_DIR: dir,
    AGENT_JS: `${dir}/agent.mjs`,
    AGENT_BOUNDS: `${dir}/bounds.json`,
    AGENT_SUDO: linuxGsmSudoersPath(app),
    AGENT_SEND: linuxGsmSendHelperPath(app),
    AGENT_TAIL: `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-tail-${app}`,
    AGENT_DATA: `${LINUXGSM_LIBEXEC_DIR}/opscrew-linuxgsm-data-${app}`,
    AGENT_UPDATE: linuxGsmUpdateHelperPath(app),
    AGENT_STATE: `${updateState}/${app}`,
    AGENT_APP_DIR: `${APPS_DIR}/${app}`,
  };
}

function runtimeDir(app: string) {
  return `/run/opscrew-game-agent-${app}`;
}

// /etc/opscrew stays 0700. Only this app's files are visible in the service namespace.
// The fixed sudo commands need setuid, so do not use NoNewPrivileges on this sibling.
// With a start script the game's unit may start for half an hour after a boot, and the agent has to
// answer and to stop it meanwhile, so it doesn't wait for that unit.
function agentUnit(app: string, boundsSha256: string, startScript: boolean): string {
  const p = nativeAgentPaths(app);
  const runtime = runtimeDir(app);
  return `${LINUXGSM_UNIT_HEADER}
[Unit]
Description=OpsCrew outbound game agent for ${app}
After=network-online.target${startScript ? "" : ` ${linuxGsmUnitName(app)}`}
Wants=network-online.target

[Service]
Type=exec
User=deploy
Group=deploy
UMask=0077
BindReadOnlyPaths=${p.AGENT_DIR}:${runtime}
Environment=OPSCREW_GAME_APP=${app}
Environment=OPSCREW_GAME_USER=${linuxGsmUser(app)}
Environment=OPSCREW_GAME_BOUNDS_FILE=${runtime}/bounds.json
Environment=OPSCREW_GAME_BOUNDS_SHA256=${boundsSha256}
Environment=OPSCREW_GAME_CREDENTIALS_FILE=${p.AGENT_APP_DIR}/game-agent.env
Environment=OPSCREW_GAME_AUDIT_LOG=${p.AGENT_APP_DIR}/game-agent.audit.jsonl
ExecStartPre=/usr/bin/node --check ${runtime}/agent.mjs
ExecStart=/usr/bin/node ${runtime}/agent.mjs
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
InaccessiblePaths=-/run/docker.sock -/run/containerd/containerd.sock -/run/podman/podman.sock
TasksMax=64
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
`;
}

// No request, credential, or path supplied by the dashboard reaches the privileged shell.
// The unprivileged data process verifies the same digest and enforces each path/key/limit.
function dataCommand(app: string, digest: string) {
  const home = linuxGsmHomeDir(app);
  const dir = runtimeDir(app);
  return `/usr/bin/env -i PATH=/usr/bin:/bin HOME=${home} OPSCREW_GAME_APP=${app} OPSCREW_GAME_USER=${linuxGsmUser(app)} OPSCREW_GAME_DATA_ROOT=${home}/serverfiles OPSCREW_GAME_BACKUPS_ROOT=${home}/game-backups OPSCREW_GAME_BOUNDS_FILE=${dir}/bounds.json OPSCREW_GAME_BOUNDS_SHA256=${digest} /usr/bin/node ${dir}/agent.mjs`;
}

const updateState = "/var/lib/opscrew-game-agent";

/** Serialized across agent restarts. Only the game user accesses game data and runs LinuxGSM. */
function updateHelper(app: string, script: string, agent: DesiredNativeAgent, interval: number) {
  const unit = linuxGsmUnitName(app);
  const home = linuxGsmHomeDir(app);
  const user = linuxGsmUser(app);
  const digest = sha256Hex(agent.boundsJson);
  const wait = agent.startScript === true ? START_SCRIPT_MINUTES : 0;
  const command = `/usr/sbin/runuser -u ${user} -- /usr/bin/timeout -k 15s 15m ${dataCommand(app, digest)}`;
  const source = `${GAME_AGENT_HOST_DIR}/${app}`;
  const runtime = runtimeDir(app);
  const steam = agent.steamLogin === true;
  const env = `/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=${home} USER=${user} SHELL=/bin/bash TMUX_TMPDIR=${home}/.tmux /bin/bash -c`;
  // What Steam said comes back as an exit code, never as output, which could hold the login.
  const run = steam
    ? `/usr/sbin/runuser -u ${user} -- ${env} ${shellQuote(STEAM_UPDATE_COMMAND)} opscrew ${script} ${linuxGsmConfigDir(app, script)}/secrets-${script}.cfg 9<&- </dev/null >/dev/null 2>&1 || rc=$?
reason=
case "$rc" in
${STEAM_UPDATE_ANSWERS}
esac
if [ -n "$reason" ]; then
  result=$(printf '%s\\n{"ok":false,"steam":"%s"}' "$before" "$reason ${nextSteamUpdate(interval)}")
  exit 1
fi`
    : `/usr/sbin/runuser -u ${user} -- /usr/bin/timeout -k 30s 90m ${env} 'cd "$HOME" && exec ./${script} update' 9<&- </dev/null >/dev/null 2>&1 || rc=$?`;
  // The worker gets private copies. Replacing a bind-mounted file on reapply would
  // leave it with zero links and the data helper would correctly reject it.
  return `#!/bin/sh
${LINUXGSM_UNIT_HEADER}
set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 077
cd /
if [ "$#" -eq 0 ]; then
  exec /usr/bin/systemd-run --wait --pipe --collect --unit=opscrew-game-update-${app} \\
    --quiet --no-ask-password --service-type=exec \\
    --property=TasksMax=512 --property=RuntimeMaxSec=${135 + wait}min --property=TimeoutStopSec=${6 + wait}min \\
    --property=KillMode=control-group --property=PrivateTmp=yes --property=ProtectHome=yes --property=ProtectSystem=full \\
    --property=TemporaryFileSystem=${runtime}:size=1M,mode=0755,nodev,nosuid,noexec \\
    -- ${linuxGsmUpdateHelperPath(app)} --worker </dev/null
fi
[ "$#" -eq 1 ] && [ "$1" = --worker ] || exit 1
exec 2>/dev/null
state=${updateState}/${app}
exec 9< "$state"
/usr/bin/flock -n 9 || exit 1
/usr/bin/mountpoint -q ${runtime} || exit 1
snapshot() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(/usr/bin/stat -c '%u:%g:%a:%h' "$1")" = 0:0:644:1 ] || exit 1
  /usr/bin/install -T -m 0644 -o root -g root -- "$1" "$2"
  [ "$(/usr/bin/sha256sum "$2" | /usr/bin/cut -d ' ' -f 1)" = "$3" ] || exit 1
}
snapshot ${source}/agent.mjs ${runtime}/agent.mjs ${sha256Hex(agent.script)}
snapshot ${source}/bounds.json ${runtime}/bounds.json ${digest}
now=$(/usr/bin/date +%s)
if [ -f "$state/last-update" ]; then
  IFS= read -r last < "$state/last-update"
  case "$last" in ''|*[!0-9]*) exit 1 ;; esac
  [ "$((now - last))" -ge ${interval} ] || exit 1
fi
active=$(/usr/bin/timeout -k 5s 15s /usr/bin/systemctl show -p ActiveState --value ${unit})
restart=no
result=
finish() {
  status=$?
  trap '' HUP INT TERM PIPE
  trap - EXIT
  if [ "$restart" = yes ]; then
    /usr/bin/timeout -k 15s ${5 + wait}m /usr/bin/systemctl start ${unit} >/dev/null || status=1
  fi
  # The caller can disappear during a reinstall. Restore the game before replying.
  if [ -n "$result" ]; then printf '%s\\n' "$result" || :; fi
  exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
case "$active" in
  active)
    restart=yes
    /usr/bin/timeout -k 15s 5m /usr/bin/systemctl stop ${unit} >/dev/null ;;
  inactive) ;;
  *) exit 1 ;;
esac
before=$(${command} --backup-before-update 9<&- </dev/null)
case "$before" in '{"ok":true,"backupId":"world-'*'","buildBefore":"sha256:'*'"}') ;; *) exit 1 ;; esac
result=$before
/usr/bin/date +%s > "$state/last-update.tmp"
/usr/bin/mv -f "$state/last-update.tmp" "$state/last-update"
rc=0
${run}
after=$(${command} --build-after-update 9<&- </dev/null)
case "$after" in '{"ok":true,"buildAfter":"sha256:'*'"}') ;; *) exit 1 ;; esac
result="$before
$after"
exit "$rc"
`;
}

/**
 * The longest agent script: with typed config grants, controls, LinuxGSM RCON, its single game
 * dialect (T9138) and the query it fits well under 512 KiB (see plan.md D11 for measured sizes).
 * It must fit, with the 64 KiB bounds, inside the update helper's 1 MiB runtime folder.
 */
const MAX_SCRIPT_CHARACTERS = 524288;

function content(app: string, serverScript: string, agent: DesiredNativeAgent) {
  AppNameSchema.parse(app);
  z.string().regex(LINUXGSM_SERVER_SCRIPT_RE).parse(serverScript);
  z.string().min(1).max(MAX_SCRIPT_CHARACTERS).parse(agent.script);
  z.string().min(1).max(65536).parse(agent.boundsJson);
  const bounds = parseBounds(agent.boundsJson);
  if (
    bounds.app !== app ||
    bounds.service !== linuxGsmUnitName(app) ||
    new Set(bounds.allowedActions).size !== bounds.allowedActions.length
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The native game agent's bounds must name this app and distinct supported actions.",
    );
  }
  const p = nativeAgentPaths(app);
  const systemctl: string[] = [];
  const sudoers: string[] = [LINUXGSM_UNIT_HEADER];
  const actions = bounds.allowedActions;
  const data = actions.includes("config-edit") || actions.includes("world-backup");
  const update = actions.includes("game-update");
  const backup = update || actions.includes("world-backup");
  // Over RCON the agent reaches the game itself: no helper and no sudo rule for its tmux session.
  const send = actions.includes("console-command") && bounds.console === "linuxgsm";
  if (
    (backup && (!bounds.worldDir || !bounds.backupLimits)) ||
    (update && !bounds.updateLimits) ||
    (actions.includes("config-edit") && !bounds.writableConfigs?.length)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The native game agent is missing the approved data or update limits.",
    );
  }
  if (data) sudoers.push(`deploy ALL=(${linuxGsmUser(app)}) NOPASSWD: ${p.AGENT_DATA} ""`);
  if (update) sudoers.push(`deploy ALL=(root) NOPASSWD: ${p.AGENT_UPDATE} ""`);
  for (const action of actions) {
    if (action === "config-edit" || action === "world-backup" || action === "game-update") continue;
    if (action === "console-command" && !send) continue;
    if (action === "console-command" || action === "console-stream") {
      const helper = action === "console-command" ? p.AGENT_SEND : p.AGENT_TAIL;
      sudoers.push(`deploy ALL=(${linuxGsmUser(app)}) NOPASSWD: ${helper} ""`);
    } else {
      systemctl.push(
        `/usr/bin/systemctl ${action === "status" ? "is-active" : action} ${linuxGsmUnitName(app)}`,
      );
    }
  }
  if (systemctl.length) sudoers.push(`deploy ALL=(root) NOPASSWD: ${systemctl.join(", ")}`);
  const files = {
    AGENT_UNIT_PATH: agentUnit(app, sha256Hex(agent.boundsJson), agent.startScript === true),
    AGENT_JS: agent.script,
    AGENT_BOUNDS: agent.boundsJson,
    AGENT_SUDO: `${sudoers.join("\n")}\n`,
    AGENT_SEND: send ? renderLinuxGsmSendHelper(app, serverScript) : undefined,
    AGENT_TAIL: actions.includes("console-stream")
      ? renderLinuxGsmSendHelper(app, serverScript, true)
      : undefined,
    AGENT_DATA: data
      ? `#!/bin/sh\n${LINUXGSM_UNIT_HEADER}\nset -eu\numask 077\ncd /\nexec /usr/bin/timeout -k 15s 15m ${dataCommand(app, sha256Hex(agent.boundsJson))} --data\n`
      : undefined,
    AGENT_UPDATE:
      update && bounds.updateLimits
        ? updateHelper(app, serverScript, agent, bounds.updateLimits.minIntervalSeconds)
        : undefined,
  };
  const entries = paths.map(([key, mode]) => {
    const text = files[key];
    return { key, mode, text, sha: text === undefined ? "-" : sha256Hex(text) };
  });
  const fingerprint = sha256Hex(entries.map(({ sha }) => `${sha}\n`).join(""));
  const params = {
    native: true,
    app,
    serverScript,
    script: agent.script,
    scriptSha256: sha256Hex(agent.script),
    boundsJson: agent.boundsJson,
    boundsSha256: sha256Hex(agent.boundsJson),
    allowedActions: actions.join(","),
    aptPackages: packages,
    minimumNode: "18.15",
    ...(agent.startScript === true ? { startScript: true } : {}),
    ...(agent.steamLogin === true ? { steamLogin: true } : {}),
    unitSha256: sha256Hex(files.AGENT_UNIT_PATH),
    installationSha256: fingerprint,
  };
  return { entries, params, backup, update, rcon: bounds.rcon !== undefined };
}

/**
 * The unit, the data and update helpers (`undefined` when the bounds need none) and the sudoers file
 * that the native `game-agent` step installs for `app`, exactly as the step writes them; for tests
 * that run them outside a host plan (089, T8912; #609).
 */
export function nativeAgentFiles(
  app: string,
  serverScript: string,
  agent: DesiredNativeAgent,
): {
  unit: string;
  dataHelper: string | undefined;
  updateHelper: string | undefined;
  sudoers: string;
} {
  const { entries } = content(app, serverScript, agent);
  const text = (key: string) => entries.find((entry) => entry.key === key)?.text;
  return {
    unit: text("AGENT_UNIT_PATH") ?? "",
    dataHelper: text("AGENT_DATA"),
    updateHelper: text("AGENT_UPDATE"),
    sudoers: text("AGENT_SUDO") ?? "",
  };
}

export function nativeAgentInstallStep(
  app: string,
  serverScript: string,
  agent: DesiredNativeAgent,
  current: string | undefined,
): HostStep {
  const { params } = content(app, serverScript, agent);
  const ready = current === params.installationSha256;
  return {
    id: "game-agent",
    scope: "app",
    state: ready ? "in-place" : "change",
    title: `${ready ? "Keep" : "Install and start"} ${nativeAgentPaths(app).AGENT_UNIT} as deploy with ${packages}, outbound only, for ${params.allowedActions}`,
    params,
  };
}

export function nativeAgentRemovalStep(app: string, keepBounds = false): HostStep {
  return {
    id: "game-agent",
    scope: "app",
    state: "change",
    title: `Stop and remove ${nativeAgentPaths(app).AGENT_UNIT}, its credentials, helpers and permissions${keepBounds ? "" : " and bounds"}`,
    params: { native: true, app, remove: true, keepBounds },
  };
}

// Compare every approved file, including its permissions and the absence of ungranted helpers.
const probe = `agent_hash() {
  if [ -L "$1" ]; then echo unsafe
  elif [ ! -e "$1" ]; then echo -
  elif [ -f "$1" ] && [ "$(stat -c '%u:%g:%a' "$1")" = "0:0:$2" ]; then sha256sum "$1" | cut -d ' ' -f 1
  else echo unsafe; fi
}
agent_fingerprint() {
  [ ! -L "$AGENT_DIR" ] && [ "$(stat -c '%u:%g:%a' "$AGENT_DIR")" = 0:0:755 ] || return 1
  if [ -e "$AGENT_UPDATE" ]; then
    [ ! -L "$AGENT_STATE" ] && [ "$(stat -c '%u:%g:%a' "$AGENT_STATE")" = 0:0:700 ] || return 1
  fi
  systemctl is-enabled --quiet "$AGENT_UNIT" 2>/dev/null || return 1
  systemctl is-active --quiet "$AGENT_UNIT" 2>/dev/null || return 1
  {
${paths.map(([key, mode]) => `    agent_hash "$${key}" ${mode}`).join("\n")}
  } | sha256sum | cut -d ' ' -f 1
}`;

export const nativeAgentProbe = `${probe}
if [ -e "$AGENT_UNIT_PATH" ] || [ -L "$AGENT_UNIT_PATH" ] || [ -e "$AGENT_JS" ] || [ -e "$AGENT_TAIL" ] || { [ -n "$SCRIPT_PATH" ] && [ -e "$AGENT_BOUNDS" ]; }; then
  echo native_agent=present
  echo "native_agent_sha256=$(agent_fingerprint)"
fi
if [ -f "$AGENT_UNIT_PATH" ] && [ -f "$AGENT_BOUNDS" ] && [ ! -L "$AGENT_BOUNDS" ] && grep -Eq '"rcon"[[:space:]]*:' "$AGENT_BOUNDS"; then
  echo native_agent_rcon=yes
fi`;

function safePaths(): string {
  return `for dir in ${OPSCREW_DIR} ${GAME_AGENT_HOST_DIR} "$AGENT_DIR" ${LINUXGSM_LIBEXEC_DIR} /etc/sudoers.d "$AGENT_APP_DIR" ${updateState} "$AGENT_STATE"; do
  [ ! -L "$dir" ] || fail "Refusing a symlink in the game agent's installation paths."
done
for file in "$AGENT_UNIT_PATH" "$AGENT_SUDO"; do
  [ ! -L "$file" ] || fail "Refusing a linked agent file."
  if [ -e "$file" ]; then
    [ -f "$file" ] && [ "$(head -n 1 "$file")" = '${LINUXGSM_UNIT_HEADER}' ] || fail "Another service owns $file."
  fi
done`;
}

function removal(step: HostStep): StepScripts {
  const input = z
    .strictObject({
      native: z.literal(true),
      app: AppNameSchema,
      remove: z.literal(true),
      keepBounds: z.boolean(),
    })
    .parse(step.params);
  const params = nativeAgentPaths(input.app);
  const files = paths
    .filter(([key]) => !input.keepBounds || key !== "AGENT_BOUNDS")
    .map(([key]) => `"$${key}"`)
    .join(" ");
  const absent = `agent_absent() {
  for file in ${files} "$AGENT_APP_DIR/game-agent.env"; do
    if [ -e "$file" ] || [ -L "$file" ]; then return 1; fi
  done
  ! systemctl is-active --quiet "$AGENT_UNIT" 2>/dev/null
}`;
  return {
    check: buildScript(
      "native-agent.remove.check",
      params,
      `${absent}
agent_absent && echo state=in-place || echo state=change`,
    ),
    apply: buildScript(
      "native-agent.remove.apply",
      params,
      `${FAIL_FUNCTION}
${safePaths()}
if [ -e "$AGENT_UNIT_PATH" ] || systemctl is-active --quiet "$AGENT_UNIT"; then
  systemctl disable --now "$AGENT_UNIT"
fi
rm -f ${files}
if [ -d "$AGENT_APP_DIR" ]; then
  runuser -u deploy -- rm -f -- "$AGENT_APP_DIR/game-agent.env" "$AGENT_APP_DIR/game-agent.rcon-refused"
fi
rmdir "$AGENT_DIR" 2>/dev/null || true
systemctl daemon-reload`,
    ),
    verify: buildScript(
      "native-agent.remove.verify",
      params,
      `${FAIL_FUNCTION}
${absent}
agent_absent || fail "The native game agent or its credentials remain on this server." 5`,
    ),
    doing: `removing ${params.AGENT_UNIT}`,
    timeoutMs: 120_000,
  };
}

/**
 * Without RCON in the bounds, takes an earlier plan's RCON password out of the agent's credentials
 * file, as the deploy user who owns it: an agent without RCON refuses the line, and would stay
 * offline until the next deploy wrote the file again. A file without the line stays as it is.
 */
const DROP_RCON_PASSWORD = `runuser -u deploy -- sh -c '
  set -eu
  umask 077
  cd "$1"
  [ -f game-agent.env ] && [ ! -L game-agent.env ] || exit 0
  grep -q "^OPSCREW_GAME_RCON_PASSWORD=" game-agent.env || exit 0
  tmp=$(mktemp ./.game-agent.env.XXXXXX)
  trap "rm -f \\"$tmp\\"" EXIT
  sed "/^OPSCREW_GAME_RCON_PASSWORD=/d" game-agent.env > "$tmp"
  chmod 600 "$tmp"
  mv -fT "$tmp" game-agent.env
' sh "$AGENT_APP_DIR" </dev/null || fail "The RCON password of an earlier plan could not be taken out of the game agent's credentials file."
`;

export function nativeAgentScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) return removal(step);
  const input = z
    .object({
      app: AppNameSchema,
      serverScript: z.string(),
      script: z.string(),
      boundsJson: z.string(),
      startScript: z.literal(true).optional(),
      steamLogin: z.literal(true).optional(),
    })
    .parse(step.params);
  const { entries, params, backup, update, rcon } = content(input.app, input.serverScript, input);
  if (canonicalJson(params) !== canonicalJson(step.params)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The native agent files or permissions differ from the approved plan.",
    );
  }
  const vars = { ...nativeAgentPaths(input.app), EXPECTED: params.installationSha256 };
  return {
    check: buildScript(
      "native-agent.install.check",
      vars,
      `${probe}
if [ "$(agent_fingerprint)" = "$EXPECTED" ]; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "native-agent.install.apply",
      vars,
      `${APT_FUNCTIONS}
${safePaths()}
id -u deploy >/dev/null || fail "The game agent needs the deploy user."
if [ ! -d "$AGENT_APP_DIR" ]; then runuser -u deploy -- mkdir -m 0750 -- "$AGENT_APP_DIR" </dev/null; fi
if ! is_installed nodejs || ! is_installed node-ws || ! is_installed sudo; then
  apt_get update </dev/null
  apt_get install --no-install-recommends ${packages} </dev/null
fi
cd /
runuser -u deploy -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 18 || (major === 18 && minor < 15) || !require("node:fs").statfsSync) process.exit(1);
  require("/usr/share/nodejs/ws");
' </dev/null >/dev/null 2>&1 || fail "The game agent requires Node.js 18.15 or newer with node-ws. Upgrade Node.js on this server and retry."
${backup ? `runuser -u ${linuxGsmUser(input.app)} -- mkdir -p -m 0700 -- ${linuxGsmHomeDir(input.app)}/game-backups </dev/null` : ""}
${update ? `install -d -m 0700 -o root -g root ${updateState} ${updateState}/${input.app}` : ""}
install -d -m 0755 -o root -g root ${GAME_AGENT_HOST_DIR} "$AGENT_DIR" ${LINUXGSM_LIBEXEC_DIR}
if [ -e "$AGENT_UNIT_PATH" ]; then systemctl stop "$AGENT_UNIT"; fi
rm -f "$AGENT_SUDO"
agent_file() {
  if [ "$3" = - ]; then rm -f "$1"; return; fi
  [ ! -L "$1" ] && [ ! -d "$1" ] || fail "Refusing an unsafe game agent file."
  IFS= read -r encoded || fail "The game agent payload was incomplete."
  tmp=$(mktemp "$(dirname "$1")/.opscrew.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  printf '%s' "$encoded" | base64 -d > "$tmp"
  [ "$(sha256sum "$tmp" | cut -d ' ' -f 1)" = "$3" ] || fail "Game agent file does not match the approved hash."
  chown root:root "$tmp"
  chmod "$2" "$tmp"
  if [ "$1" = "$AGENT_SUDO" ]; then visudo -cf "$tmp" >/dev/null || fail "Game agent sudo permissions failed validation."; fi
  mv -fT "$tmp" "$1"
  trap - EXIT
}
${entries.map(({ key, mode, sha }) => `agent_file "$${key}" ${mode} ${sha}`).join("\n")}
${rcon ? "" : DROP_RCON_PASSWORD}systemctl daemon-reload
systemctl enable "$AGENT_UNIT"
systemctl start "$AGENT_UNIT"`,
    ),
    verify: buildScript(
      "native-agent.install.verify",
      vars,
      `${FAIL_FUNCTION}
${probe}
[ "$(agent_fingerprint)" = "$EXPECTED" ] || fail "The native game agent has failed or its installation differs from the approved plan." 5`,
    ),
    payload: entries
      .map(({ text }) => (text === undefined ? "" : `${Buffer.from(text).toString("base64")}\n`))
      .join(""),
    doing: `installing ${vars.AGENT_UNIT}`,
    timeoutMs: 600_000,
  };
}
