/**
 * The `linuxgsm` step's ports (feature 094, plan.md D4 and D5; spec FR-9414 to FR-9417, FR-9440).
 *
 * - **LinuxGSM settings** (`port`, `queryport`) go in OpsCrew's block at the end of the game's
 *   instance config, `lgsm/config-lgsm/<script>/<script>.cfg`. The game user writes it, replacing
 *   an earlier block and keeping the owner's lines; a missing file becomes the block alone. The
 *   step is blocked while `secrets-<script>.cfg`, which LinuxGSM reads last, sets one of them.
 * - **Fields of the game's own config files** go through the root-owned ports helper
 *   (`/usr/local/libexec/opscrew-linuxgsm-ports-<app>`, rendered by `@opscrew/iac-templates`), run
 *   with Node as the game user. Its check mode tells which differ, never a value.
 * - **A changed value restarts the game**: the step stops it, writes, and starts it again.
 * - **On a server OpsCrew created** the game's public ports are allowed in ufw with the comment
 *   `opscrew-game-port <app>`. The step deletes that comment's rules for ports the plan no longer
 *   lists and never touches another comment's; the removal deletes every rule of its comment
 *   (matched whole, so `foo`'s never matches `foo2`'s), except a port in its `retainPorts`.
 * - **`retainPorts`**: the ports another runtime of the app still serves, such as its Docker game
 *   server's after a game migration (092). ufw keys a rule by its port and protocol, so the game's
 *   rule for such a port is that runtime's too: the removal keeps it, under the comment
 *   `opscrew-public-port`, instead of deleting it.
 *
 * `linuxgsm.ts` binds these into the step's parameters, its inspection and its scripts. This module
 * imports nothing from it.
 */
import { LINUXGSM_PORT_FORMATS, type LinuxGsmPortFileFormat } from "@opscrew/contracts";
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import {
  adminEdgeUfwComment,
  EDGE_DIR,
  EDGE_HOST_GATEWAY,
  EDGE_HOST_NETWORK,
  EDGE_HOST_SUBNET,
  UFW_PUBLIC_PORT_COMMENT,
} from "./constants";
import type { ScriptParams } from "./shell";
import { type HostFinding, Sha256Schema } from "./types";

/** The first line of OpsCrew's block at the end of a game's instance config (plan.md D4). */
export const LINUXGSM_PORTS_BEGIN =
  "# opscrew-ports begin (OpsCrew writes this block from the approved plan)";

/** The last line of OpsCrew's block. */
export const LINUXGSM_PORTS_END = "# opscrew-ports end";

/** What every game's ufw comment starts with, before the app's name. */
const UFW_GAME_PORT = "opscrew-game-port ";

/** The ufw comment of a game's public ports on a server OpsCrew created (spec FR-9416). */
export function linuxGsmUfwComment(app: string): string {
  return `${UFW_GAME_PORT}${app}`;
}

/** A LinuxGSM port setting and the port it gets, such as `port` 2466. */
export interface LinuxGsmPortVariable {
  readonly name: string;
  readonly value: number;
}

/** A port's field in the game's own config file (relative to `serverfiles`) and its port. */
export interface LinuxGsmPortFile {
  readonly file: string;
  readonly format: LinuxGsmPortFileFormat;
  readonly pointer: string;
  readonly value: number;
}

/** A game's moved ports for the `linuxgsm` step, from `linuxgsm.ports` and `portOffset`. */
export interface DesiredLinuxGsmPorts {
  /** LinuxGSM settings, written in OpsCrew's block at the end of the instance config. */
  readonly variables: readonly LinuxGsmPortVariable[];
  /** Fields of the game's own config files, written through the ports helper. */
  readonly files: readonly LinuxGsmPortFile[];
  /** The ports helper (`renderLinuxGsmPortsHelper().script`); required with `files`. */
  readonly helper?: string | undefined;
}

/** A LinuxGSM port setting's name, as `linuxgsm.ports` allows it. */
const VARIABLE_RE = /^(?:[a-z][a-z0-9]{0,30})?port$/;

/** A ufw rule for one port (`<port>/<tcp|udp>`). */
const UFW_RULE_RE = /^[1-9]\d{0,4}\/(?:tcp|udp)$/;

/** One inspected admin edge-bridge ufw rule (`<subnet>:<port>`, e.g. `172.30.254.0/28:8080`). */
const ADMIN_EDGE_RULE_RE = /^[0-9a-fA-F:.]+\/\d{1,3}:[1-9]\d{0,4}$/;

const MAX_PORT_TARGETS = 64;
const MAX_UFW_RULES = 32;

/** The most OpsCrew reads of a game's own config file, which its user can write. */
const MAX_CONFIG_BYTES = 1_048_576;

const PortValueSchema = z.number().int().min(1024).max(65535);

const PortFileSchema = z.strictObject({
  file: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (file) =>
        !/[\r\n\\]/.test(file) &&
        !file.includes("\0") &&
        !file.startsWith("/") &&
        file.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
      { message: "must be a plain path relative to serverfiles" },
    ),
  format: z.enum(LINUXGSM_PORT_FORMATS),
  pointer: z
    .string()
    .max(256)
    .regex(/^(?:\/[\x20\x21\x23-\x5b\x5d-\x7e]*){1,8}$/, { message: "must be a JSON Pointer" }),
  value: PortValueSchema,
});

const PortFilesSchema = z
  .array(PortFileSchema)
  .min(1)
  .max(MAX_PORT_TARGETS)
  .refine(
    (files) => new Set(files.map((item) => `${item.file}\0${item.pointer}`)).size === files.length,
    { message: "must not name the same file and pointer twice" },
  );

/** `<uid>:<gid>:<mode>` of a path, as `stat -c '%u:%g:%a'` prints it. */
const StatSchema = z.string().regex(/^\d+:\d+:[0-7]{3,4}$/);

const UfwRuleSchema = z
  .string()
  .regex(UFW_RULE_RE)
  .refine((rule) => Number(rule.split("/")[0]) <= 65535);

const AdminEdgeRuleSchema = z
  .string()
  .regex(ADMIN_EDGE_RULE_RE)
  .refine((rule) => Number(rule.split(":").at(-1)) <= 65535);

/** The `linuxgsm` install step's port parameters: none without ports and public ports. */
export const LINUXGSM_PORT_PARAMS = {
  /** The managed LinuxGSM settings and their values: `port=2466 queryport=2467`. */
  portVariables: z.string().optional(),
  /** The file targets as JSON: `[{"file":…,"format":…,"pointer":…,"value":…}]`. */
  portFiles: z.string().optional(),
  /** The ports helper, which reaches the server on standard input, and its SHA-256. */
  portsHelper: z.string().min(1).max(262_144).optional(),
  portsHelperSha256: Sha256Schema.optional(),
  /** File targets and no agent already bringing Node.js: the step installs `nodejs`. */
  installNodejs: z.literal(true).optional(),
  /**
   * On a server OpsCrew created: the public ports (`2466/udp 2467/udp`) and their ufw comment. An
   * empty list deletes the comment's rules, for a game whose last public port was removed.
   */
  ufwPublicPorts: z.string().optional(),
  ufwComment: z.string().optional(),
  /**
   * Public admin page TCP ports on a native LinuxGSM game host (feature 120 wave 2, FR-12009):
   * allowed in ufw ONLY from the dedicated `opscrew-edge-host` fixed-subnet Docker network (never
   * other containers and never the internet), under `adminEdgeComment` (`opscrew-admin-edge-<app>`).
   * An empty string deletes stale rules and edge site files after `public` is removed (B3).
   */
  adminEdgePorts: z.string().optional(),
  adminEdgeComment: z.string().optional(),
  /**
   * Set when `adminEdgePorts` is `""` (removing stale native ufw rules) while a companion public
   * admin page still uses `/srv/edge/sites/<app>.*`, so edge site files are preserved (Round-2 B2).
   */
  adminEdgeKeepSite: z.literal(true).optional(),
};

