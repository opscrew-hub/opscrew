// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
import {
  AppNameSchema,
  type DeployPlan,
  type GameServerAgent,
  gameServerAgentOf,
  linuxGsmOf,
  linuxGsmRconToken,
} from "@opscrew/plan-schema";
import { appDir } from "../edge";
import {
  GAME_AGENT_AUDIT_LOG_FILE,
  GAME_AGENT_BACKUP_PREFIX,
  GAME_AGENT_BOUNDS_FILE,
  GAME_AGENT_CONTROL_PREFIX,
  GAME_AGENT_DATA_PREFIX,
  GAME_AGENT_ENV_FILE,
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_RECOVERY_PREFIX,
  GAME_AGENT_SERVICE,
  GAME_CONSOLE_RELAY_SERVICE,
  gameConsoleOf,
} from "../runtime/game-agent";
import {
  GAME_CONSOLE_TOKEN_FORM,
  NATIVE_GAME_URL_PATTERN,
} from "../runtime/native-game-agent-script";
import { shellQuote } from "../runtime/services";
import { agentSecretOf, agentVariablesOf, connectionLines, connectionParts } from "./agent-hosts";
import { PIPELINE_FACTS } from "./git-host-facts";
import { type DeployValue, deployValueEnv, readSecretName, storeReadLines } from "./secret-store";
import { MOVE_HELD_TEST, printfFormat, provisionCommand, uploadDir } from "./shared";

/** Per-environment bearer token secret for the game-server action agent (ADR 0043 D2). */
export const GAME_AGENT_TOKEN_SECRET = "OPSCREW_GAME_AGENT_TOKEN";

/** Repository variable holding the outbound WebSocket URL (`wss://...`) for the game agent. */
export const GAME_AGENT_URL_VARIABLE = "OPSCREW_GAME_AGENT_URL";

/**
 * Bitbucket's one variable for the agent: the address, a space and the token. There, anyone who may
 * start a pipeline may replace a deployment variable for that run, so with two they could send the
 * stored token to an address of their own.
 */
export const GAME_AGENT_CONNECTION_VARIABLE = "OPSCREW_GAME_AGENT_CONNECTION";

/** The form of a game agent's token (`grep -E`, bash `=~`). */
export const GAME_AGENT_TOKEN_PATTERN = "^opscrew_game_agent_[a-zA-Z0-9_-]{43,128}$";
/**
 * `GAME_CONSOLE_TOKEN_FORM` for an sh step, which runs in Alpine too: musl's regular expressions
 * refuse a repeat above 255, so its upper limits, before and after the point, are lengths instead.
 */
const CONSOLE_TOKEN_PATTERN = String.raw`^[A-Za-z0-9+/_=-]{8,}\.[A-Fa-f0-9]{32,}$`;
const CONSOLE_TOKEN_MAX = { body: 512, hex: 256 } as const;

/**
 * RCON's password for a native game's agent (feature 091, spec FR-9112): the deploy secret, and
 * its line in the agent's credentials file.
 */
export const GAME_RCON_PASSWORD_SECRET = "OPSCREW_GAME_RCON_PASSWORD";

/**
 * The generated app variable that holds RCON's password of a native game
 * (`gameServer.agent.rcon.passwordVar`), which the deploy gives its agent from
 * {@link GAME_RCON_PASSWORD_SECRET}; `undefined` for every other plan. In Docker the game reads it
 * from its own environment instead.
 */
export function nativeRconVariable(plan: DeployPlan): string | undefined {
  return linuxGsmOf(plan) === undefined ? undefined : gameServerAgentOf(plan)?.rcon?.passwordVar;
}

/** A game's agent's address and token: a repository variable and a secret at the Git host. */
const agentConnection = (): DeployValue[] => [
  { name: GAME_AGENT_URL_VARIABLE, variable: true, optional: true },
  { name: GAME_AGENT_TOKEN_SECRET, optional: true },
];

/**
 * What {@link nativeGameAgentStep} reads; nothing for a plan without a native game's agent. The
 * token of a game that makes its console's token itself can be missing, as its connection can.
 */
