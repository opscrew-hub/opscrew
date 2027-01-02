// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
import type { DeployPlan } from "@opscrew/plan-schema";
import { AGENT_PROXY_SERVICE, AGENT_SERVICE } from "../runtime/agent";
import { agentSecretOf, agentVariablesOf, connectionLines } from "./agent-hosts";
import type { DeployValue } from "./secret-store";
import { ACTIVE_WORKERS_DIR, INTO_ENV, printfFormat, scaledWorkers, uploadDir } from "./shared";

/**
 * The deploy secret of OpsCrew's agent's token (ADR 0036, 5), before `deploySecretName`:
 * `OPSCREW_AGENT_TOKEN` for the first app's prod, `OPSCREW_DOCS_STAGING_AGENT_TOKEN` for the app
 * `docs`'s staging.
 */
export const AGENT_TOKEN_SECRET = "OPSCREW_AGENT_TOKEN";

/** The repository variable with the dashboard's URL for the agent, shared by every app. */
export const AGENT_URL_VARIABLE = "OPSCREW_AGENT_URL";

/** The one variable with the agent's address, a space and its token, where the host needs one. */
export const AGENT_CONNECTION_VARIABLE = "OPSCREW_AGENT_CONNECTION";

const AGENT_NAMES = {
  url: AGENT_URL_VARIABLE,
  token: AGENT_TOKEN_SECRET,
  connection: AGENT_CONNECTION_VARIABLE,
} as const;

/** The base name of the secret with the agent's token on `plan`'s Git host. */
export function agentSecret(plan: Pick<DeployPlan, "cicd">): string {
  return agentSecretOf(plan, AGENT_NAMES);
}

/** The variables `plan`'s pipeline reads for the agent ({@link agentVariablesOf}). */
export function agentVariables(plan: DeployPlan): string[] {
  return agentVariablesOf(plan, AGENT_NAMES);
}

/**
 * Reads the one variable `name` into `$_dashboard_url` and `$_dashboard_token`
 * ({@link connectionLines}), before anything reaches the server: provision can't read it back, so
 * its form is checked here. One of another form leaves both empty with a warning, so the agent never
 * fails a deploy or a rollback. The dashboard's tokens have no spaces.
 */
export function agentConnectionLines(name: string): string[] {
  return connectionLines(name, {
    into: "_dashboard",
    tokenPattern: "^[!-~]+$",
    whose: "OpsCrew's agent's",
    wide: true,
    goOn: "this run goes on without the agent, and the dashboard can't show this app's logs and status",
  });
}

/** The agent's env file in the app's folder: its URL and token, owner-only. */
export const AGENT_ENV_FILE = "agent.env";

/** The deploy's progress in the app's folder, one line per step change (data-model 7). */
export const PROGRESS_FILE = ".deploy-progress";

/**
 * The start script's output in the app's folder, its last {@link OUTPUT_BYTES} bytes, which the
 * agent sends masked when the deploy failed (ADR 0036, amendment of 2026-12-04).
 */
export const OUTPUT_FILE = ".deploy-output";

/** The most of the start script's output {@link OUTPUT_FILE} keeps: 256 KiB. */
const OUTPUT_BYTES = 262144;

/**
 * The variable the start and rollback scripts read the run's id from on the app's machine. The
 * deploy step passes the runner's `GITHUB_RUN_ID` in ({@link WITH_RUN_ID}) rather than GitHub
 * writing `${{ github.run_id }}` into the script: a `run:` script with any expression in it is one
 * expression to GitHub, which refuses the workflow when one is longer than 21000 characters (the
 * start step with snapshots and PostgreSQL is longer, issue #96).
 */
export const RUN_ID_VARIABLE = "OPSCREW_RUN_ID";

/** The words before `sh` that start a script's shell with {@link RUN_ID_VARIABLE} from `variable`. */
export const withRunId = (variable: string) => `env ${RUN_ID_VARIABLE}="$${variable}"`;

/** {@link withRunId} with the id of a run on GitHub, Forgejo or Gitea. */
export const WITH_RUN_ID = withRunId("GITHUB_RUN_ID");

/**
 * The start script's run id when nothing gave it one: the controllers on the server run the kept
 * script again (`.controllers/start.sh`) with no deploy's id, and `set -u` would stop it.
 */
export const RUN_ID_OR_NONE = `: "\${${RUN_ID_VARIABLE}:=0}"`;

/** The run's id in a script started with {@link WITH_RUN_ID}. */
const RUN_ID = `"$${RUN_ID_VARIABLE}"`;

/** The server's UTC time, as `.deploy-progress` has it. */
const NOW = "$(date -u +%Y-%m-%dT%H:%M:%SZ)";

/**
 * What the start script's EXIT trap runs first with the agent: the current step `failed`, unless
 * the script wrote `done` ({@link progressFunctions}).
 */
export const PROGRESS_EXIT = "progress_exit";

/**
 * Writes `$APP_IMAGE` to `.env` in the app's folder with the deploy user's ids, which the agent's
 * Compose `user` requires: the switch's `.env` with the agent.
 */