const PortParamsSchema = z.object(LINUXGSM_PORT_PARAMS);
export type LinuxGsmPortParams = z.infer<typeof PortParamsSchema>;

/** The settings of a `portVariables` parameter, or why it is invalid. */
function parseVariables(text: string): LinuxGsmPortVariable[] | string {
  const variables = text.split(" ").map((word) => {
    const at = word.indexOf("=");
    return { name: word.slice(0, at), value: Number(word.slice(at + 1)) };
  });
  if (variables.length > MAX_PORT_TARGETS) return `at most ${MAX_PORT_TARGETS} settings`;
  for (const variable of variables) {
    if (!VARIABLE_RE.test(variable.name)) return `"${variable.name}" is no LinuxGSM port setting`;
    if (!PortValueSchema.safeParse(variable.value).success) {
      return `${variable.name} must be a port from 1024 to 65535`;
    }
  }
  if (new Set(variables.map((item) => item.name)).size !== variables.length) {
    return "a setting is listed twice";
  }
  if (formatVariables(variables) !== text) return "not in OpsCrew's form name=port";
  return variables;
}

function formatVariables(variables: readonly LinuxGsmPortVariable[]): string {
  return variables.map((item) => `${item.name}=${item.value}`).join(" ");
}

/** The targets of a `portFiles` parameter, or why it is invalid. */
function parseFiles(text: string): LinuxGsmPortFile[] | string {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return "not JSON";
  }
  const parsed = PortFilesSchema.safeParse(json);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? "invalid";
  if (formatFiles(parsed.data) !== text) return "not in OpsCrew's form";
  return parsed.data;
}

function formatFiles(files: readonly LinuxGsmPortFile[]): string {
  return JSON.stringify(
    files.map(({ file, format, pointer, value }) => ({ file, format, pointer, value })),
  );
}

/** The rules of a `ufwPublicPorts` parameter, or why it is invalid. */
function parseUfwRules(text: string): string[] | string {
  if (text === "") return "no port";
  const rules = text.split(" ");
  if (rules.length > MAX_UFW_RULES) return `at most ${MAX_UFW_RULES} ports`;
  if (!rules.every((rule) => UfwRuleSchema.safeParse(rule).success)) {
    return "must be <port>/tcp or <port>/udp, separated by spaces";
  }
  if (new Set(rules).size !== rules.length) return "a port is listed twice";
  return rules;
}

/** The TCP ports of an `adminEdgePorts` parameter, or why it is invalid. */
function parseAdminEdgePorts(text: string): number[] | string {
  if (text === "") return "no port";
  const words = text.split(" ");
  if (words.length > MAX_UFW_RULES) return `at most ${MAX_UFW_RULES} ports`;
  const ports: number[] = [];
  for (const word of words) {
    if (!/^[1-9][0-9]{0,4}$/.test(word)) return "must be TCP port numbers separated by spaces";
    const port = Number(word);
    if (port < 1 || port > 65535) return "must be TCP ports from 1 to 65535";
    if (port === 22 || port === 80 || port === 443) return `${port} is reserved`;
    ports.push(port);
  }
  if (new Set(ports).size !== ports.length) return "a port is listed twice";
  return ports;
}

/** Checks the port parameters together: each well formed, the helper's digest, the ufw comment. */
export function checkLinuxGsmPortParams(
  p: LinuxGsmPortParams & { readonly app: string },
  ctx: z.core.$RefinementCtx,
): void {
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [path], message });
  if (p.portVariables !== undefined) {
    const parsed = parseVariables(p.portVariables);
    if (typeof parsed === "string") issue("portVariables", parsed);
  }
  if (p.portFiles !== undefined) {
    const parsed = parseFiles(p.portFiles);
    if (typeof parsed === "string") issue("portFiles", parsed);
  }
  const files = p.portFiles !== undefined;
  if (files !== (p.portsHelper !== undefined) || files !== (p.portsHelperSha256 !== undefined)) {
    issue("portsHelper", "the ports helper and its SHA-256 come with file targets, and only then");
  } else if (p.portsHelper !== undefined && sha256Hex(p.portsHelper) !== p.portsHelperSha256) {
    issue("portsHelperSha256", "portsHelperSha256 does not match the ports helper");
  }
  if (p.installNodejs === true && !files) {
    issue("installNodejs", "nodejs is installed only for the ports helper's file targets");
  }
  if ((p.ufwPublicPorts === undefined) !== (p.ufwComment === undefined)) {
    issue("ufwComment", "the public ports and their ufw comment come together");
  }
  // Empty: only the rules under the game's comment are deleted, which it no longer needs.
  if (p.ufwPublicPorts !== undefined && p.ufwPublicPorts !== "") {
    const parsed = parseUfwRules(p.ufwPublicPorts);
    if (typeof parsed === "string") issue("ufwPublicPorts", parsed);
  }
  if (p.ufwComment !== undefined && p.ufwComment !== linuxGsmUfwComment(p.app)) {
    issue("ufwComment", `must be "${linuxGsmUfwComment(p.app)}", the game's own comment`);
  }
  if ((p.adminEdgePorts === undefined) !== (p.adminEdgeComment === undefined)) {
    issue("adminEdgeComment", "the admin edge ports and their ufw comment come together");
  }
  if (p.adminEdgePorts !== undefined && p.adminEdgePorts !== "") {
    const parsed = parseAdminEdgePorts(p.adminEdgePorts);
    if (typeof parsed === "string") issue("adminEdgePorts", parsed);
  }
  if (p.adminEdgeComment !== undefined && p.adminEdgeComment !== adminEdgeUfwComment(p.app)) {
    issue("adminEdgeComment", `must be "${adminEdgeUfwComment(p.app)}", the game's own comment`);
  }
  if (p.adminEdgeKeepSite === true && p.adminEdgePorts !== "") {
    issue(
      "adminEdgeKeepSite",
      "is set only when removing native admin edge ufw rules while keeping companion edge sites",
    );
  }
}

/** Why a removal's `retainPorts` parameter is invalid; undefined when it is valid. */
export function retainPortsIssue(text: string): string | undefined {
  const parsed = parseUfwRules(text);
  return typeof parsed === "string" ? parsed : undefined;
}

/**
 * The removal's `retainPorts` for `ports` (`2456/udp`); undefined for none, so the step and its
 * hash stay as they were. @throws OpsCrewError on an invalid port.
 */