export function nativeGameAgentValues(plan: DeployPlan): readonly DeployValue[] {
  if (linuxGsmOf(plan) === undefined || gameServerAgentOf(plan) === undefined) return [];
  if (nativeRconVariable(plan) === undefined) return agentConnection();
  const rcon = { name: GAME_RCON_PASSWORD_SECRET };
  return [...agentConnection(), linuxGsmRconToken(plan) ? { ...rcon, optional: true } : rcon];
}

/**
 * Native code and permissions belong to the approved host plan. This single step
 * only replaces the deploy user's credentials. Keep secret values out of argv,
 * remote shell source, and the environment inherited by other tools. For a plan with
 * `gameServer.agent.rcon` it also delivers RCON's password, the value of `passwordVar`
 * ({@link GAME_RCON_PASSWORD_SECRET}, feature 091); every other plan's step stays as it was. For a
 * game that makes its console's token itself (#601) that value is the token, which its owner can
 * only make once the game runs: until then the agent goes without it.
 */
export function nativeGameAgentStep(
  plan: DeployPlan,
  reach: { env: readonly string[]; prelude: readonly string[] },
  on: (command: string) => string,
): string[] {
  const agent = gameServerAgentOf(plan);
  if (linuxGsmOf(plan) === undefined || agent === undefined) return [];
  const { rcon } = agent;
  const token = linuxGsmRconToken(plan);
  const { clear, install, active } = nativeAgentCommands(plan, on);
  const values = nativeGameAgentValues(plan);
  const env = [...reach.env, ...deployValueEnv(plan, values)];
  return [
    "- name: Deliver the native game agent credentials",
    ...(env.length > 0 ? ["  env:", ...env] : []),
    "  run: |",
    "    set +x",
    "    set -euo pipefail",
    ...storeReadLines(plan, values),
    '    _url="${OPSCREW_GAME_AGENT_URL:-}"',
    '    _token="${OPSCREW_GAME_AGENT_TOKEN:-}"',
    "    export -n _url _token",
    "    unset OPSCREW_GAME_AGENT_URL OPSCREW_GAME_AGENT_TOKEN",
    ...(rcon === undefined
      ? []
      : [
          `    _rcon="\${${GAME_RCON_PASSWORD_SECRET}:-}"`,
          "    export -n _rcon",
          `    unset ${GAME_RCON_PASSWORD_SECRET}`,
        ]),
    ...reach.prelude,
    `    _endpoint=${shellQuote(NATIVE_GAME_URL_PATTERN)}`,
    '    if [[ -z "$_token" ]]; then',
    `      ${clear}`,
    '      echo "::warning::The native game agent is waiting for a dashboard token."',
    '    elif [[ ! "$_url" =~ $_endpoint || ! "$_token" =~ ' +
      GAME_AGENT_TOKEN_PATTERN +
      " ]]; then",
    `      ${clear}`,
    '      echo "::error::Invalid game agent URL or token. Configure the game agent in the dashboard and run the workflow again." >&2',
    "      exit 1",
    ...(rcon === undefined
      ? []
      : token
        ? tokenLines(plan, { clear, install, variable: rcon.passwordVar })
        : [
            '    elif [[ ! "$_rcon" =~ ^[A-Za-z0-9]{24,128}$ ]]; then',
            `      ${clear}`,
            `      echo "::error::RCON's password (the secret ${readSecretName(plan, GAME_RCON_PASSWORD_SECRET)}) isn't 24 to 128 letters and digits. Leave ${rcon.passwordVar} to OpsCrew, which generates it: run opscrew provision (opscrew game migrate while a move from Docker is not finished), then this workflow again." >&2`,
            "      exit 1",
          ]),
    "    else",
    rcon === undefined
      ? `      printf 'OPSCREW_GAME_AGENT_URL=%s\\nOPSCREW_GAME_AGENT_TOKEN=%s\\n' "$_url" "$_token" | ${install}`
      : `      printf 'OPSCREW_GAME_AGENT_URL=%s\\nOPSCREW_GAME_AGENT_TOKEN=%s\\n${GAME_RCON_PASSWORD_SECRET}=%s\\n' "$_url" "$_token" "$_rcon" | ${install}`,
    "    fi",
    rcon === undefined ? "    unset _url _token" : "    unset _url _token _rcon",
    `    ${active}`,
  ];
}