export const WRITE_ENV_WITH_IDS = `printf 'APP_IMAGE=%s\\nOPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n' "$APP_IMAGE" "$(id -u)" "$(id -g)" ${INTO_ENV}`;

/** The services Compose starts without being named, but not the agent's two (a word list in sh). */
const OTHER_SERVICES = `$(docker compose config --services | grep -vxE '${AGENT_SERVICE}|${AGENT_PROXY_SERVICE}')`;

/**
 * The start script's pull with the agent: the images of every service Compose pulls without one
 * (those with a profile left out, as Compose leaves them out), but not the agent's two. Their own
 * `up` after the switch pulls them ({@link agentRestart}), where a failure only warns, so a
 * registry that refuses the agent's image never fails the deploy.
 */
export const AGENT_PULL = `docker compose pull ${OTHER_SERVICES}`;

/**
 * The lines that give a script started without {@link WITH_RUN_ID} the run's id, in the app's
 * folder: from the line this run's upload wrote to {@link PROGRESS_FILE} ({@link agentUploadLines}).
 */
export const RUN_ID_FROM_PROGRESS = `${RUN_ID_VARIABLE}="$(tail -n 1 ${PROGRESS_FILE} | cut -f 1)"`;

/**
 * Compose's `up` of every service but the agent's two, whose own `up` ({@link agentRestart}) only
 * warns when it fails.
 */
export const AGENT_LEFT_OUT_UP = `docker compose up -d ${OTHER_SERVICES}`;

/**
 * What the upload step reads for the agent: the dashboard's URL, a repository variable at the Git host,
 * and the environment's token, its deploy secret, each under its own name.
 */
export const AGENT_VALUES: readonly DeployValue[] = [
  { name: AGENT_URL_VARIABLE, variable: true, optional: true },
  { name: AGENT_TOKEN_SECRET, optional: true },
];

/**
 * The upload step's lines for the agent, `on` the app's machine (a command there, without single
 * quotes), in the app's folder `dir`:
 * - `agent.env`, in the upload's folder there, from the step's URL and token, on the command's stdin with `umask 077`, never in a
 *   command line or the log;
 * - the deploy user's ids in `.env` (`id -u`, `id -g` there), its other lines kept, before any
 *   Compose command of the deploy: the agent's Compose `user` requires them;
 * - `.deploy-progress` emptied, with this run's `upload running`; the run's id (the runner's
 *   `GITHUB_RUN_ID`) comes on the command's stdin, so the step holds no GitHub expression
 *   ({@link RUN_ID_VARIABLE});
 * - with workers that scale in `plan`, the folder the agent mounts their lists from, owned by the
 *   deploy user, whom the controller runs as too.
 *
 * `read` is the shell, inside double quotes, that gives each value: by default the step's own, as
 * GitHub's `env:` names them ({@link AGENT_VALUES}).
 */
export function agentUploadLines(
  dir: string,
  on: (command: string) => string,
  plan?: DeployPlan,
  read: { url: string; token: string; run: string } = {
    url: `\${${AGENT_URL_VARIABLE}:-}`,
    token: `\${${AGENT_TOKEN_SECRET}:-}`,
    run: "$GITHUB_RUN_ID",
  },
): string[] {
  const lists =
    plan !== undefined && scaledWorkers(plan).length > 0
      ? `(umask 077 && mkdir -p ${ACTIVE_WORKERS_DIR}) && `
      : "";
  const ids =
    '{ { [ ! -e .env ] || sed "/^OPSCREW_DEPLOY_[UG]ID=/d" .env; } && printf "OPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n" "$(id -u)" "$(id -g)"; } > .env.ids && mv -f .env.ids .env';
  const progress = `printf "%s\\tupload\\trunning\\t%s\\n" "$run" "${NOW}" > ${PROGRESS_FILE}`;
  return [
    `    printf '${AGENT_URL_VARIABLE}=%s\\n${AGENT_TOKEN_SECRET}=%s\\n' "${read.url}" "${read.token}" | ${on(`umask 077 && cat > ${uploadDir(dir)}/${AGENT_ENV_FILE}`)}`,
    `    printf '%s\\n' "${read.run}" | ${on(`cd ${dir} && IFS= read -r run && ${lists}${ids} && ${progress}`)}`,
  ];
}

/**
 * The start script's progress lines (POSIX sh, in the app's folder, after `cd`): `progress <step>
 * <state>` appends this run's line to `.deploy-progress` with the server's UTC time and remembers
 * the step, after the line of the step before `done` when it was still `running` (FR-4010: each
 * step `running`, then `done` or `failed`); `progress_exit` writes the current step `failed`
 * unless a `done` was written; the script's EXIT trap runs it first. The upload step wrote
 * `upload running`.
 *
 * From there on the script's output (stdout and stderr, both on stdout) still reaches the
 * workflow's log through `tee`, and its last {@link OUTPUT_BYTES} bytes go to
 * {@link OUTPUT_FILE} (mode 0640, written when the script ends), through two FIFOs in a temporary
 * folder. `progress_exit` first puts the output back and waits for the file, so the file is
 * whole before the agent reads a `failed` line.
 */