export function retainPortsParam(ports: readonly string[] | undefined): string | undefined {
  if (ports === undefined || ports.length === 0) return undefined;
  const text = ports.join(" ");
  const issue = retainPortsIssue(text);
  if (issue !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid ports to keep allowed in ufw (${issue}).`);
  }
  return text;
}

/** The removal's script parameters for `retainPorts`: none without it. */
export function retainPortsScriptParams(retainPorts: string | undefined): ScriptParams {
  return retainPorts === undefined
    ? {}
    : { RETAIN_PORTS: retainPorts, RETAIN_COMMENT: UFW_PUBLIC_PORT_COMMENT };
}

/** The removal title's words for `retainPorts`: "" without it. */
export function retainPortsTitle(retainPorts: string | undefined): string {
  return retainPorts === undefined
    ? ""
    : `; ufw keeps allowing ${listText(retainPorts.split(" "))}, which the app still serves, under the comment "${UFW_PUBLIC_PORT_COMMENT}"`;
}

/**
 * Shell snippet for `linuxgsm` removal: deletes any ufw edge-bridge rules under
 * `$ADMIN_EDGE_COMMENT` (`opscrew-admin-edge-<app>`), leaving all other ufw rules untouched.
 */
export const ADMIN_EDGE_OWN_FUNCTION = `admin_edge_own() {
  command -v ufw >/dev/null 2>&1 || return 0
  ufw show added 2>/dev/null | sed -n "s/^ufw allow \\(from [^ ]* to any port [0-9]* proto tcp\\) comment '$ADMIN_EDGE_COMMENT'\\$/\\1/p" | sort
}`;

/**
 * Shell helpers to detect and remove a native game's edge site files in `$EDGE_DIR/sites` (B3, L6)
 * under the shared `$EDGE_DIR/.lock` and reload the running edge proxy (failing if a running proxy
 * rejects the reload, Round-2 L3).
 */
export const ADMIN_EDGE_SITE_FUNCTIONS = `admin_edge_sites_present() {
  for _f in "$EDGE_DIR/sites/$APP".caddy "$EDGE_DIR/sites/$APP".conf "$EDGE_DIR/sites/$APP".vhconf "$EDGE_DIR/sites/$APP".vhost "$EDGE_DIR/sites/$APP".map "$EDGE_DIR/sites/$APP".additions "$EDGE_DIR/sites/$APP"_admin_*.vhconf; do
    if [ -e "$_f" ] || [ -L "$_f" ]; then return 0; fi
  done
  return 1
}
admin_edge_remove_sites() {
  # Nothing to remove: root must not be the first to make the lock, which deploys open as their user.
  admin_edge_sites_present || return 0
  (
    if command -v flock >/dev/null 2>&1; then flock 9; fi
    _had=0
    for _f in "$EDGE_DIR/sites/$APP".caddy "$EDGE_DIR/sites/$APP".conf "$EDGE_DIR/sites/$APP".vhconf "$EDGE_DIR/sites/$APP".vhost "$EDGE_DIR/sites/$APP".map "$EDGE_DIR/sites/$APP".additions "$EDGE_DIR/sites/$APP"_admin_*.vhconf; do
      if [ -e "$_f" ] || [ -L "$_f" ]; then
        rm -f "$_f"
        _had=1
      fi
    done
    if [ "$_had" = 1 ] && [ -f "$EDGE_DIR/compose.yaml" ] && command -v docker >/dev/null 2>&1; then
      _proxy=$(sed -n 's/^x-opscrew-edge-proxy: //p' "$EDGE_DIR/compose.yaml" 2>/dev/null || true)
      case "$_proxy" in
        caddy)
          if [ -n "$(docker compose -p opscrew-edge -f "$EDGE_DIR/compose.yaml" ps -q --status running caddy 2>/dev/null || true)" ]; then
            docker compose -p opscrew-edge -f "$EDGE_DIR/compose.yaml" exec -T caddy curl -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load </dev/null >/dev/null || fail "Removed $APP's edge site files from $EDGE_DIR/sites, but reloading Caddy failed."
          fi ;;
        nginx)
          if [ -n "$(docker compose -p opscrew-edge -f "$EDGE_DIR/compose.yaml" ps -q --status running nginx 2>/dev/null || true)" ]; then
            docker compose -p opscrew-edge -f "$EDGE_DIR/compose.yaml" exec -T nginx sh -c 'nginx -t -q && nginx -s reload' </dev/null >/dev/null || fail "Removed $APP's edge site files from $EDGE_DIR/sites, but reloading nginx failed."
          fi ;;
        openlitespeed)
          if [ -n "$(docker compose -p opscrew-edge -f "$EDGE_DIR/compose.yaml" ps -q --status running openlitespeed 2>/dev/null || true)" ]; then
            docker compose -p opscrew-edge -f "$EDGE_DIR/compose.yaml" exec -T openlitespeed sh /etc/opscrew/reload.sh </dev/null >/dev/null || fail "Removed $APP's edge site files from $EDGE_DIR/sites, but reloading OpenLiteSpeed failed."
          fi ;;
      esac
    fi
  ) 9>"$EDGE_DIR/.lock"
}`;

export const LINUXGSM_ADMIN_EDGE_UFW_REMOVAL = `admin_edge_own | while IFS= read -r rule; do
  [ -n "$rule" ] || continue
  ufw --force delete allow $rule >/dev/null
done`;

export const LINUXGSM_ADMIN_EDGE_UFW_VERIFY =
  '[ -z "$(admin_edge_own)" ] || fail "ufw still has admin edge-bridge rules under the comment $ADMIN_EDGE_COMMENT." 5';

export const LINUXGSM_ADMIN_EDGE_SITE_VERIFY =
  '! admin_edge_sites_present || fail "Edge site files for $APP still exist in $EDGE_DIR/sites." 5';

/**
 * The removal's apply line for the game's ufw rules: it deletes every rule under the game's own
 * comment; with `retain` (`$RETAIN_PORTS`), a port listed there keeps its rule, which ufw relabels
 * to `$RETAIN_COMMENT` in place (the same port and protocol are one rule), so it is never closed.
 */
export function linuxGsmUfwRemoval(retain: boolean): string {
  const remove = 'ufw --force delete allow "$r" >/dev/null';
  if (!retain) return `for r in $(ufw_rules own); do ${remove}; done`;
  return `for r in $(ufw_rules own); do
  case " $RETAIN_PORTS " in
    *" $r "*) ufw allow "$r" comment "$RETAIN_COMMENT" >/dev/null ;;
    *) ${remove} ;;
  esac
done`;
}

/**
 * The removal's verify line for the game's ufw rules: none is left under its own comment. With
 * `retain`, a port of `$RETAIN_PORTS` still under it passes with a warning: ufw still allows it and
 * only skipped the relabel ("Skipping adding existing rule"). It is never deleted and added again,
 * which would close the port meanwhile.
 */
export function linuxGsmUfwVerify(retain: boolean): string {
  const fail = 'fail "ufw still has rules under the comment $UFW_COMMENT." 5';
  if (!retain) return `[ -z "$(ufw_rules own)" ] || ${fail}`;
  return `for r in $(ufw_rules own); do
  case " $RETAIN_PORTS " in
    *" $r "*) printf 'opscrew: warning: ufw still allows %s under the comment %s: it kept the rule and skipped relabelling it to %s.\\n' "$r" "$UFW_COMMENT" "$RETAIN_COMMENT" >&2 ;;
    *) ${fail} ;;
  esac
done`;
}

/** Validated `portVariables` text for `variables`. @throws OpsCrewError on an invalid setting. */
export function portVariablesParam(variables: readonly LinuxGsmPortVariable[]): string {
  const text = formatVariables(variables);
  const parsed = parseVariables(text);
  if (typeof parsed === "string") {
    throw new OpsCrewError("INVALID_INPUT", `Invalid LinuxGSM port settings (${parsed}).`);
  }
  return text;
}

/** Validated `portFiles` JSON for `files`. @throws OpsCrewError on an invalid target. */
export function portFilesParam(files: readonly LinuxGsmPortFile[]): string {
  const text = formatFiles(files);
  const parsed = parseFiles(text);
  if (typeof parsed === "string") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid port fields of the game's config (${parsed}).`,
    );
  }
  return text;
}