/**
 * What the delivery runs on the server: `clear` removes the native agent's credentials, `install`
 * replaces them with its standard input, and `active` fails unless the agent's service runs.
 */
function nativeAgentCommands(plan: DeployPlan, on: (command: string) => string) {
  const unit = `opscrew-game-agent-${AppNameSchema.parse(plan.app.name)}.service`;
  const dir = appDir(plan);
  return {
    clear: on(`cd ${dir} && rm -f -- ${GAME_AGENT_ENV_FILE}`),
    install: on(
      [
        "set -eu",
        "umask 077",
        `cd ${dir}`,
        `tmp=$(mktemp .${GAME_AGENT_ENV_FILE}.XXXXXXXX)`,
        'trap "rm -f -- $tmp" EXIT',
        'cat > "$tmp"',
        'chmod 600 "$tmp"',
        `mv -fT -- "$tmp" ${GAME_AGENT_ENV_FILE}`,
      ].join("; "),
    ),
    active: on(`systemctl is-active --quiet ${unit}`),
  };
}

/**
 * {@link nativeGameAgentStep} for a pipeline outside GitHub (#637), in POSIX sh, with the same
 * rules. `take`, before the job starts its other tools, moves the values out of the variables
 * ({@link gameAgentVariables}) into shell variables that no program inherits; `deliver` then
 * checks them and gives them to the server on standard input. `read` prints a variable's value (or,
 * where the platform's values may be files, the content of a file it names), whose line end is left
 * out; a line end inside a value is refused. None for a plan without a native game's agent.
 */
export function nativeGameAgentLines(
  plan: DeployPlan,
  on: (command: string) => string,
  read: (name: string) => string,
): { take: string[]; deliver: string[] } {
  const agent = gameServerAgentOf(plan);
  if (linuxGsmOf(plan) === undefined || agent === undefined) return { take: [], deliver: [] };
  const names = gameAgentVariables(plan);
  const [url = "", token = ""] = names;
  const rcon =
    agent.rcon === undefined
      ? undefined
      : {
          name: readSecretName(plan, GAME_RCON_PASSWORD_SECRET),
          variable: agent.rcon.passwordVar,
        };
  const single = PIPELINE_FACTS[plan.cicd.provider].pinsServerAddress;
  // Spaced: `$((` would start an arithmetic expansion.
  const value = (name: string) => `$( (${read(name)}) | tr -d '\\r')`;
  const take = [
    "set +x",
    // A variable a run brought in under these names would stay exported.
    "unset _agent _agent_url _agent_token _agent_rcon",
    ...(single
      ? connectionParts(url, "_agent")
      : [`_agent_url="${value(url)}"`, `_agent_token="${value(token)}"`]),
    ...(rcon === undefined ? [] : [`_agent_rcon="${value(rcon.name)}"`]),
    `unset ${names.join(" ")}`,
  ];
  const { clear, install, active } = nativeAgentCommands(plan, on);
  const again = "then run this pipeline again.";
  const removed = "so the agent's old credentials were removed from the server.";
  const say = (text: string) => `  echo ${shellQuote(text)}`;
  const where = single
    ? `${url} doesn't hold the game agent's address (wss://...), a space and its token`
    : `The game agent's address (${url}, wss://...) or its token (${token}) isn't one the dashboard gives`;
  const store = `'${GAME_AGENT_URL_VARIABLE}=%s\\n${GAME_AGENT_TOKEN_SECRET}=%s\\n`;
  const connection = `  printf ${store}' "$_agent_url" "$_agent_token" | ${install}`;
  const deliver = [
    // One line only: grep would look at each line of a longer value by itself.
    `agent_has() { [ "$(printf '%s\\n' "$1" | wc -l)" -eq 1 ] && printf '%s\\n' "$1" | LC_ALL=C grep -Eq "$2"; }`,
    'if [ -z "$_agent_token" ]; then',
    `  ${clear}`,
    say(
      `Warning: The game's agent waits for a dashboard token. ${single ? `Store the dashboard's address, a space and the agent's token in ${url}` : `Store the dashboard's address in ${url} and the agent's token in ${token}`}, ${again}`,
    ),
    `elif ! { agent_has "$_agent_url" ${shellQuote(NATIVE_GAME_URL_PATTERN)} && agent_has "$_agent_token" ${shellQuote(GAME_AGENT_TOKEN_PATTERN)}; }; then`,
    `  ${clear}`,
    `${say(`${where}, ${removed} Copy both from the dashboard, ${again}`)} >&2`,
    "  exit 1",
    ...(rcon === undefined
      ? []
      : linuxGsmRconToken(plan)
        ? [
            'elif [ -z "$_agent_rcon" ]; then',
            connection,
            say(
              `Warning: The game's remote console waits for its token. Make one in the game's own console with server.GenerateAPIToken, store it with ${storeValue(plan, rcon.variable)}, ${again}`,
            ),
            `elif _agent_body="\${_agent_rcon%.*}" _agent_hex="\${_agent_rcon##*.}" && ! { [ "\${#_agent_body}" -le ${CONSOLE_TOKEN_MAX.body} ] && [ "\${#_agent_hex}" -le ${CONSOLE_TOKEN_MAX.hex} ] && agent_has "$_agent_rcon" ${shellQuote(CONSOLE_TOKEN_PATTERN)}; }; then`,
            `  ${clear}`,
            `${say(`The token of the game's remote console (${rcon.name}) doesn't look like one the game makes (a long text, a point and hexadecimal digits), ${removed} Make one in the game's own console with server.GenerateAPIToken, store it with ${storeValue(plan, rcon.variable)}, ${again}`)} >&2`,
            "  exit 1",
          ]
        : [
            `elif ! agent_has "$_agent_rcon" '^[A-Za-z0-9]{24,128}$'; then`,
            `  ${clear}`,
            `${say(`RCON's password (${rcon.name}) isn't 24 to 128 letters and digits, ${removed} Leave ${rcon.variable} to OpsCrew, which generates it: run ${provisionCommand(plan)}, ${again}`)} >&2`,
            "  exit 1",
          ]),
    "else",
    rcon === undefined
      ? connection
      : `  printf ${store}${GAME_RCON_PASSWORD_SECRET}=%s\\n' "$_agent_url" "$_agent_token" "$_agent_rcon" | ${install}`,
    "fi",
    `unset _agent_url _agent_token _agent_rcon${linuxGsmRconToken(plan) ? " _agent_body _agent_hex" : ""}`,
    `if ! ${active}; then`,
    `${say(`The game agent's service isn't running on the server. Run ${provisionCommand(plan)} to put it back, ${again}`)} >&2`,
    "  exit 1",
    "fi",
  ];
  return { take: [take.join("\n")], deliver: [deliver.join("\n")] };
}

