import type { PolicyResult, Severity } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import {
  ALLOWED_LINUXGSM_APT_PACKAGES,
  checkLinuxGsmPortGrants,
  comparedGameConfigTokens,
  type DeployPlan,
  DOCKER_COMMAND_RCON_PROTOCOLS,
  dockerRconMayBePublic,
  GAME_CONFIG_BOOLEAN_TEXT_ISSUE,
  GAME_CONFIG_FORMATS,
  GAME_CONFIG_LIMITS,
  GAME_CONFIG_ROOTS,
  GAME_CONTROL_HANDLER_IDS,
  GAME_CONTROL_HANDLERS,
  GAME_RCON_DIALECT_IDS,
  GAME_RCON_DIALECTS,
  GAME_RCON_PASSWORD_MIN_LENGTH,
  GAME_RCON_PROTOCOLS,
  GAME_SERVER_ACTIONS,
  GameConfigFieldSchema,
  type GameConfigFormat,
  type GameConfigRoot,
  type GameControlHandler,
  type GameControlHandlerId,
  GameControlParamSchema,
  type GameRconDialect,
  GameServerWritableConfigSchema,
  gameConfigPointerIssue,
  gameConfigTakesBooleanText,
  gameControlDialectIssue,
  gamePathsOverlap,
  gameServerBuildMarkerPathIssue,
  gameServerDataDirIssue,
  gameServerPathIssue,
  gameServerWritableConfigPathIssue,
  isSecretGameConfigKey,
  isSecretGameControlParam,
  LINUXGSM_RCON_PROTOCOLS,
  LINUXGSM_SERVER_SCRIPT_RE,
  LinuxGsmPortSchema,
  type LinuxGsmRconGame,
  linuxGsmRconGame,
  linuxGsmRconGrantIssues,
  linuxGsmRconReachable,
  linuxGsmRconRefusal,
  linuxGsmRconTransport,
  normalizeGameRelativePath,
  onOneServer,
  parseGameConfigPointer,
  secretGameConfigName,
} from "@opscrew/plan-schema";
import { z } from "zod";

const KNOWN_ACTIONS = new Set<string>(GAME_SERVER_ACTIONS);
const ALLOWED_APT = new Set<string>(ALLOWED_LINUXGSM_APT_PACKAGES);

/** A native game's ports and the agent's grants, held to spec FR-9409 by plan-schema's check. */
const PortGrantsSchema = z
  .object({
    ports: z.array(LinuxGsmPortSchema),
    writableConfigs: z.array(GameServerWritableConfigSchema),
  })
  .superRefine((value, ctx) => checkLinuxGsmPortGrants(value, value.writableConfigs, ctx));

function policy(
  policyId: string,
  title: string,
  severity: Severity,
  passed: boolean,
  message: string,
): PolicyResult {
  return { policyId, title, severity, passed, message, resource: "gameServer.agent" };
}

/** `agent.rcon` as a raw record, or `undefined` when the agent has none. */
function rawRcon(agent: Record<string, unknown>): Record<string, unknown> | undefined {
  return agent.rcon !== null && typeof agent.rcon === "object"
    ? (agent.rcon as Record<string, unknown>)
    : undefined;
}

/**
 * The RCON checks of an agent with `console: rcon` or `rcon` (spec FR-9122, FR-9170): its port is
 * no public port of the app with its transport (TCP or UDP by its protocol; on either side of a
 * mapping), except for a bare-metal game whose entry (`own`) says that its console answers on the
 * players' port (#601), and for FiveM in Docker (#666); and its password variable is a generated
 * secret in `app.env`, which OpsCrew
 * generates with at least {@link GAME_RCON_PASSWORD_MIN_LENGTH} characters; a value the plan can't
 * show is held to that length by the agent itself. A game that makes its console's token has the
 * user's secret there instead.
 */
function rconPolicies(
  agent: Record<string, unknown>,
  app: DeployPlan["app"] | undefined,
  native: boolean,
  own?: LinuxGsmRconGame,
): PolicyResult[] {
  const rcon = rawRcon(agent) ?? {};
  const transport =
    own !== undefined
      ? linuxGsmRconTransport(own)
      : typeof rcon.protocol === "string" &&
          ([...GAME_RCON_PROTOCOLS, ...LINUXGSM_RCON_PROTOCOLS] as readonly string[]).includes(
            rcon.protocol,
          )
        ? linuxGsmRconTransport({ protocol: rcon.protocol as LinuxGsmRconGame["protocol"] })
        : "tcp";
  const fivem = !native && agent.console === "linuxgsm" && dockerRconMayBePublic(rcon);
  const port = Number.isInteger(rcon.port) && Number(rcon.port) >= 1 ? Number(rcon.port) : 0;
  const variable = typeof rcon.passwordVar === "string" ? rcon.passwordVar : undefined;
  const publicPorts = Array.isArray(app?.publicPorts) ? app.publicPorts : [];
  const exposed = publicPorts.filter(
    (entry) =>
      entry.protocol === transport &&
      (entry.port === port || (entry.containerPort ?? entry.port) === port),
  );
  // FiveM in Docker is on this list by its protocol, which no other game speaks (#666).
  const onPublicPort = own?.port === "public" || (fivem && exposed.length > 0);
  const portOk = port > 0 && port <= 65535 && (onPublicPort || exposed.length === 0);
  const env = Array.isArray(app?.env) ? app.env : [];
  const generated =
    variable !== undefined &&
    env.some((entry) => entry.name === variable && entry.source === "generated" && entry.secret);
  const name = variable ?? "gameServer.agent.rcon.passwordVar";
  const token =
    own?.token !== true
      ? undefined
      : env.some((entry) => entry.name === variable && entry.source === "user" && entry.secret);
  return [
    policy(
      "game-server-rcon-port-private",
      "Game-server RCON port stays off the public ports",
      "critical",
      portOk,
      portOk && onPublicPort
        ? `RCON answers on the game's own public port ${port}/${transport}, which players reach from the internet: OpsCrew allows that only for the games it lists by name, this one among them. ${own?.token === true ? "Only the game's own token protects it." : "Only its password, 32 random characters, protects it."} The agent uses it only ${native ? "inside the server" : "on its private network inside the server"}.`
        : portOk
          ? `RCON's port ${port}/${transport} is ${native && agent.console === "rcon" ? "closed in the server's firewall and reached only from the server itself" : `reached only on ${native ? "the server's loopback address" : "the game-server agent's private network"}`}.${own?.alsoPublic === true ? ` But the game takes the same password on its own public port ${port}/udp, which players reach from the internet: OpsCrew allows that only for the games it lists by name, this one among them. Only the password, 32 random characters, protects it.` : ""}`
          : port === 0 || port > 65535
            ? `gameServer.agent.rcon.port must be a ${transport.toUpperCase()} port from 1 to 65535 with ${agent.console === "rcon" ? "console: rcon" : "rcon"}.`
            : `RCON's port ${port}/${transport} is also a public port in app.publicPorts (${exposed.map((entry) => `${entry.port}${entry.containerPort === undefined ? "" : `->${entry.containerPort}`}/${transport}`).join(", ")}), which would let anyone on the internet try its password; remove it from app.publicPorts, or give RCON another port.`,
    ),
    policy(
      "game-server-rcon-password-generated",
      "Game-server RCON password is a generated secret",
      "critical",
      token ?? generated,
      token !== undefined
        ? token
          ? `${name} is a secret of yours in app.env: the token the game makes for its own console, which OpsCrew can't generate.`
          : `${name} must be a secret of yours in app.env (source: user, secret: true), since the game makes the token of its console itself; run \`opscrew design\`, which adds it that way.`
        : generated
          ? `${name} is a generated secret in app.env: OpsCrew generates it with at least ${GAME_RCON_PASSWORD_MIN_LENGTH} characters, and the agent refuses a shorter one.`
          : `${name} must be a generated secret in app.env (source: generated, secret: true), so RCON's password is OpsCrew's, at least ${GAME_RCON_PASSWORD_MIN_LENGTH} characters, and nobody else's; run \`opscrew design\`, which adds it that way.`,
    ),
  ];
}