/**
 * The step's port parameters for `ports` and, on a server OpsCrew created, `ufwPublicPorts`; none
 * for a plan without either, so its parameters and hash stay as they were. A game there without
 * public ports (`ufwPublicPorts: []`) gets an empty list while ufw still has rules under its own
 * comment (`ufwOwn`, as inspected), so the step deletes them. `agentBringsNodejs`:
 * the game's agent, already on the server, brings Node.js, so the step installs no `nodejs`.
 */
export function linuxGsmPortParams(input: {
  app: string;
  ports?: DesiredLinuxGsmPorts | undefined;
  ufwPublicPorts?: readonly string[] | undefined;
  ufwOwn?: readonly string[] | undefined;
  adminEdgePorts?: readonly number[] | undefined;
  adminEdgeOwn?: readonly string[] | undefined;
  adminEdgeSite?: boolean | undefined;
  /**
   * True when the app still has a companion public admin page (so `/srv/edge/sites/<app>.*` is
   * live and must not be treated as stale or deleted when removing native ufw rules, Round-2 B2).
   */
  keepAdminEdgeSite?: boolean | undefined;
  agentBringsNodejs: boolean;
}): LinuxGsmPortParams {
  const variables = input.ports?.variables ?? [];
  const files = input.ports?.files ?? [];
  const helper = input.ports?.helper;
  if (files.length > 0 && helper === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The game's port fields are written through the ports helper: pass ports.helper with ports.files.",
    );
  }
  const ufw = input.ufwPublicPorts ?? [];
  const stale = input.ufwPublicPorts !== undefined && (input.ufwOwn ?? []).length > 0;
  const adminEdge = input.adminEdgePorts ?? [];
  const keepSite = input.keepAdminEdgeSite === true;
  const staleAdminEdge =
    input.adminEdgePorts !== undefined &&
    ((input.adminEdgeOwn ?? []).length > 0 || (!keepSite && input.adminEdgeSite === true));
  return {
    ...(variables.length > 0 ? { portVariables: portVariablesParam(variables) } : {}),
    ...(files.length > 0 && helper !== undefined
      ? {
          portFiles: portFilesParam(files),
          portsHelper: helper,
          portsHelperSha256: sha256Hex(helper),
          ...(input.agentBringsNodejs ? {} : { installNodejs: true as const }),
        }
      : {}),
    ...(ufw.length > 0 || stale
      ? { ufwPublicPorts: ufw.join(" "), ufwComment: linuxGsmUfwComment(input.app) }
      : {}),
    ...(adminEdge.length > 0 || staleAdminEdge
      ? {
          adminEdgePorts: [...new Set(adminEdge)].sort((a, b) => a - b).join(" "),
          adminEdgeComment: adminEdgeUfwComment(input.app),
          ...(adminEdge.length === 0 && keepSite ? { adminEdgeKeepSite: true as const } : {}),
        }
      : {}),
  };
}

/** Where the step reads and writes a game's ports on the server. */
export interface LinuxGsmPortPaths {
  /** The instance config, `<home>/lgsm/config-lgsm/<script>/<script>.cfg`. */
  readonly config: string;
  /** `secrets-<script>.cfg` beside it. */
  readonly secrets: string;
  /** The root-owned ports helper. */
  readonly helper: string;
}

/**
 * The scripts' parameters for the port parameters `p`: only those it has, so the scripts of a plan
 * without ports and public ports stay as they were.
 */
export function linuxGsmPortScriptParams(
  p: LinuxGsmPortParams,
  paths: LinuxGsmPortPaths,
): ScriptParams {
  const names = p.portVariables?.split(" ").map((word) => word.slice(0, word.indexOf("=")));
  return {
    ...(p.portVariables === undefined
      ? {}
      : {
          PORT_VARS: p.portVariables,
          PORT_NAMES: names?.join(" ") ?? "",
          PORTS_CONFIG: paths.config,
          PORTS_SECRETS: paths.secrets,
          PORTS_BEGIN: LINUXGSM_PORTS_BEGIN,
          PORTS_END: LINUXGSM_PORTS_END,
        }),
    ...(p.portFiles === undefined
      ? {}
      : {
          PORT_FILES: p.portFiles,
          PORTS_HELPER_PATH: paths.helper,
          ...(p.portsHelperSha256 === undefined ? {} : { PORTS_HELPER_SHA: p.portsHelperSha256 }),
        }),
    ...(p.ufwPublicPorts === undefined || p.ufwComment === undefined
      ? {}
      : { UFW_PORTS: p.ufwPublicPorts, UFW_COMMENT: p.ufwComment }),
    ...(p.adminEdgePorts === undefined || p.adminEdgeComment === undefined
      ? {}
      : {
          ADMIN_EDGE_PORTS: p.adminEdgePorts,
          ADMIN_EDGE_COMMENT: p.adminEdgeComment,
          EDGE_DIR,
          EDGE_HOST_NETWORK,
          EDGE_HOST_SUBNET,
          EDGE_HOST_GATEWAY,
        }),
  };
}

/**
 * `ufw_rules open|own`: the ports ufw allows (`allow <port>/<proto>`, with any comment or none, but
 * never one open only under another game's comment: that game's step deletes its rule), or those
 * under the game's own comment (`$UFW_COMMENT`), separated by spaces. Runs as root.
 */
export const UFW_RULES_FUNCTION = `ufw_rules() {
  command -v ufw >/dev/null 2>&1 || return 0
  ufw show added 2>/dev/null | awk -v kind="$1" -v own="$UFW_COMMENT" '
    BEGIN { q = sprintf("%c", 39) }
    $1 == "ufw" && $2 == "allow" && $3 ~ /^[0-9]+\\/(tcp|udp)$/ {
      rest = substr($0, length($1 " " $2 " " $3) + 1)
      mine = (rest == (" comment " q own q))
      other = (!mine && index(rest, " comment " q "${UFW_GAME_PORT}") == 1)
      if (kind == "own" ? mine : (rest == "" || (index(rest, " comment ") == 1 && !other))) printf "%s ", $3
    }' || true
}`;

/**
 * `ports_config` prints the instance config as the step leaves it: the owner's lines without an
 * earlier block, then OpsCrew's (the block alone for a missing file); fails on a block without its
 * end line. `ports_block_ok` says whether the file is that already. `ports_secrets` prints the
 * managed settings `secrets-<script>.cfg` assigns, names only. The game user owns these files, so
 * `ports_read` reads each as the game user, in time and up to 1 MiB: a larger one counts as unreadable.
 */