/** The command that stores the app's value `name`: `opscrew values set` where it writes there. */
function storeValue(plan: DeployPlan, name: string): string {
  return PIPELINE_FACTS[plan.cicd.provider].storeValue(plan, name);
}

/**
 * With a token the game makes itself, and the owner may not have made yet: without it the agent gets
 * its connection alone, so that it runs meanwhile. One of another form is a mistake to fix.
 */
function tokenLines(
  plan: DeployPlan,
  { clear, install, variable }: { clear: string; install: string; variable: string },
): string[] {
  const name = readSecretName(plan, GAME_RCON_PASSWORD_SECRET);
  return [
    '    elif [[ -z "$_rcon" ]]; then',
    `      printf 'OPSCREW_GAME_AGENT_URL=%s\\nOPSCREW_GAME_AGENT_TOKEN=%s\\n' "$_url" "$_token" | ${install}`,
    `      echo "::warning::The game's remote console waits for its token. Make one in the game's own console with server.GenerateAPIToken, store it with opscrew values set ${variable}, then run this workflow again."`,
    `    elif [[ ! "$_rcon" =~ ^${GAME_CONSOLE_TOKEN_FORM}$ ]]; then`,
    `      ${clear}`,
    `      echo "::error::The token of the game's remote console (the secret ${name}) doesn't look like one the game makes: a long text, a point and hexadecimal digits. Make one in the game's own console with server.GenerateAPIToken, store it with opscrew values set ${variable}, then run this workflow again." >&2`,
    "      exit 1",
  ];
}