/**
 * The protocol, dialect and runtime of an agent's `rcon` against plan.md's selection table (spec
 * FR-9101, FR-9102): a known protocol and dialect, the dialect's own protocol, a dialect with any
 * console but `rcon` in Docker or `commands: true` with `console: linuxgsm` there (#666), and
 * natively only a dialect that runs on bare metal with its
 * `linuxgsm.serverScript`. `console: rcon` natively is the `game-server-linuxgsm-console` block's.
 */
function rconCombinationPolicy(
  agent: Record<string, unknown>,
  rcon: Record<string, unknown>,
  gameServer: Record<string, unknown> | undefined,
): PolicyResult {
  const issues: string[] = [];
  const dialects: Readonly<Record<string, GameRconDialect>> = GAME_RCON_DIALECTS;
  const native = gameServer?.runtime === "linuxgsm";
  const nativeConsole = native && agent.console === "rcon";
  const dialectId = rcon.dialect;
  const dialect =
    typeof dialectId === "string" && Object.hasOwn(dialects, dialectId)
      ? dialects[dialectId]
      : undefined;
  const commandsFit = rcon.commands === true && !native && agent.console === "linuxgsm";
  // Some protocols only games on bare metal speak (#601, #634), and in Docker console commands
  // take three of them (#666).
  const protocols: readonly unknown[] =
    native && (nativeConsole || dialect !== undefined)
      ? [...GAME_RCON_PROTOCOLS, ...LINUXGSM_RCON_PROTOCOLS]
      : commandsFit && dialectId === undefined
        ? [...GAME_RCON_PROTOCOLS, ...DOCKER_COMMAND_RCON_PROTOCOLS]
        : GAME_RCON_PROTOCOLS;
  const dialectList = GAME_RCON_DIALECT_IDS.join(", ");
  const protocol = rcon.protocol ?? "source";
  if (!protocols.includes(protocol)) {
    issues.push(
      `gameServer.agent.rcon.protocol is ${JSON.stringify(String(protocol).slice(0, 64))}; set one of ${protocols.join(", ")}, or leave it out for source`,
    );
  }
  if (dialectId !== undefined && dialect === undefined) {
    issues.push(
      `gameServer.agent.rcon.dialect is ${JSON.stringify(String(dialectId).slice(0, 64))}; set one of ${dialectList}, or remove it`,
    );
  }
  if (dialect !== undefined && protocols.includes(protocol) && protocol !== dialect.protocol) {
    issues.push(
      `gameServer.agent.rcon.protocol is ${rcon.protocol === undefined ? "left out, which means source" : String(protocol)}, but dialect ${dialectId} speaks ${dialect.protocol}; set protocol: ${dialect.protocol}`,
    );
  }
  if (rcon.commands !== undefined && !commandsFit) {
    issues.push(
      'gameServer.agent.rcon.commands takes only true, and only with console: linuxgsm and runtime: "docker"; remove it',
    );
  }
  if (
    rcon.zeroId !== undefined &&
    (rcon.zeroId !== true || native || protocol !== "source" || dialectId !== undefined)
  ) {
    issues.push(
      'gameServer.agent.rcon.zeroId takes only true, and only with protocol: source, no dialect and runtime: "docker"; remove it',
    );
  }
  if (native) {
    const lgsm =
      gameServer.linuxgsm !== null && typeof gameServer.linuxgsm === "object"
        ? (gameServer.linuxgsm as Record<string, unknown>)
        : {};
    const serverScript = typeof lgsm.serverScript === "string" ? lgsm.serverScript : undefined;
    const own = linuxGsmRconGame(serverScript);
    if (agent.console === "rcon" && own !== undefined) {
      // #600, #634: the game's own entry says its protocol; a dialect is allowed when it matches.
      if (
        dialectId !== undefined &&
        dialect !== undefined &&
        (dialect.nativeServerScripts === undefined ||
          serverScript === undefined ||
          !dialect.nativeServerScripts.includes(serverScript))
      ) {
        issues.push(
          `gameServer.agent.rcon.dialect ${dialectId} isn't ${String(lgsm.serverScript)}'s; remove it`,
        );
      } else if (protocols.includes(protocol) && protocol !== own.protocol) {
        issues.push(
          `gameServer.agent.rcon.protocol is ${rcon.protocol === undefined ? "left out, which means source" : String(protocol)}, but ${String(lgsm.serverScript)} speaks ${own.protocol}; set protocol: ${own.protocol}`,
        );
      }
    } else if (dialectId === undefined) {
      issues.push(
        `natively, gameServer.agent.rcon serves only controls, which need its dialect; set gameServer.agent.rcon.dialect (${dialectList}) with its protocol, or remove rcon`,
      );
    } else if (dialect !== undefined) {
      const scripts = dialect.nativeServerScripts;
      if (scripts === undefined || scripts.length === 0) {
        issues.push(
          `gameServer.agent.rcon.dialect is ${dialectId}, which OpsCrew reaches only in Docker; remove rcon, or set runtime: "docker"`,
        );
      } else if (serverScript === undefined || !scripts.includes(serverScript)) {
        const listed = scripts.length === 1 ? scripts[0] : scripts.join(", ");
        issues.push(
          `gameServer.agent.rcon with dialect ${dialectId} is only for linuxgsm.serverScript: ${listed}, not ${JSON.stringify(String(lgsm.serverScript).slice(0, 64))}; remove rcon, or set runtime: "docker"`,
        );
      }
    }
  } else if (dialect !== undefined && !dialect.docker) {
    issues.push(
      `gameServer.agent.rcon.dialect is ${dialectId}, which OpsCrew reaches only on bare metal (runtime: "linuxgsm"); remove rcon, or set runtime: "linuxgsm"`,
    );
  } else if (agent.console !== "rcon" && dialectId === undefined && !commandsFit) {
    issues.push(
      `gameServer.agent.rcon with console: ${String(agent.console ?? "attach").slice(0, 64)} serves only controls, which need its dialect; set gameServer.agent.rcon.dialect (${dialectList}) with its protocol, set console: rcon, or remove rcon`,
    );
  }
  return policy(
    "game-server-rcon-combination",
    "Game-server RCON protocol, dialect and runtime are a supported combination",
    "critical",
    issues.length === 0,
    issues.length === 0
      ? `RCON speaks ${String(protocol)}${dialectId === undefined ? "" : ` with dialect ${dialectId}`} on runtime ${String(gameServer?.runtime ?? "docker")}, a combination OpsCrew supports.`
      : `Blocked RCON combination: ${issues.join("; ")}.`,
  );
}