const BLOCK_FUNCTIONS = `ports_read() {
  runuser -u "$GAME_USER" -- timeout -k 2s 10s /bin/sh -c '[ -f "$1" ] && [ "$(stat -c %s "$1")" -le ${MAX_CONFIG_BYTES} ] || exit 1; exec head -c ${MAX_CONFIG_BYTES} "$1"' opscrew "$1" </dev/null
}
ports_config() {
  if [ -e "$PORTS_CONFIG" ] || [ -L "$PORTS_CONFIG" ]; then
    [ -f "$PORTS_CONFIG" ] || return 1
    text=$(ports_read "$PORTS_CONFIG" && echo x) || return 1
    printf '%s' "\${text%x}" | awk -v b="$PORTS_BEGIN" -v e="$PORTS_END" '
      $0 == b { skip = 1; next }
      skip { if ($0 == e) skip = 0; next }
      { print }
      END { exit skip ? 3 : 0 }' || return 1
  fi
  printf '%s\\n' "$PORTS_BEGIN"
  for v in $PORT_VARS; do printf '%s="%s"\\n' "\${v%%=*}" "\${v#*=}"; done
  printf '%s\\n' "$PORTS_END"
}
ports_block_ok() {
  [ -f "$PORTS_CONFIG" ] && [ ! -L "$PORTS_CONFIG" ] || return 1
  want=$(ports_config && echo x) || return 1
  have=$(ports_read "$PORTS_CONFIG" && echo x) || return 1
  [ "$want" = "$have" ]
}
ports_secrets() {
  [ -e "$PORTS_SECRETS" ] || [ -L "$PORTS_SECRETS" ] || return 0
  [ -f "$PORTS_SECRETS" ] || return 1
  text=$(ports_read "$PORTS_SECRETS" && echo x) || return 1
  printf '%s' "\${text%x}" | awk -v names=" $PORT_NAMES " '
    { line = $0; sub(/^[ \\t]+/, "", line); sub(/^export[ \\t]+/, "", line)
      i = index(line, "="); if (i < 2) next
      name = substr(line, 1, i - 1)
      if (index(names, " " name " ") && !(name in seen)) { seen[name] = 1; out = out sep name; sep = "," } }
    END { print out }'
}`;

/** The helper's check-mode answer when every field already holds its port. */
const FILES_IN_PLACE = '{"ok":true,"mode":"check","differing":[]}';

/**
 * `ports_helper check|write` runs the ports helper with Node as the game user on the file targets
 * and prints its one-line JSON answer (nothing when it gave none). `ports_files_ok` says whether
 * the approved helper is there and every field holds its port. `ports_error` is a failed answer's
 * message, which names the file and pointer and never a value.
 */
const HELPER_FUNCTIONS = `ports_helper() {
  printf '{"mode":"%s","targets":%s}' "$1" "$PORT_FILES" |
    runuser -u "$GAME_USER" -- timeout -k 2s 20s /bin/sh -c 'cd / && exec /usr/bin/node "$1" "$2"' opscrew "$PORTS_HELPER_PATH" "$HOME_DIR/serverfiles" 2>&1 |
    grep '^{"ok":' | head -n 1
}
ports_files_ok() {
  [ -f "$PORTS_HELPER_PATH" ] && [ ! -L "$PORTS_HELPER_PATH" ] || return 1
  [ "$(stat -c '%u:%g:%a' "$PORTS_HELPER_PATH")" = 0:0:755 ] || return 1
  [ "$(sha256sum "$PORTS_HELPER_PATH" | awk '{print $1}')" = "$PORTS_HELPER_SHA" ] || return 1
  [ "$(ports_helper check)" = '${FILES_IN_PLACE}' ]
}
ports_error() {
  printf '%s\\n' "$1" | sed -n 's/^{"ok":false,"code":"[^"]*","error":"\\([^"]*\\)".*/\\1/p'
}`;

/** The shell lines a step with the port parameters `p` adds to its scripts; "" for none. */
export interface LinuxGsmPortScripts {
  /** Shell functions, before the check, apply and verify bodies. */
  readonly functions: string;
  /** Check lines, which clear `ok` when anything differs. */
  readonly check: string;
  /**
   * Apply lines first of all: the helper from standard input, before anything else reads it, then
   * a check that ufw is there, before anything stops.
   */
  readonly applyStart: string;
  /**
   * Apply lines after the install: check; stop a running game when a port changes (from then on, a
   * failure starts it again); write.
   */
  readonly applyPorts: string;
  /** Apply lines before the game starts: its ufw rules. */
  readonly applyUfw: string;
  /** Verify lines. */
  readonly verify: string;
}

/** Ends non-empty shell text with a line break, so it slots in before a line. */
function lines(text: string): string {
  return text === "" ? "" : `${text}\n`;
}

/** Apply lines that stop a running game to `why`; one that ran starts again after a failure. */
export function stopGameLines(why: string): string {
  return [
    '  if systemctl is-active --quiet "$UNIT_NAME" 2>/dev/null; then',
    "    # A failure from here to the start below starts a game that ran again, or says it is stopped.",
    `    trap 'rc=$?; [ "$rc" = 0 ] || systemctl start "$UNIT_NAME" >/dev/null 2>&1 || echo "opscrew: The game is stopped now: $UNIT_NAME did not start again after this failure. Run the command again, which starts it." >&2; exit "$rc"' EXIT`,
    "    trap 'exit 1' HUP INT TERM",
    '    systemctl stop "$UNIT_NAME" ||',
    `      fail "Could not stop $UNIT_NAME to ${why}. Check its journal, then run the command again."`,
    "  fi",
  ].join("\n");
}