/** What the upload step reads for a Docker game's agent: its URL and the environment's token. */
export function gameAgentUploadValues(plan: DeployPlan): readonly DeployValue[] {
  return linuxGsmOf(plan) !== undefined || gameServerAgentOf(plan) === undefined
    ? []
    : agentConnection();
}

/** The base name of the secret with the game agent's token on `plan`'s Git host. */
export function gameAgentSecret(plan: Pick<DeployPlan, "cicd">): string {
  return agentSecretOf(plan, {
    token: GAME_AGENT_TOKEN_SECRET,
    connection: GAME_AGENT_CONNECTION_VARIABLE,
  });
}

/**
 * The variables a pipeline outside GitHub reads for a game's agent, under the names GitHub has
 * them: the address's is the same for every environment, the token's has the environment's prefix.
 * On Bitbucket {@link GAME_AGENT_CONNECTION_VARIABLE} alone holds both. Last, for a native game
 * with RCON, {@link GAME_RCON_PASSWORD_SECRET}. None for every other plan.
 */
export function gameAgentVariables(plan: DeployPlan): string[] {
  if (gameServerAgentOf(plan) === undefined) return [];
  return [
    ...agentVariablesOf(plan, {
      url: GAME_AGENT_URL_VARIABLE,
      token: GAME_AGENT_TOKEN_SECRET,
      connection: GAME_AGENT_CONNECTION_VARIABLE,
    }),
    ...(nativeRconVariable(plan) === undefined
      ? []
      : [readSecretName(plan, GAME_RCON_PASSWORD_SECRET)]),
  ];
}

/**
 * Reads the one variable `name` into `$_agent_url` and `$_agent_token` (POSIX sh; any white space
 * between and around them), both empty without it. A value of another form stops the job; the
 * message never shows it.
 */
export function gameAgentConnectionLines(name: string): string[] {
  return connectionLines(name, {
    into: "_agent",
    tokenPattern: GAME_AGENT_TOKEN_PATTERN,
    whose: "the game agent's",
  });
}

/**
 * The folders the game agent's Compose services bind-mount, relative to the app's folder, which
 * the deploy (and a restore drill, in its own folder) creates as the deploy user before Compose
 * would create them as root: `game-data/<dataDir>`, its `<worldDir>` when set (unless
 * `includeWorldDir` is `false`, while a migration move marker holds the app),
 * `game-backups/<backupLimits.dir>` when set, and `game-control/<dataDir>` with `game-update`.
 */
export function gameAgentFolders(
  agent: GameServerAgent,
  options: { includeWorldDir?: boolean } = {},
): string[] {
  const { includeWorldDir = true } = options;
  const dataRoot = `${GAME_AGENT_DATA_PREFIX}/${agent.dataDir}`;
  return [
    dataRoot,
    ...(includeWorldDir && agent.worldDir !== undefined ? [`${dataRoot}/${agent.worldDir}`] : []),
    ...(agent.backupLimits !== undefined
      ? [`${GAME_AGENT_BACKUP_PREFIX}/${agent.backupLimits.dir}`]
      : []),
    ...(agent.allowedActions.includes("game-update")
      ? [`${GAME_AGENT_CONTROL_PREFIX}/${agent.dataDir}`]
      : []),
  ];
}

/**
 * ` && mkdir -p -m 0700 <prefix>game-config-recovery/<dataDir>`, beside {@link gameAgentFolders}:
 * with typed config grants (feature 089), the agent's recovery folder, which holds copies of the
 * game's config files and only the agent mounts. `""` otherwise, so the deploy and the restore
 * drill of every other plan stay as they were.
 */
export function gameAgentPrivateMkdir(agent: GameServerAgent, prefix = ""): string {
  const typed = (agent.writableConfigs ?? []).some((entry) => "fields" in entry);
  return typed
    ? ` && mkdir -p -m 0700 ${prefix}${GAME_AGENT_RECOVERY_PREFIX}/${agent.dataDir}`
    : "";
}