/** How a block names a control: its index, and its id when it has one. */
function controlLabel(control: Record<string, unknown>, index: number): string {
  const id = typeof control.id === "string" ? ` (${control.id.slice(0, 64)})` : "";
  return `gameServer.agent.controls[${index}]${id}`;
}

/**
 * The controls' rules (spec FR-9170), one block each: an action handler `allowedActions` grants, a
 * built-in handler (never `console-command` or `config-edit`), no secret-shaped parameter name,
 * `string` parameters bounded as the schema bounds them (an anchored `pattern` and a `maxLength`
 * of 1 to 128), and a moderation handler only with a dialect that runs it. Called only when the
 * agent lists controls.
 */
function controlPolicies(
  controls: readonly unknown[],
  actions: ReadonlySet<string>,
  dialect: unknown,
): PolicyResult[] {
  const handlers: Readonly<Record<string, GameControlHandler>> = GAME_CONTROL_HANDLERS;
  const ungranted: string[] = [];
  const notBuiltIn: string[] = [];
  const secretParams: string[] = [];
  const unboundedStrings: string[] = [];
  const noDialect: string[] = [];
  for (const [index, raw] of controls.entries()) {
    const control = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const label = controlLabel(control, index);
    const handlerId = control.handler;
    if (typeof handlerId === "string" && Object.hasOwn(handlers, handlerId)) {
      const action = handlers[handlerId]?.action;
      if (action !== undefined && !actions.has(action)) {
        ungranted.push(`${label} runs ${action}; add ${action} to gameServer.agent.allowedActions`);
      }
      const issue = gameControlDialectIssue(
        handlerId as GameControlHandlerId,
        typeof dialect === "string" ? dialect : undefined,
      );
      if (issue !== undefined) noDialect.push(`${label} ${issue}`);
    } else {
      notBuiltIn.push(
        `gameServer.agent.controls[${index}].handler (${String(handlerId).slice(0, 64)})`,
      );
    }
    const params =
      control.params !== null && typeof control.params === "object"
        ? (control.params as Record<string, unknown>)
        : {};
    for (const [name, param] of Object.entries(params)) {
      const where = `gameServer.agent.controls[${index}].params.${name.slice(0, 64)}`;
      if (isSecretGameControlParam(name)) secretParams.push(where);
      if (
        param !== null &&
        typeof param === "object" &&
        (param as Record<string, unknown>).type === "string"
      ) {
        const parsed = GameControlParamSchema.safeParse(param);
        if (!parsed.success) {
          const first = parsed.error.issues[0];
          const field =
            first === undefined || first.path.length === 0 ? "" : ` ${first.path.join(".")}`;
          unboundedStrings.push(
            `${where}${field} ${first?.message ?? "is not a valid string parameter"}`,
          );
        }
      }
    }
  }
  return [
    policy(
      "game-server-control-actions-granted",
      "Game-server controls run only actions allowedActions grants",
      "critical",
      ungranted.length === 0,
      ungranted.length === 0
        ? "Every control's action handler runs an action gameServer.agent.allowedActions grants."
        : `Blocked control(s) widening the plan's actions: ${ungranted.join("; ")}, or remove the control.`,
    ),
    policy(
      "game-server-control-handlers-built-in",
      "Game-server controls name a built-in handler, never console-command or config-edit",
      "critical",
      notBuiltIn.length === 0,
      notBuiltIn.length === 0
        ? "Every control names a handler built into the agent; none opens the console or edits config files freely."
        : `Blocked control handler(s) ${notBuiltIn.join(", ")}: console-command and config-edit are never handlers (ADR 0043, Amendment A), and a template can't supply its own; pick a built-in handler (${GAME_CONTROL_HANDLER_IDS.join(", ")}), or remove the control.`,
    ),
    policy(
      "game-server-control-params-non-secret",
      "Game-server control parameters have no secret-shaped name",
      "critical",
      secretParams.length === 0,
      secretParams.length === 0
        ? "No control parameter has a secret-shaped name."
        : `Blocked secret-shaped control parameter(s) (${secretParams.join(", ")}): a control never takes a secret; rename each one, or drop it.`,
    ),
    policy(
      "game-server-control-string-params-bounded",
      "Game-server control string parameters have an anchored pattern and a maxLength up to 128",
      "critical",
      unboundedStrings.length === 0,
      unboundedStrings.length === 0
        ? "Every string control parameter has an anchored pattern and a maxLength from 1 to 128."
        : `Blocked unbounded string control parameter(s): ${unboundedStrings.join("; ")}. Give each a pattern starting with ^ and ending with $, and a maxLength from 1 to 128.`,
    ),
    policy(
      "game-server-control-dialect-supported",
      "Game-server moderation controls have a dialect that runs them",
      "critical",
      noDialect.length === 0,
      noDialect.length === 0
        ? "Every moderation control runs with an RCON dialect that supports it."
        : `Blocked moderation control(s): ${noDialect.join("; ")}.`,
    ),
  ];
}

/** True for a `writableConfigs` entry with typed grants (`format` or `fields`; spec FR-8901). */
function isTypedEntry(entry: Record<string, unknown>): boolean {
  return "fields" in entry || "format" in entry;
}

/** A typed entry's known format, or `undefined` when it names none OpsCrew reads. */
function typedFormat(entry: Record<string, unknown>): GameConfigFormat | undefined {
  return GAME_CONFIG_FORMATS.find((format) => format === entry.format);
}

/** Where a raw entry's path starts: `home` for a typed entry that says so, else the game's data. */
function entryRoot(entry: Record<string, unknown>): GameConfigRoot {
  return isTypedEntry(entry) && entry.root === "home" ? "home" : "data";
}

/** How a block names a `writableConfigs` entry: its path, or its index without one. */
function entryLabel(entry: Record<string, unknown>, index: number): string {
  return typeof entry.path === "string" ? JSON.stringify(entry.path) : `writableConfigs[${index}]`;
}