/** The check, apply and verify lines of a `linuxgsm` install step with the port parameters `p`. */
export function linuxGsmPortScripts(p: LinuxGsmPortParams): LinuxGsmPortScripts {
  const vars = p.portVariables !== undefined;
  const files = p.portFiles !== undefined;
  const ufw = p.ufwPublicPorts !== undefined;
  const adminEdge = p.adminEdgePorts !== undefined;
  const adminEdgeRemoving = p.adminEdgePorts === "";
  const adminEdgeRemoveSites = adminEdgeRemoving && p.adminEdgeKeepSite !== true;
  const adminEdgeHelpers = `admin_edge_subnet() {
  docker network inspect "$EDGE_HOST_NETWORK" --format '{{(index .IPAM.Config 0).Subnet}}' 2>/dev/null || true
}
${ADMIN_EDGE_OWN_FUNCTION}
${adminEdgeRemoveSites ? ADMIN_EDGE_SITE_FUNCTIONS : ""}`.trim();
  const functions = [
    ...(vars ? [BLOCK_FUNCTIONS] : []),
    ...(files ? [HELPER_FUNCTIONS] : []),
    ...(ufw ? [UFW_RULES_FUNCTION] : []),
    ...(adminEdge ? [adminEdgeHelpers] : []),
  ].join("\n");
  const secretsCheck = `found=$(ports_secrets) || found=unreadable
[ -z "$found" ] || ok=0
ports_block_ok || ok=0`;
  const ufwCheck = `open=" $(ufw_rules open)"
for r in $UFW_PORTS; do case "$open " in *" $r "*) ;; *) ok=0 ;; esac; done
for r in $(ufw_rules own); do case " $UFW_PORTS " in *" $r "*) ;; *) ok=0 ;; esac; done`;
  const adminEdgeCheck = adminEdgeRemoving
    ? [
        '[ -z "$(admin_edge_own)" ] || ok=0',
        ...(adminEdgeRemoveSites ? ["! admin_edge_sites_present || ok=0"] : []),
      ].join("\n")
    : `subnet=$(admin_edge_subnet)
if [ "$subnet" != "$EDGE_HOST_SUBNET" ]; then
  ok=0
else
  want_edge=$(for p in $ADMIN_EDGE_PORTS; do echo "from $EDGE_HOST_SUBNET to any port $p proto tcp"; done | sort)
  [ "$(admin_edge_own)" = "$want_edge" ] || ok=0
fi`;
  const check = [
    ...(vars ? [secretsCheck] : []),
    ...(files ? ["ports_files_ok || ok=0"] : []),
    ...(ufw ? [ufwCheck] : []),
    ...(adminEdge ? [adminEdgeCheck] : []),
  ].join("\n");

  const applyStart = [
    ...(files
      ? [
          `ports_helper_b64=''
IFS= read -r ports_helper_b64 || fail "The ports helper did not reach the server. Run the command again."`,
        ]
      : []),
    ...(ufw
      ? [
          `command -v ufw >/dev/null 2>&1 ||
  fail "ufw is not installed on this server, so OpsCrew cannot open the game's ports in it. Install ufw, then run the command again."`,
        ]
      : []),
  ].join("\n");
  const secretsApply = `found=$(ports_secrets) ||
  fail "OpsCrew could not read $PORTS_SECRETS as $GAME_USER. Check that it is a readable file of at most 1 MiB, then run the command again."
[ -z "$found" ] ||
  fail "$PORTS_SECRETS sets $found, which OpsCrew writes in $PORTS_CONFIG for this game's ports. LinuxGSM reads $PORTS_SECRETS last, so its value would win: remove those lines from it (keep the others), then run the command again."
ports_block_ok || ports_differ=1`;
  const helperApply = `install -d -m 0755 -o root -g root "$LIBEXEC_DIR"
[ ! -L "$PORTS_HELPER_PATH" ] && [ ! -d "$PORTS_HELPER_PATH" ] || fail "Refusing an unsafe $PORTS_HELPER_PATH."
tmp_ports="$PORTS_HELPER_PATH.tmp.$$"
rm -f "$tmp_ports"
printf '%s' "$ports_helper_b64" | base64 -d > "$tmp_ports"
[ "$(sha256sum "$tmp_ports" | awk '{print $1}')" = "$PORTS_HELPER_SHA" ] || { rm -f "$tmp_ports"; fail "The ports helper does not match the approved plan's hash. Make and approve a fresh host plan."; }
chown root:root "$tmp_ports"
chmod 0755 "$tmp_ports"
mv -f "$tmp_ports" "$PORTS_HELPER_PATH"
runuser -u "$GAME_USER" -- /bin/sh -c 'cd / && exec /usr/bin/node -e "$1"' opscrew '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 18 || (major === 18 && minor < 15)) process.exit(1);
' </dev/null >/dev/null 2>&1 ||
  fail "The ports helper needs Node.js 18.15 or newer at /usr/bin/node. Upgrade Node.js on this server, then run the command again."
checked=$(ports_helper check)
case "$checked" in
  '${FILES_IN_PLACE}') ;;
  '{"ok":true,"mode":"check",'*) ports_differ=1 ;;
  *)
    reason=$(ports_error "$checked")
    fail "OpsCrew could not check the game's ports in its config files: \${reason:-the ports helper gave no answer}. Check the files and pointers linuxgsm.ports names, then run the command again."
    ;;
esac`;
  const blockWrite = `want=$(ports_config && echo x) ||
  fail "OpsCrew could not read $PORTS_CONFIG as $GAME_USER, it is larger than 1 MiB, or its OpsCrew block has no end line. Fix the file, then run the command again."
printf '%s' "\${want%x}" | runuser -u "$GAME_USER" -- /bin/sh -c 'umask 027 && mkdir -p "$(dirname "$1")" && tmp="$1.opscrew.$$" && rm -f "$tmp" && cat > "$tmp" && { [ ! -f "$1" ] || chmod "$(stat -c %a "$1")" "$tmp"; } && mv -f "$tmp" "$1"' opscrew "$PORTS_CONFIG" ||
  fail "Could not write $PORTS_CONFIG as $GAME_USER. Check its folder, then run the command again."`;
  const filesWrite = `written=$(ports_helper write)
case "$written" in
  '{"ok":true,"mode":"write",'*) ;;
  *)
    reason=$(ports_error "$written")
    fail "OpsCrew could not write the game's ports in its config files: \${reason:-the ports helper gave no answer}. Check the files, then run the command again."
    ;;
esac`;
  const applyPorts =
    vars || files
      ? [
          "# The game's ports (feature 094): checked before anything stops, written as the game user while it is stopped.",
          "ports_differ=0",
          ...(vars ? [secretsApply] : []),
          ...(files ? [helperApply] : []),
          'if [ "$ports_differ" = 1 ]; then',
          stopGameLines("change the game's ports"),
          ...(vars ? [blockWrite] : []),
          ...(files ? [filesWrite] : []),
          "fi",
        ].join("\n")
      : "";
  const applyUfw = ufw
    ? `# The game's public ports in ufw, under its own comment. A port another game's rule still opens
# becomes this game's: ufw keeps one rule per port and protocol and changes its comment, or, when
# it skips that, the rule is made anew, so the other game's step no longer deletes it.
open=" $(ufw_rules open)"
for r in $UFW_PORTS; do
  case "$open " in *" $r "*) continue ;; esac
  ufw allow "$r" comment "$UFW_COMMENT" >/dev/null
  case " $(ufw_rules own)" in *" $r "*) continue ;; esac
  ufw --force delete allow "$r" >/dev/null
  ufw allow "$r" comment "$UFW_COMMENT" >/dev/null ||
    fail "ufw could not add the rule for $r again, so $r is closed now. Run the command again, which opens it."
done
for r in $(ufw_rules own); do
  case " $UFW_PORTS " in *" $r "*) ;; *) ufw --force delete allow "$r" >/dev/null ;; esac
done`
    : "";
  const applyAdminEdge = adminEdge
    ? adminEdgeRemoving
      ? [
          adminEdgeRemoveSites
            ? "# Remove stale admin page edge-bridge ufw rules and edge site files after public was removed (B3)."
            : "# Remove stale native admin page edge-bridge ufw rules while preserving companion edge site files (B2).",
          LINUXGSM_ADMIN_EDGE_UFW_REMOVAL,
          ...(adminEdgeRemoveSites ? ["admin_edge_remove_sites"] : []),
        ].join("\n")
      : `# Allow only the dedicated opscrew-edge-host Docker network (fixed subnet, joined ONLY by the front edge proxy — never other containers and never the internet) to reach this game's public admin page ports (FR-12009, B2).
command -v ufw >/dev/null 2>&1 ||
  fail "ufw is not installed on this server, so OpsCrew cannot keep the game's admin page port closed around the edge. Install ufw, then run the command again."
docker network inspect "$EDGE_HOST_NETWORK" >/dev/null 2>&1 ||
  docker network create --subnet "$EDGE_HOST_SUBNET" --gateway "$EDGE_HOST_GATEWAY" "$EDGE_HOST_NETWORK" >/dev/null
edge_subnet=$(admin_edge_subnet)
if [ "$edge_subnet" != "$EDGE_HOST_SUBNET" ]; then
  fail "The $EDGE_HOST_NETWORK Docker network has subnet \${edge_subnet:-none} instead of the expected $EDGE_HOST_SUBNET; nothing was opened for the admin page. Remove or recreate $EDGE_HOST_NETWORK with --subnet $EDGE_HOST_SUBNET --gateway $EDGE_HOST_GATEWAY, then run the command again."
fi
want_edge=$(for p in $ADMIN_EDGE_PORTS; do echo "from $EDGE_HOST_SUBNET to any port $p proto tcp"; done | sort)
admin_edge_own | while IFS= read -r rule; do
  [ -n "$rule" ] || continue
  printf '%s\\n' "$want_edge" | grep -qxF "$rule" || ufw --force delete allow $rule >/dev/null
done
printf '%s\\n' "$want_edge" | while IFS= read -r rule; do
  [ -n "$rule" ] || continue
  admin_edge_own | grep -qxF "$rule" || ufw allow $rule comment "$ADMIN_EDGE_COMMENT" >/dev/null
done`
    : "";
  const verify = [
    ...(vars
      ? [
          `found=$(ports_secrets) || found=unreadable
[ -z "$found" ] || fail "$PORTS_SECRETS sets the game's port settings ($found)." 5
ports_block_ok || fail "$PORTS_CONFIG does not end with the approved ports block." 5`,
        ]
      : []),
    ...(files
      ? [
          'ports_files_ok || fail "The ports helper or the ports in the game\'s config files differ from the approved plan." 5',
        ]
      : []),
    ...(ufw
      ? [
          `open=" $(ufw_rules open)"
for r in $UFW_PORTS; do case "$open " in *" $r "*) ;; *) fail "ufw does not allow $r." 5 ;; esac; done
for r in $(ufw_rules own); do case " $UFW_PORTS " in *" $r "*) ;; *) fail "ufw still allows $r under $UFW_COMMENT." 5 ;; esac; done`,
        ]
      : []),
    ...(adminEdge
      ? adminEdgeRemoving
        ? [
            LINUXGSM_ADMIN_EDGE_UFW_VERIFY,
            ...(adminEdgeRemoveSites ? [LINUXGSM_ADMIN_EDGE_SITE_VERIFY] : []),
          ]
        : [
            `edge_subnet=$(admin_edge_subnet)
[ "$edge_subnet" = "$EDGE_HOST_SUBNET" ] || fail "The $EDGE_HOST_NETWORK Docker network subnet does not match $EDGE_HOST_SUBNET." 5
want_edge=$(for p in $ADMIN_EDGE_PORTS; do echo "from $EDGE_HOST_SUBNET to any port $p proto tcp"; done | sort)
[ "$(admin_edge_own)" = "$want_edge" ] || fail "ufw edge-bridge rules for admin pages do not match the approved plan." 5`,
          ]
      : []),
  ].join("\n");
  return {
    functions: lines(functions),
    check: lines(check),
    applyStart: lines(applyStart),
    applyPorts: lines(applyPorts),
    applyUfw: lines([applyUfw, applyAdminEdge].filter(Boolean).join("\n")),
    verify: verify === "" ? "" : `\n${verify}`,
  };
}