export function progressFunctions(logout: string): string[] {
  return [
    `progress_line() { printf '%s\\t%s\\t%s\\t%s\\n' ${RUN_ID} "$1" "$2" "${NOW}" >> ${PROGRESS_FILE}; }`,
    "progress() {",
    '  if [ "$1" != "$progress_step" ] && [ "$progress_state" = running ]; then progress_line "$progress_step" done; fi',
    '  progress_step="$1"',
    '  progress_state="$2"',
    '  progress_line "$1" "$2"',
    "}",
    'output_end() { exec 1>&3 2>&4; wait "$output_pid" || true; rm -rf "$output_dir"; }',
    `${PROGRESS_EXIT}() { output_end; if [ "$progress_state" != done ]; then progress "$progress_step" failed; fi; }`,
    "progress_step=upload",
    "progress_state=running",
    'output_dir="$(mktemp -d)"',
    'mkfifo "$output_dir/all" "$output_dir/kept"',
    // Docker makes a folder of the agent's mount when the file is missing, as with a start script the
    // user kept from before it: the script can't write there, and `tee` would then end the deploy.
    `if [ -d ${OUTPUT_FILE} ]; then rmdir ${OUTPUT_FILE} 2> /dev/null || true; fi`,
    // Through `cat`: Ubuntu 26.04's tail (uutils) opens a FIFO on its stdin again, and once `tee` has
    // ended that waits forever, so the deploy would never finish.
    `(umask 027; cat "$output_dir/kept" | tail -c ${OUTPUT_BYTES} > ${OUTPUT_FILE}) &`,
    "output_pid=$!",
    'tee "$output_dir/kept" < "$output_dir/all" &',
    'exec 3>&1 4>&2 > "$output_dir/all" 2>&1',
    `trap '${PROGRESS_EXIT}; ${logout}' EXIT`,
  ];
}

/**
 * The rollback script's line: when this run's start script finished (`outcomeFile`, its
 * `.start.outcome`, says `finished`), the check from outside failed after it wrote `switch done`,
 * so the switch failed.
 */
export function rollbackProgress(outcomeFile: string): string {
  return `if [ "$(cat ${outcomeFile} 2> /dev/null || true)" = finished ]; then printf '%s\\tswitch\\tfailed\\t%s\\n' ${RUN_ID} "${NOW}" >> ${PROGRESS_FILE}; fi`;
}

/** The agent and its proxy created again, in the app's folder. */
const AGENT_RECREATE = `docker compose up -d --no-deps --force-recreate ${AGENT_PROXY_SERVICE} ${AGENT_SERVICE}`;

/**
 * After the switch: the agent and its proxy recreated, so the agent reads the new `agent.env` and
 * offers the new version. A failure only warns, naming the app's folder `folder` (a shell word):
 * the app's new version `serves`.
 */
export function agentRestart(folder: string, serves = "The new version serves"): string[] {
  return [
    `if ! ${AGENT_RECREATE}; then`,
    `  printf ${printfFormat(`::warning::${serves}, but OpsCrew's agent for the dashboard did not start again (the reason is above), so the dashboard can't show this app's logs and status. Deploy again; if it fails again, run docker compose logs ${AGENT_SERVICE} in %s on the server.`)} ${folder}`,
    "fi",
  ];
}

/**
 * After a rotation or a move replaced one of the app's env files with a new file (POSIX sh, in the
 * app's folder): the agent and its proxy recreated as after a deploy's switch ({@link agentRestart}),
 * when the folder's `compose.yaml` (the server's, as the last deploy copied it there) runs the
 * agent; nothing otherwise. The agent's mounts of single files keep showing the file they were
 * created with, so it would go on masking only the old values (FR-4011). Compose's output goes to
 * `log` when given; a failure runs `failed` and goes on, since Compose stops the old agent before
 * it creates the new one.
 */
export function agentReload(failed: readonly string[], log?: string): string[] {
  return [
    `if grep -qx '  ${AGENT_SERVICE}:' compose.yaml 2> /dev/null; then`,
    `  if ! ${AGENT_RECREATE}${log === undefined ? "" : ` >> ${log} 2>&1`}; then`,
    ...failed.map((line) => `    ${line}`),
    "  fi",
    "fi",
  ];
}

/**
 * With the agent removed: its containers in the Compose project `project` and its files go (its
 * env file, the deploy's progress and output, and the `agent/` folder the deploy copied), so no
 * `agent.env` outlives the agent (FR-4018). The containers go by their Compose labels, not with
 * `docker compose rm`, which older Compose releases refuse for a service the Compose file no longer
 * has. A no-op once done.
 */
export function agentRemoval(project: string): string[] {
  return [
    `for service in ${AGENT_PROXY_SERVICE} ${AGENT_SERVICE}; do`,
    `  ids="$(docker ps -aq --filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=$service)"`,
    '  if [ -n "$ids" ]; then docker rm -f $ids > /dev/null; fi',
    "done",
    `rm -f ${AGENT_ENV_FILE} ${PROGRESS_FILE} ${OUTPUT_FILE}`,
    "rm -rf agent",
  ];
}