/**
 * Upload step lines run as the `deploy` user on the app's server before `docker compose up`:
 * - writes `game-agent.env` in the upload's folder via stdin with `umask 077` (never in command args or logs);
 * - records `OPSCREW_DEPLOY_UID` / `OPSCREW_DEPLOY_GID` in `.env` (idempotently, preserving other keys);
 * - pre-creates `game-data/<dataDir>`, `game-data/<dataDir>/<worldDir>` (when set), isolated
 *   sibling `game-backups/<backupLimits.dir>` (when set), `game-control/<dataDir>` (with
 *   `game-update`), `game-config-recovery/<dataDir>` with mode 0700 (with typed config grants),
 *   and the `game-agent.audit.jsonl` file
 *   (`chmod 0640`) so Docker never creates root-owned directories in their place.
 * `read` is the shell, inside double quotes, that gives a variable's value: by default the step's
 * own, which GitHub's `env:` names without the environment's prefix ({@link gameAgentUploadValues}).
 */
export function gameAgentUploadLines(
  plan: DeployPlan,
  dir: string,
  on: (command: string) => string,
  read: { url: string; token: string } = {
    url: `\${${GAME_AGENT_URL_VARIABLE}:-}`,
    token: `\${${GAME_AGENT_TOKEN_SECRET}:-}`,
  },
): string[] {
  const agent = gameServerAgentOf(plan);
  if (linuxGsmOf(plan) !== undefined || agent === undefined) return [];
  const ids =
    '{ { [ ! -e .env ] || sed "/^OPSCREW_DEPLOY_[UG]ID=/d" .env; } && printf "OPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n" "$(id -u)" "$(id -g)"; } > .env.ids && mv -f .env.ids .env';
  const allFolders = gameAgentFolders(agent).join(" ");
  const privateMkdir = gameAgentPrivateMkdir(agent);
  const mkdir =
    agent.worldDir === undefined
      ? `mkdir -p ${allFolders}${privateMkdir}`
      : `if ${MOVE_HELD_TEST}; then mkdir -p ${gameAgentFolders(agent, { includeWorldDir: false }).join(" ")}; else mkdir -p ${allFolders}; fi${privateMkdir}`;
  const prepare = `${mkdir} && touch ${GAME_AGENT_AUDIT_LOG_FILE} && chmod 0640 ${GAME_AGENT_AUDIT_LOG_FILE}`;
  return [
    `    printf '${GAME_AGENT_URL_VARIABLE}=%s\\n${GAME_AGENT_TOKEN_SECRET}=%s\\n' "${read.url}" "${read.token}" | ${on(`umask 077 && cat > ${uploadDir(dir)}/${GAME_AGENT_ENV_FILE}`)}`,
    `    ${on(`cd ${dir} && ${ids} && ${prepare}`)}`,
  ];
}

/**
 * Recreates the game-server action agent and its scoped proxy after a deploy switch, and the
 * console relay with `console: linuxgsm`.
 */
export function gameAgentRestart(plan: DeployPlan, folder: string): string[] {
  const relay = gameConsoleOf(plan) === "linuxgsm" ? [GAME_CONSOLE_RELAY_SERVICE] : [];
  const services = [GAME_AGENT_PROXY_SERVICE, GAME_AGENT_SERVICE, ...relay].join(" ");
  return [
    `if ! docker compose up -d --no-deps --force-recreate ${services}; then`,
    `  printf ${printfFormat(`::warning::The new version serves, but the game-server action agent did not start again (the reason is above). Check docker compose logs ${GAME_AGENT_SERVICE} in %s on the server.`)} ${folder}`,
    "fi",
  ];
}

/**
 * Cleanly stops and removes the game-server action agent, its scoped proxy, its console relay,
 * `game-agent.env`, any legacy `game-agent.bounds.json`, and `game-agent/` when `gameServer.agent`
 * is disabled or removed (ADR 0043 D1). Keeps `game-agent.audit.jsonl`, `game-data/`, and
 * `game-backups/` intact; safe no-op when absent.
 */
export function gameAgentRemoval(project: string): string[] {
  return [
    `for service in ${GAME_AGENT_PROXY_SERVICE} ${GAME_AGENT_SERVICE} ${GAME_CONSOLE_RELAY_SERVICE}; do`,
    `  ids="$(docker ps -aq --filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=$service)"`,
    '  if [ -n "$ids" ]; then docker rm -f $ids > /dev/null; fi',
    "done",
    `rm -f ${GAME_AGENT_ENV_FILE} ${GAME_AGENT_BOUNDS_FILE}`,
    "rm -rf game-agent",
  ];
}