/**
 * The inspection's lines for a game's ports: whether its block is in place and the managed
 * settings `secrets-<script>.cfg` assigns (with `PORT_VARS`), and the installed helper's check-mode
 * answer (with `PORT_FILES`). Names, files and pointers only, never a value.
 */
export function linuxGsmPortInspection(vars: boolean, files: boolean): string {
  return [
    ...(vars
      ? [
          BLOCK_FUNCTIONS,
          `if ports_block_ok; then echo ports_block=in-place; else echo ports_block=change; fi
found=$(ports_secrets) || found=''
[ -z "$found" ] || echo "ports_secrets=$found"`,
        ]
      : []),
    ...(files
      ? [
          HELPER_FUNCTIONS,
          `if [ -f "$PORTS_HELPER_PATH" ] && [ ! -L "$PORTS_HELPER_PATH" ] && [ "$(stat -c '%u:%g:%a' "$PORTS_HELPER_PATH")" = 0:0:755 ]; then
  echo "ports_check=$(ports_helper check)"
fi`,
        ]
      : []),
  ].join("\n");
}

/** What the inspection read of a game's ports and ufw rules (all absent when not read). */
export const LINUXGSM_PORT_FACTS = {
  /** The ports helper's SHA-256 and `uid:gid:mode`, when it is on the server. */
  portsHelperSha256: Sha256Schema.optional(),
  portsHelperStat: StatSchema.optional(),
  /** Whether the instance config already is the owner's lines and the planned block. */
  portsBlock: z.enum(["in-place", "change"]).optional(),
  /** The managed settings `secrets-<script>.cfg` assigns, by name. */
  portsSecrets: z.array(z.string().regex(VARIABLE_RE)).optional(),
  /**
   * The helper's check mode on the planned file targets: all in place, some differ, a file or
   * field is missing (`portsMissing` names it), or no answer (no helper, Node or other error).
   */
  portsFiles: z.enum(["in-place", "change", "missing", "unknown"]).optional(),
  portsMissing: z.strictObject({ file: z.string(), pointer: z.string() }).optional(),
  /**
   * The ports ufw allows (`2456/udp`), without those open only under another game's comment, and
   * those under the game's own comment.
   */
  ufwOpen: z.array(UfwRuleSchema).optional(),
  ufwOwn: z.array(UfwRuleSchema).optional(),
  /** Inspected admin page edge-bridge ufw rules under `opscrew-admin-edge-<app>`, as `<subnet>:<port>` (L1, B3). */
  adminEdgeOwn: z.array(AdminEdgeRuleSchema).optional(),
  /** Whether `/srv/edge/sites/<app>.*` (or `<app>_admin_*.vhconf`) exists on the server (B3). */
  adminEdgeSite: z.boolean().optional(),
};

const PortFactsSchema = z.object(LINUXGSM_PORT_FACTS);
export type LinuxGsmPortFacts = z.infer<typeof PortFactsSchema>;

const CheckAnswerSchema = z.union([
  z.object({
    ok: z.literal(true),
    mode: z.literal("check"),
    differing: z.array(z.object({ file: z.string(), pointer: z.string() })),
  }),
  z.object({
    ok: z.literal(false),
    code: z.string(),
    file: z.string().max(512).optional(),
    pointer: z.string().max(256).optional(),
  }),
]);

/** The helper's check-mode answer as facts. */
function filesFacts(line: string): Pick<LinuxGsmPortFacts, "portsFiles" | "portsMissing"> {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return { portsFiles: "unknown" };
  }
  const answer = CheckAnswerSchema.safeParse(json);
  if (!answer.success) return { portsFiles: "unknown" };
  const reply = answer.data;
  if (reply.ok) return { portsFiles: reply.differing.length === 0 ? "in-place" : "change" };
  if (
    (reply.code === "missing-file" || reply.code === "missing-field") &&
    reply.file !== undefined &&
    reply.pointer !== undefined
  ) {
    return { portsFiles: "missing", portsMissing: { file: reply.file, pointer: reply.pointer } };
  }
  return { portsFiles: "unknown" };
}