/** True when one token list equals the other or starts it (one field inside another). */
function tokensOverlap(a: readonly string[], b: readonly string[]): boolean {
  const shorter = a.length <= b.length ? a : b;
  const longer = shorter === a ? b : a;
  return shorter.every((token, index) => token === longer[index]);
}

/**
 * The typed grants' rules (spec FR-8941), one block each: the entries' shape and size (FR-8901,
 * FR-8902, FR-8908, FR-8965), each field's type, limits and pointer (FR-8903, FR-8904), secret-shaped names
 * (FR-8905, in XML selectors and packed members too), and read-write fields naming a port, address,
 * command, location or mod (FR-8906).
 * Each block names the fields and says to drop them or make them `read`. The paths (FR-8907) are
 * checked with the legacy ones, against each entry's format. Called only when a typed entry is
 * there, so a plan with only legacy entries gets the findings it always had.
 */
function typedConfigPolicies(
  writableConfigs: Array<Record<string, unknown>>,
  native: boolean,
): PolicyResult[] {
  const entryViolations: string[] = [];
  const invalidFields: string[] = [];
  const secretFields: string[] = [];
  const readOnlyFields: string[] = [];
  let typedFiles = 0;
  for (const [index, entry] of writableConfigs.entries()) {
    if (!isTypedEntry(entry)) continue;
    typedFiles += 1;
    const label = entryLabel(entry, index);
    if (typeof entry.path === "string") {
      const normalized = normalizeGameRelativePath(entry.path);
      const repeated = writableConfigs
        .slice(0, index)
        .some(
          (earlier) =>
            typeof earlier.path === "string" &&
            entryRoot(earlier) === entryRoot(entry) &&
            normalizeGameRelativePath(earlier.path) === normalized,
        );
      if (repeated) {
        entryViolations.push(
          `${label} repeats an earlier writableConfigs entry; combine its fields into one entry`,
        );
      }
    }
    if (entry.root !== undefined) {
      if (!GAME_CONFIG_ROOTS.some((root) => root === entry.root)) {
        entryViolations.push(
          `${label} has root ${JSON.stringify(String(entry.root).slice(0, 64))}; use ${GAME_CONFIG_ROOTS.join(" or ")}`,
        );
      } else if (!native) {
        entryViolations.push(
          `${label} has root: ${entry.root}, which is only for a bare-metal LinuxGSM game (runtime: "linuxgsm"); remove root`,
        );
      }
    }
    if ("allowedKeys" in entry) {
      entryViolations.push(
        `${label} has both allowedKeys and fields; keep allowedKeys or format and fields, never both`,
      );
    }
    const format = typedFormat(entry);
    if (format === undefined) {
      entryViolations.push(
        `${label} has format ${JSON.stringify(String(entry.format).slice(0, 64))}; use ${GAME_CONFIG_FORMATS.join(", ")}`,
      );
    }
    if (entry.requireStopped !== undefined && typeof entry.requireStopped !== "boolean") {
      entryViolations.push(`${label} has a requireStopped that is not true or false`);
    }
    const fields = Array.isArray(entry.fields) ? entry.fields : [];
    if (fields.length === 0 || fields.length > GAME_CONFIG_LIMITS.fieldsPerFile) {
      entryViolations.push(
        `${label} lists ${fields.length} fields, where a typed file lists 1 to ${GAME_CONFIG_LIMITS.fieldsPerFile}`,
      );
    }
    if (format === undefined) continue;
    const seen: { readonly pointer: string; readonly tokens: readonly string[] }[] = [];
    for (const [fieldIndex, rawField] of fields.entries()) {
      const field =
        rawField !== null && typeof rawField === "object"
          ? (rawField as Record<string, unknown>)
          : {};
      if (typeof field.pointer !== "string") {
        invalidFields.push(`${label} fields[${fieldIndex}] (has no pointer)`);
        continue;
      }
      const name = `${label} ${field.pointer}`;
      let tokens: string[] | undefined;
      try {
        tokens = parseGameConfigPointer(field.pointer);
      } catch {
        tokens = undefined;
      }
      if (tokens !== undefined && secretGameConfigName(tokens, format) !== undefined) {
        secretFields.push(name);
        continue;
      }
      const parsed = GameConfigFieldSchema.safeParse(field);
      const typeIssue = parsed.success ? undefined : parsed.error.issues[0];
      if (typeIssue !== undefined) {
        const where = typeIssue.path.length === 0 ? "" : `${typeIssue.path.join(".")} `;
        invalidFields.push(`${name} (${where}${typeIssue.message})`);
        continue;
      }
      if (
        field.type === "boolean" &&
        field.text !== undefined &&
        !gameConfigTakesBooleanText(format)
      ) {
        invalidFields.push(`${name} (text ${GAME_CONFIG_BOOLEAN_TEXT_ISSUE})`);
        continue;
      }
      const shapeIssue = gameConfigPointerIssue(field.pointer, format, "read");
      if (shapeIssue !== undefined || tokens === undefined) {
        invalidFields.push(`${name} (${shapeIssue ?? "is not a JSON Pointer"})`);
        continue;
      }
      if (
        field.access !== "read" &&
        gameConfigPointerIssue(field.pointer, format, "read-write") !== undefined
      ) {
        readOnlyFields.push(name);
      }
      const compared = comparedGameConfigTokens(tokens, format);
      const other = seen.find((earlier) => tokensOverlap(earlier.tokens, compared));
      if (other !== undefined) {
        invalidFields.push(
          other.tokens.length === compared.length
            ? `${name} (repeats ${other.pointer})`
            : `${name} (overlaps ${other.pointer}: one field names a value inside the other)`,
        );
      }
      seen.push({ pointer: field.pointer, tokens: compared });
    }
  }
  if (typedFiles > GAME_CONFIG_LIMITS.typedFiles) {
    entryViolations.push(
      `${typedFiles} typed files, over the ${GAME_CONFIG_LIMITS.typedFiles} a plan may grant`,
    );
  }
  // Counted as plan-schema counts the parsed plan, where every field has its access.
  const parsedShape = writableConfigs.map((entry) =>
    isTypedEntry(entry) && Array.isArray(entry.fields)
      ? {
          ...entry,
          fields: entry.fields.map((field: unknown) =>
            field !== null && typeof field === "object"
              ? { access: "read-write", ...(field as Record<string, unknown>) }
              : field,
          ),
        }
      : entry,
  );
  const bytes = new TextEncoder().encode(JSON.stringify(parsedShape)).length;
  if (bytes >= GAME_CONFIG_LIMITS.writableConfigsJsonBytes) {
    entryViolations.push(
      `writableConfigs takes ${bytes} bytes as JSON, reaching the 40 KiB (${GAME_CONFIG_LIMITS.writableConfigsJsonBytes} bytes) the bounds manifest allows`,
    );
  }
  return [
    policy(
      "game-server-typed-config-entries",
      "Game-server typed config files have one shape, a known format and bounded size",
      "critical",
      entryViolations.length === 0,
      entryViolations.length === 0
        ? `Every typed writableConfigs entry has a known format and 1 to ${GAME_CONFIG_LIMITS.fieldsPerFile} fields, within ${GAME_CONFIG_LIMITS.typedFiles} typed files and 40 KiB.`
        : `Blocked typed writableConfigs entries: ${entryViolations.join("; ")}. Drop the entry or some of its fields, or fix it as each says.`,
    ),
    policy(
      "game-server-typed-config-fields-valid",
      "Game-server typed fields have a valid pointer, type and limits",
      "critical",
      invalidFields.length === 0,
      invalidFields.length === 0
        ? "Every typed field names one value with a pointer that fits its file's format, and a type with valid limits."
        : `Blocked invalid typed field(s): ${invalidFields.join("; ")}. Drop each field named, or fix its pointer, type and limits.`,
    ),
    policy(
      "game-server-typed-config-fields-non-secret",
      "Game-server typed fields exclude secret-shaped names",
      "critical",
      secretFields.length === 0,
      secretFields.length === 0
        ? "No typed field has a secret-shaped name in its pointer."
        : `Blocked secret-shaped typed field(s) (${secretFields.join(", ")}); drop each one: a secret stays outside standing approval even with access: read (ADR 0043 D6).`,
    ),
    policy(
      "game-server-typed-config-fields-read-only",
      "Game-server read-write typed fields name no port, address, command, location or mod",
      "critical",
      readOnlyFields.length === 0,
      readOnlyFields.length === 0
        ? "No read-write typed field names a port, address, command, file location or mod."
        : `Blocked read-write typed field(s) naming a port, address, command, file location or mod (${readOnlyFields.join(", ")}); make each one access: read, or drop it.`,
    ),
  ];
}