/** The port facts in the inspection's `key=value` lines. */
export function parseLinuxGsmPortFacts(map: ReadonlyMap<string, string>): LinuxGsmPortFacts {
  const words = (key: string) => (map.get(key) ?? "").split(/[\s,]+/).filter((word) => word !== "");
  const sha = map.get("ports_helper_sha256") ?? "";
  const stat = map.get("ports_helper_stat") ?? "";
  const block = map.get("ports_block");
  const secrets = words("ports_secrets").filter((name) => VARIABLE_RE.test(name));
  const check = map.get("ports_check");
  const rules = (key: string) =>
    map.has(key) ? words(key).filter((rule) => UfwRuleSchema.safeParse(rule).success) : undefined;
  const open = rules("ufw_open");
  const own = rules("ufw_own");
  const adminEdgeOwn = map.has("admin_edge_own")
    ? words("admin_edge_own").filter((rule) => AdminEdgeRuleSchema.safeParse(rule).success)
    : undefined;
  const adminEdgeSiteRaw = map.get("admin_edge_site");
  const adminEdgeSite =
    adminEdgeSiteRaw === "present" ? true : adminEdgeSiteRaw === "absent" ? false : undefined;
  return {
    ...(Sha256Schema.safeParse(sha).success ? { portsHelperSha256: sha } : {}),
    ...(StatSchema.safeParse(stat).success ? { portsHelperStat: stat } : {}),
    ...(block === undefined ? {} : { portsBlock: block === "in-place" ? "in-place" : "change" }),
    ...(secrets.length > 0 ? { portsSecrets: secrets } : {}),
    ...(check === undefined ? {} : filesFacts(check)),
    ...(open === undefined ? {} : { ufwOpen: open }),
    ...(own === undefined ? {} : { ufwOwn: own }),
    ...(adminEdgeOwn === undefined ? {} : { adminEdgeOwn }),
    ...(adminEdgeSite === undefined ? {} : { adminEdgeSite }),
  };
}

/** How the planned ports compare with the server's: in place, and whether a port changes. */
export interface LinuxGsmPortState {
  /** Every port, the helper and the ufw rules are as planned. */
  readonly inPlace: boolean;
  /** A port setting or field may change: a running game restarts for it. */
  readonly portsChange: boolean;
}

/** Compares the port parameters `p` with the inspection's `current` facts. */
export function linuxGsmPortState(
  p: LinuxGsmPortParams,
  current: LinuxGsmPortFacts | undefined,
): LinuxGsmPortState {
  const blockChanges = p.portVariables !== undefined && current?.portsBlock !== "in-place";
  const filesChange = p.portFiles !== undefined && current?.portsFiles !== "in-place";
  const helperInPlace =
    p.portFiles === undefined ||
    (current?.portsHelperSha256 === p.portsHelperSha256 && current?.portsHelperStat === "0:0:755");
  const secretsClear = (current?.portsSecrets ?? []).length === 0;
  const wanted = p.ufwPublicPorts?.split(" ").filter((rule) => rule !== "") ?? [];
  const ufwInPlace =
    p.ufwPublicPorts === undefined ||
    (wanted.every((rule) => current?.ufwOpen?.includes(rule) === true) &&
      (current?.ufwOwn ?? []).every((rule) => wanted.includes(rule)));
  const wantedAdminEdge = (p.adminEdgePorts ?? "")
    .split(" ")
    .filter((port) => port !== "")
    .map((port) => `${EDGE_HOST_SUBNET}:${port}`);
  const haveAdminEdge = current?.adminEdgeOwn;
  const adminEdgeInPlace =
    p.adminEdgePorts === undefined
      ? true
      : p.adminEdgePorts === ""
        ? (haveAdminEdge?.length ?? 0) === 0 &&
          (p.adminEdgeKeepSite === true || current?.adminEdgeSite !== true)
        : haveAdminEdge !== undefined &&
          wantedAdminEdge.length === haveAdminEdge.length &&
          wantedAdminEdge.every((rule) => haveAdminEdge.includes(rule));
  return {
    inPlace:
      !blockChanges &&
      !filesChange &&
      helperInPlace &&
      secretsClear &&
      ufwInPlace &&
      adminEdgeInPlace,
    portsChange: blockChanges || filesChange,
  };
}

/**
 * Findings that block the step (spec FR-9415): `secrets-<script>.cfg` assigns a managed setting,
 * or the helper's check mode found a file or field missing. Names only, never a value.
 */
export function linuxGsmPortFindings(
  p: LinuxGsmPortParams,
  current: LinuxGsmPortFacts | undefined,
  at: { readonly serverScript: string; readonly configDir: string; readonly serverfiles: string },
): HostFinding[] {
  const found: HostFinding[] = [];
  const managed = p.portVariables?.split(" ").map((word) => word.slice(0, word.indexOf("="))) ?? [];
  const assigned = (current?.portsSecrets ?? []).filter((name) => managed.includes(name));
  if (assigned.length > 0) {
    const secrets = `secrets-${at.serverScript}.cfg`;
    const one = assigned.length === 1;
    found.push({
      code: "linuxgsm-port-in-secrets",
      message: `${secrets} in ${at.configDir} sets ${listText(assigned)}, which OpsCrew writes in ${at.serverScript}.cfg for this game's ports. LinuxGSM reads ${secrets} last, so ${one ? "its value" : "their values"} would win.`,
      hint: `Remove the ${listText(assigned)} ${one ? "line" : "lines"} from ${secrets} (keep the others), then run the command again.`,
    });
  }
  const missing = p.portFiles === undefined ? undefined : current?.portsMissing;
  if (missing !== undefined && current?.portsFiles === "missing") {
    found.push({
      code: "linuxgsm-port-field-missing",
      message: `OpsCrew can't write the game's port at ${missing.pointer} in ${missing.file} (in ${at.serverfiles}): the file or that field is missing.`,
      hint: "Check the file and pointer linuxgsm.ports gives for this port, fix the plan, then run the command again.",
    });
  }
  return found;
}

/** The title's words for writing the ports `p` as `user`, and the restart when one changes. */
export function linuxGsmPortTitle(
  p: LinuxGsmPortParams,
  user: string,
  serverScript: string,
  restart: boolean,
): string {
  const parts: string[] = [];
  if (p.portVariables !== undefined) {
    const settings = p.portVariables.split(" ").map((word) => word.replace("=", " "));
    parts.push(`${settings.join(", ")} in ${serverScript}.cfg`);
  }
  if (p.portFiles !== undefined) {
    const files = parseFiles(p.portFiles);
    if (typeof files !== "string") {
      const byFile = new Map<string, string[]>();
      for (const item of files) {
        byFile.set(item.file, [...(byFile.get(item.file) ?? []), `${item.pointer} ${item.value}`]);
      }
      const written = [...byFile].map(([file, fields]) => `${fields.join(", ")} in ${file}`);
      parts.push(`${written.join("; ")} through the ports helper`);
    }
  }
  const ports = parts.length === 0 ? "" : `, write its ports as ${user} (${parts.join("; ")})`;
  const restarts =
    parts.length > 0 && restart
      ? ", which restarts the game: OpsCrew stops it, writes them and starts it again"
      : "";
  const ufw =
    p.ufwPublicPorts === undefined
      ? ""
      : p.ufwPublicPorts === ""
        ? `, delete the ufw rules with the comment "${p.ufwComment}": the game has no public port any more`
        : `, allow ${listText(p.ufwPublicPorts.split(" "))} in ufw with the comment "${p.ufwComment}" and delete that comment's rules for other ports`;
  const adminEdge =
    p.adminEdgePorts === undefined
      ? ""
      : p.adminEdgePorts === ""
        ? p.adminEdgeKeepSite === true
          ? `, remove the game's admin page ufw edge-bridge rules (comment "${p.adminEdgeComment}")`
          : `, remove the game's admin page ufw edge-bridge rules (comment "${p.adminEdgeComment}") and its edge site files from ${EDGE_DIR}/sites`
        : `, allow only the ${EDGE_HOST_NETWORK} Docker network (${EDGE_HOST_SUBNET}, never the internet) to reach admin page TCP ${p.adminEdgePorts.includes(" ") ? "ports" : "port"} ${listText(p.adminEdgePorts.split(" "))} in ufw (comment "${p.adminEdgeComment}")`;
  return `${ports}${restarts}${ufw}${adminEdge}`;
}