/**
 * Deterministic SecOps policy checks for the bounded game-server action agent (`plan.gameServer.agent`,
 * ADR 0043 D6 & D7, issue #162).
 *
 * Evaluates raw fields defensively so these rules still block unsafe bounds even when a caller
 * bypasses `@opscrew/plan-schema` validation. Returns `[]` when `gameServer.agent` is absent or
 * disabled.
 */
export function evaluateGameServerPolicies(
  deployPlan: Pick<
    DeployPlan,
    "app" | "environment" | "target" | "deploy" | "scaling" | "gameServer"
  >,
): PolicyResult[] {
  const results: PolicyResult[] = [];
  const rawGameServer = deployPlan.gameServer as Record<string, unknown> | undefined;
  const rawRuntime = rawGameServer?.runtime;
  if (rawRuntime !== undefined && rawRuntime !== "docker" && rawRuntime !== "linuxgsm") {
    results.push({
      policyId: "game-server-runtime-known",
      title: "Game-server runtime is a known OpsCrew runtime",
      severity: "critical",
      passed: false,
      message: `Unknown gameServer.runtime (${JSON.stringify(String(rawRuntime).slice(0, 64))}); expected "docker" or "linuxgsm".`,
      resource: "gameServer.runtime",
    });
  }
  if (rawRuntime === "linuxgsm") {
    const lgsm =
      rawGameServer?.linuxgsm !== null && typeof rawGameServer?.linuxgsm === "object"
        ? (rawGameServer.linuxgsm as Record<string, unknown>)
        : {};
    const script = typeof lgsm.serverScript === "string" ? lgsm.serverScript : "";
    const scriptOk = LINUXGSM_SERVER_SCRIPT_RE.test(script);
    results.push({
      policyId: "game-server-linuxgsm-script-valid",
      title: "Bare-metal LinuxGSM serverScript is a valid identifier",
      severity: "critical",
      passed: scriptOk,
      message: scriptOk
        ? `LinuxGSM serverScript ${JSON.stringify(script)} matches the strict script identifier pattern.`
        : `gameServer.linuxgsm.serverScript (${JSON.stringify(script.slice(0, 64))}) must match ${LINUXGSM_SERVER_SCRIPT_RE.source}.`,
      resource: "gameServer.linuxgsm",
    });
    const rawApt = lgsm.aptPackages;
    const aptIsValidArray = rawApt === undefined || (Array.isArray(rawApt) && rawApt.length <= 24);
    const aptList = Array.isArray(rawApt) ? rawApt : [];
    const badApt = aptList.filter((pkg) => typeof pkg !== "string" || !ALLOWED_APT.has(pkg));
    const dupApt = aptIsValidArray && new Set(aptList).size !== aptList.length;
    const aptOk = aptIsValidArray && badApt.length === 0 && !dupApt;
    results.push({
      policyId: "game-server-linuxgsm-apt-allowlist",
      title: "Bare-metal LinuxGSM aptPackages stay within the curated allowlist",
      severity: "critical",
      passed: aptOk,
      message: aptOk
        ? "Every LinuxGSM apt package is in OpsCrew's curated runtime allowlist."
        : !aptIsValidArray
          ? "gameServer.linuxgsm.aptPackages must be an array of at most 24 allowlisted package names."
          : dupApt
            ? "gameServer.linuxgsm.aptPackages must not repeat package names."
            : `Unallowed LinuxGSM apt package(s): ${badApt.map((p) => JSON.stringify(String(p).slice(0, 64))).join(", ")}. Only curated Debian/Ubuntu runtime packages are permitted.`,
      resource: "gameServer.linuxgsm",
    });
    const mem = lgsm.memoryMb;
    const cpu = lgsm.cpuQuotaPercent;
    const memOk =
      mem === undefined ||
      (typeof mem === "number" && Number.isInteger(mem) && mem >= 256 && mem <= 262_144);
    const cpuOk =
      cpu === undefined ||
      (typeof cpu === "number" && Number.isInteger(cpu) && cpu >= 10 && cpu <= 6400);
    results.push({
      policyId: "game-server-linuxgsm-resources",
      title: "Bare-metal LinuxGSM systemd memory and CPU caps are bounded integers",
      severity: "critical",
      passed: memOk && cpuOk,
      message:
        memOk && cpuOk
          ? "LinuxGSM systemd resource limits are bounded integers."
          : "gameServer.linuxgsm.memoryMb (integer 256..262144) and cpuQuotaPercent (integer 10..6400) must be bounded integers so systemd unit lines cannot be injected.",
      resource: "gameServer.linuxgsm",
    });
    const rawAgentForRuntime =
      rawGameServer?.agent !== null && typeof rawGameServer?.agent === "object"
        ? (rawGameServer.agent as Record<string, unknown>)
        : undefined;
    const agentEnabledForRuntime = rawAgentForRuntime?.enabled === true;
    const consoleVal = rawAgentForRuntime?.console;
    // #600: over RCON only for a game OpsCrew sets RCON up for.
    const overRcon = consoleVal === "rcon" && linuxGsmRconGame(script) !== undefined;
    const consoleOk =
      consoleVal === "linuxgsm" ||
      overRcon ||
      (consoleVal === undefined && !agentEnabledForRuntime);
    results.push({
      policyId: "game-server-linuxgsm-console",
      title:
        "Bare-metal LinuxGSM uses linuxgsm console delivery, or RCON for a game OpsCrew sets it up for (never attach)",
      severity: "high",
      passed: consoleOk,
      message: overRcon
        ? `Console commands go over ${script}'s own RCON, ${linuxGsmRconReachable(linuxGsmRconGame(script)) ? "which answers on the game's public port" : "whose port stays off the public ports"}.`
        : consoleOk
          ? 'Bare-metal LinuxGSM uses "linuxgsm" (direct tmux) console delivery.'
          : consoleVal === "rcon"
            ? `gameServer.agent.console can't be "rcon" for ${JSON.stringify(script.slice(0, 64))} on bare metal: ${linuxGsmRconRefusal(script)}; set it to "linuxgsm", or use runtime: "docker" to reach the game over RCON.`
            : 'gameServer.agent.console must be explicitly "linuxgsm" (never omitted or "attach") when gameServer.runtime is "linuxgsm".',
      resource: "gameServer.linuxgsm",
    });
    const target = deployPlan.target as { provider?: string; shares?: unknown } | undefined;
    const linuxServer = target?.provider !== undefined && onOneServer(target.provider);
    // Spec FR-9443: a shared native game names what design counts and moves.
    const missing =
      target?.shares === undefined
        ? []
        : (["memoryMb", "diskGb", "ports"] as const).flatMap((field) =>
            lgsm[field] === undefined ? [`linuxgsm.${field}`] : [],
          );
    results.push({
      policyId: "game-server-linuxgsm-shared-limits",
      title:
        "Bare-metal LinuxGSM runs on a Linux server, and names its memory, disk and ports when it shares one",
      severity: "high",
      passed: linuxServer && missing.length === 0,
      message: !linuxServer
        ? "Bare-metal LinuxGSM requires a cloud VPS or own Linux server."
        : missing.length > 0
          ? `A native game on a shared server (target.shares) needs ${listText(missing)}: OpsCrew counts every game's memory and disk on the server and moves its ports apart from the other apps'. Set ${missing.length === 1 ? "it" : "them"} in gameServer, or give the game a server of its own.`
          : target?.shares === undefined
            ? "Bare-metal LinuxGSM targets a dedicated Linux server."
            : "Bare-metal LinuxGSM shares the server with its memoryMb, diskGb and ports set, so OpsCrew counts it and moves its ports apart from the other apps'.",
      resource: "gameServer.linuxgsm",
    });
    const isPreviewLgsm = deployPlan.environment?.previews !== undefined;
    const recreateLgsm = deployPlan.deploy?.strategy === "recreate";
    const noScalingLgsm = deployPlan.scaling === undefined;
    const noExtraServersLgsm = (deployPlan.app?.servers?.length ?? 0) === 0;
    const singleCopyOk = !isPreviewLgsm && recreateLgsm && noScalingLgsm && noExtraServersLgsm;
    results.push({
      policyId: "game-server-linuxgsm-single-copy",
      title: "Bare-metal LinuxGSM runs as a single stateful copy with recreate deploys",
      severity: "high",
      passed: singleCopyOk,
      message: singleCopyOk
        ? "Bare-metal LinuxGSM uses recreate deploys on a single persistent server without previews or scaling."
        : 'Bare-metal LinuxGSM requires deploy.strategy: "recreate" with no previews, no scaling, and no extra app.servers.',
      resource: "gameServer.linuxgsm",
    });
  }

  const rawAgent = deployPlan.gameServer?.agent as unknown;
  if (rawAgent === undefined || rawAgent === null || typeof rawAgent !== "object") return results;
  const agent = rawAgent as Record<string, unknown>;
  if (agent.enabled !== true) return results;

  const appName = deployPlan.app?.name ?? "app";
  const envName = deployPlan.environment?.name ?? "prod";

  // 0. Target eligibility (defense-in-depth when bypassing schema)
  const provider = deployPlan.target?.provider ?? "unknown";
  const isPreview = deployPlan.environment?.previews !== undefined;
  const targetSupported = onOneServer(provider) && !isPreview;
  results.push(
    policy(
      "game-server-supported-target",
      "Game-server action agent targets a persistent server",
      "critical",
      targetSupported,
      targetSupported
        ? `The game-server action agent targets ${provider} (${appName} / ${envName}), where Docker Compose and hash-approved host plans apply.`
        : `The game-server action agent cannot run on ${provider}${isPreview ? " (preview environment)" : ""}; restrict it to a persistent cloud VPS or own Linux server.`,
    ),
  );

  // 0b. Single-container recreate deploy strategy (N2: prevents <project>-app-2 and world corruption)
  const deployStrategy = deployPlan.deploy?.strategy;
  const hasScaling = deployPlan.scaling !== undefined;
  const hasExtraAppCopies = (deployPlan.app?.servers?.length ?? 0) > 0;
  const singleContainerOk = deployStrategy === "recreate" && !hasScaling && !hasExtraAppCopies;
  const singleContainerReasons = [
    ...(deployStrategy !== "recreate"
      ? [`deploy.strategy is "${String(deployStrategy)}" (must be "recreate")`]
      : []),
    ...(hasScaling ? ["scaling is configured"] : []),
    ...(hasExtraAppCopies ? ["app.servers declares extra copies"] : []),
  ];
  results.push(
    policy(
      "game-server-single-recreate-container",
      "Game-server deployment uses recreate strategy with a single app copy",
      "critical",
      singleContainerOk,
      singleContainerOk
        ? 'deploy.strategy is "recreate" with no scaling or extra app copies, keeping single-container targeting (<project>-app-1) and preventing overlapping world writes.'
        : `Blocked multi-copy or rolling game-server deployment (${singleContainerReasons.join("; ")}); set deploy.strategy to "recreate" and remove scaling/app.servers.`,
    ),
  );

  // 1. allowedActions must be a non-empty list of recognised ADR 0043 actions
  const rawActions = agent.allowedActions;
  const actions: string[] = Array.isArray(rawActions)
    ? rawActions.filter((item): item is string => typeof item === "string")
    : [];
  const unknownActions = actions.filter((action) => !KNOWN_ACTIONS.has(action));
  const actionsValid =
    Array.isArray(rawActions) &&
    actions.length > 0 &&
    actions.length === rawActions.length &&
    unknownActions.length === 0;
  results.push(
    policy(
      "game-server-allowed-actions-non-empty",
      "Game-server agent declares a non-empty list of valid allowedActions",
      "critical",
      actionsValid,
      actionsValid
        ? `Game-server standing approval permits only: ${actions.join(", ")}.`
        : unknownActions.length > 0
          ? `gameServer.agent.allowedActions contains unsupported action(s): ${unknownActions.join(", ")}.`
          : "gameServer.agent.allowedActions must be a non-empty list of approved ADR 0043 actions.",
    ),
  );

  const actionSet = new Set(actions);
  const rawWritableConfigs = agent.writableConfigs;
  const writableConfigs: Array<Record<string, unknown>> = Array.isArray(rawWritableConfigs)
    ? rawWritableConfigs.filter(
        (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object",
      )
    : [];

  // 2. config-edit requires non-empty writableConfigs, each with non-empty allowedKeys or typed
  //    fields (a typed entry names its file too; spec FR-8941)
  const configEditEnabled = actionSet.has("config-edit");
  const hasTyped = writableConfigs.some(isTypedEntry);
  const entriesMissingKeys = writableConfigs.filter((entry) =>
    isTypedEntry(entry)
      ? !Array.isArray(entry.fields) || entry.fields.length === 0
      : !Array.isArray(entry.allowedKeys) ||
        entry.allowedKeys.filter((k) => typeof k === "string" && k.trim().length > 0).length === 0,
  );
  const configEditBoundsOk =
    !configEditEnabled || (writableConfigs.length > 0 && entriesMissingKeys.length === 0);
  results.push(
    policy(
      "game-server-config-edit-bounds",
      "Game-server config-edit names explicit writableConfigs and allowedKeys",
      "critical",
      configEditBoundsOk,
      !configEditEnabled
        ? "config-edit is not in allowedActions, so no game config files are writable by the agent."
        : configEditBoundsOk
          ? `config-edit is scoped to ${writableConfigs.length} explicit config file(s) with allowlisted keys${hasTyped ? " or typed fields" : ""}.`
          : writableConfigs.length === 0
            ? 'config-edit is in allowedActions, but gameServer.agent.writableConfigs is empty; name specific relative config files and non-secret keys, or remove "config-edit".'
            : hasTyped
              ? "Every entry in gameServer.agent.writableConfigs must specify a non-empty allowedKeys list, or typed fields."
              : "Every entry in gameServer.agent.writableConfigs must specify a non-empty allowedKeys list.",
    ),
  );

  // 3. All relative paths (dataDir, worldDir, writableConfigs[].path, backupLimits.dir, buildMarkerPath)
  //    must be strictly safe relative paths with no reserved OpsCrew runtime names (N3), supported
  //    config extensions (S5), and non-overlapping backupLimits.dir (D3 & N4).
  const pathViolations: string[] = [];
  if (agent.dataDir !== undefined) {
    if (typeof agent.dataDir !== "string") {
      pathViolations.push("dataDir is not a string");
    } else {
      const issue = gameServerDataDirIssue(agent.dataDir);
      if (issue !== undefined) pathViolations.push(`dataDir "${agent.dataDir}" (${issue})`);
    }
  }
  const worldDir = typeof agent.worldDir === "string" ? agent.worldDir : undefined;
  if (agent.worldDir !== undefined) {
    if (worldDir === undefined) {
      pathViolations.push("worldDir is not a string");
    } else {
      const issue = gameServerPathIssue(worldDir);
      if (issue !== undefined) pathViolations.push(`worldDir "${worldDir}" (${issue})`);
    }
  }
  for (const [index, entry] of writableConfigs.entries()) {
    const rawPath = entry.path;
    if (typeof rawPath !== "string") {
      pathViolations.push(`writableConfigs[${index}].path is missing or not a string`);
      continue;
    }
    // A typed entry's path must fit its format (`.json` for json); an unknown format gets the
    // legacy key=value extensions here and its own block in the typed rules.
    const issue = gameServerWritableConfigPathIssue(
      rawPath,
      isTypedEntry(entry) ? typedFormat(entry) : undefined,
      entryRoot(entry),
    );
    if (issue !== undefined) {
      pathViolations.push(`"${rawPath}" (${issue})`);
    }
  }
  const rawUpdateLimits = agent.updateLimits;
  const updateLimits =
    rawUpdateLimits !== null && typeof rawUpdateLimits === "object"
      ? (rawUpdateLimits as Record<string, unknown>)
      : undefined;
  if (updateLimits?.buildMarkerPath !== undefined) {
    if (typeof updateLimits.buildMarkerPath !== "string") {
      pathViolations.push("updateLimits.buildMarkerPath is not a string");
    } else {
      const markerIssue = gameServerBuildMarkerPathIssue(updateLimits.buildMarkerPath);
      if (markerIssue !== undefined) {
        pathViolations.push(
          `updateLimits.buildMarkerPath "${updateLimits.buildMarkerPath}" (${markerIssue})`,
        );
      }
    }
  }
  const rawBackupLimits = agent.backupLimits;
  const backupLimits =
    rawBackupLimits !== null && typeof rawBackupLimits === "object"
      ? (rawBackupLimits as Record<string, unknown>)
      : undefined;
  const backupDir = typeof backupLimits?.dir === "string" ? backupLimits.dir : undefined;
  if (backupLimits !== undefined) {
    if (backupDir === undefined) {
      pathViolations.push("backupLimits.dir is missing or not a string");
    } else {
      const dirIssue = gameServerPathIssue(backupDir);
      if (dirIssue !== undefined) {
        pathViolations.push(`backupLimits.dir "${backupDir}" (${dirIssue})`);
      } else {
        if (worldDir !== undefined && gamePathsOverlap(backupDir, worldDir)) {
          pathViolations.push(
            `backupLimits.dir "${backupDir}" overlaps worldDir "${worldDir}" (pruning backups must never delete live world data)`,
          );
        }
        for (const entry of writableConfigs) {
          // Backups are in the game's data, so a file in the home folder is never among them.
          if (
            typeof entry.path === "string" &&
            entryRoot(entry) === "data" &&
            gamePathsOverlap(backupDir, entry.path)
          ) {
            pathViolations.push(
              `backupLimits.dir "${backupDir}" overlaps writableConfigs path "${entry.path}"`,
            );
          }
        }
      }
    }
  }
  results.push(
    policy(
      "game-server-writable-config-paths-safe",
      "Game-server writable and backup paths are safe, non-overlapping relative paths",
      "critical",
      pathViolations.length === 0,
      pathViolations.length === 0
        ? "All game-server data, world, writable config, and backup paths are safe, non-overlapping relative paths."
        : `Blocked unsafe game-server path(s): ${pathViolations.join("; ")}.`,
    ),
  );

  // 4. Allowlisted config keys must never match secret-shaped names (ADR 0043 D6)
  const secretKeyViolations: string[] = [];
  for (const entry of writableConfigs) {
    if (!Array.isArray(entry.allowedKeys)) continue;
    const entryPath = typeof entry.path === "string" ? entry.path : "<unknown>";
    for (const rawKey of entry.allowedKeys) {
      if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
        secretKeyViolations.push(`${entryPath}: <invalid key>`);
        continue;
      }
      if (isSecretGameConfigKey(rawKey)) {
        secretKeyViolations.push(`${entryPath}: ${rawKey}`);
      }
    }
  }
  results.push(
    policy(
      "game-server-writable-config-keys-non-secret",
      "Game-server writable config keys exclude secret-shaped names",
      "critical",
      secretKeyViolations.length === 0,
      secretKeyViolations.length === 0
        ? "No secret-shaped configuration keys are allowlisted for the game-server action agent."
        : `Blocked secret-shaped writable config key(s) (${secretKeyViolations.join(", ")}); secrets stay outside standing approval (ADR 0043 D6).`,
    ),
  );

  // 4b. Typed grants (spec FR-8941), only when a typed entry is there.
  if (hasTyped) {
    results.push(...typedConfigPolicies(writableConfigs, rawGameServer?.runtime === "linuxgsm"));
  }

  // 4c. Spec FR-9409: no grant names a field or key a linuxgsm.ports target writes, so the agent
  //     never changes a port.
  const rawLinuxGsm = rawGameServer?.linuxgsm as Record<string, unknown> | undefined;
  if (rawLinuxGsm?.ports !== undefined) {
    const checked = PortGrantsSchema.safeParse({
      ports: rawLinuxGsm.ports,
      writableConfigs: rawWritableConfigs ?? [],
    });
    const issues = (checked.error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
    results.push(
      policy(
        "game-server-agent-grants-skip-ports",
        "Game-server writable configs never name a field or key a linuxgsm.ports target writes",
        "critical",
        issues.length === 0,
        issues.length === 0
          ? "No writable config grant names a port's field or key; ports change only through a hash-approved host plan."
          : `Blocked writable config grant(s) on the game's ports (${issues.join("; ")}); the agent never changes a port.`,
      ),
    );
  }

  // 5. game-update requires updateLimits.requireBackupFirst === true, valid backupLimits.dir, and worldDir
  const gameUpdateEnabled = actionSet.has("game-update");
  const worldBackupEnabled = actionSet.has("world-backup");
  const hasRequireBackupFirst = updateLimits?.requireBackupFirst === true;
  const hasBackupDir = backupDir !== undefined && gameServerPathIssue(backupDir) === undefined;
  const hasWorldDir = worldDir !== undefined && gameServerPathIssue(worldDir) === undefined;
  const updateSafe =
    (!gameUpdateEnabled || (hasRequireBackupFirst && hasBackupDir && hasWorldDir)) &&
    (!worldBackupEnabled || (hasBackupDir && hasWorldDir));
  results.push(
    policy(
      "game-server-update-requires-backup",
      "Game-server updates and backups enforce pre-update world backup and explicit world/backup paths",
      "critical",
      updateSafe,
      !gameUpdateEnabled && !worldBackupEnabled
        ? "Neither game-update nor world-backup is in allowedActions."
        : updateSafe
          ? "game-update and world-backup enforce requireBackupFirst: true with validated worldDir and isolated backupLimits.dir (ADR 0043 D3)."
          : gameUpdateEnabled && !hasRequireBackupFirst
            ? "game-update is in allowedActions without updateLimits.requireBackupFirst: true; every game update must take a world backup first and abort if the backup fails (ADR 0043 D3)."
            : !hasWorldDir
              ? "worldDir must be configured when world-backup or game-update is in allowedActions."
              : "backupLimits.dir must be configured when world-backup or game-update is in allowedActions.",
    ),
  );

  // 6. With console: rcon or rcon, RCON stays on the agent's private network (loopback natively),
  //    behind OpsCrew's password (the 2026-12-11 amendment; feature 091). The combination block
  //    comes only with the new fields or rcon without console: rcon, so a plan without them gets
  //    the findings it always had.
  const rcon = rawRcon(agent);
  if (agent.console === "rcon" || rcon !== undefined) {
    const native = rawRuntime === "linuxgsm";
    const lgsm = rawGameServer?.linuxgsm as { serverScript?: unknown } | null | undefined;
    const own =
      native &&
      (agent.console === "rcon" || rcon?.dialect !== undefined) &&
      typeof lgsm?.serverScript === "string"
        ? linuxGsmRconGame(lgsm.serverScript)
        : undefined;
    results.push(...rconPolicies(agent, deployPlan.app, native, own));
  }
  if (
    rcon !== undefined &&
    (rcon.protocol !== undefined ||
      rcon.dialect !== undefined ||
      rcon.commands !== undefined ||
      rcon.zeroId !== undefined ||
      agent.console !== "rcon")
  ) {
    results.push(rconCombinationPolicy(agent, rcon, rawGameServer));
  }
  if (
    rawRuntime === "linuxgsm" &&
    rcon !== undefined &&
    Array.isArray(agent.writableConfigs) &&
    agent.writableConfigs.length > 0
  ) {
    const lgsm = rawGameServer?.linuxgsm as { serverScript?: unknown } | null | undefined;
    const serverScript = typeof lgsm?.serverScript === "string" ? lgsm.serverScript : undefined;
    const issues = linuxGsmRconGrantIssues(serverScript, {
      console: agent.console,
      rcon,
      writableConfigs: agent.writableConfigs,
    }).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    results.push(
      policy(
        "game-server-agent-grants-skip-rcon",
        "Game-server writable configs never name a setting OpsCrew writes for RCON",
        "critical",
        issues.length === 0,
        issues.length === 0
          ? "No writable config grant names a setting OpsCrew writes for RCON."
          : `Blocked writable config grant(s) on RCON settings (${issues.join("; ")}); nobody reads or changes RCON settings through config-edit.`,
      ),
    );
  }

  // 6b. Controls (spec FR-9170), only when the agent lists them.
  if (Array.isArray(agent.controls)) {
    results.push(...controlPolicies(agent.controls, actionSet, rcon?.dialect));
  }

  // 7. Explicit ADR 0043 D7 / Constitution I disclosure naming who on the server can exceed bounds
  results.push(
    policy(
      "game-server-bounds-disclosure",
      "Disclosure: who on the server can exceed game-server agent bounds (ADR 0043 D7)",
      "info",
      true,
      `The game-server action agent's bearer token is scoped to ${appName} (${envName}) and enforces the root-owned read-only bounds manifest at /etc/opscrew/game-agent/${appName}/bounds.json (installed by a SHA-256 hash-approved host plan). However, anything with root on the server, access to the deploy user, or access to the Docker daemon (including a self-hosted deploy runner running repository code in the \`docker\` group on that server) can alter the bounds manifest or the game container directly and exceed these bounds.`,
    ),
  );

  return results;
}
