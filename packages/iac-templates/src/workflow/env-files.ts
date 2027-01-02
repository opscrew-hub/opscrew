// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash, not JavaScript templates.

/**
 * The env files the deploy writes on each of the app's servers from their deploy secrets, and
 * Grafana Alloy's masking file of their values.
 */
import {
  APP_SERVER,
  appCopyServers,
  type DeployPlan,
  linuxGsmOf,
  monitoringOf,
  type PlanService,
} from "@opscrew/plan-schema";
import { appDir } from "../edge";
import { hasSupportingServices } from "../runtime/linuxgsm";
import { servicesRunningOn, standbysOn } from "../runtime/move";
import { copyServerEnvSecrets } from "./servers";
import {
  DEPLOY_SECRETS,
  hasReleaseDbEnv,
  hasWorkerDbEnv,
  processServices,
  RELEASE_DB_ENV,
  serviceEnvSecret,
  WORKER_DB_ENV,
} from "./shared";
import { PUT_OVER } from "./uploads";

/** The env files the upload writes next to compose.yaml, each from its deploy secret. */
export interface EnvFile {
  file: string;
  secret: string;
  /** When true, never fall back to an empty default (verified before writing any files). */
  required?: boolean;
}

/** A shell command, wrapped to run on the machine the app runs on. */
export type On = (command: string) => string;

/** In a subshell on the machine of the self-hosted runner itself. */
export const HERE: On = (command) => `(${command})`;

/**
 * Each of `services`' env file, `<name>.env`, which it reads on its server (every catalog service
 * has secrets), with its deploy secret.
 */
export function serviceEnvFiles(services: readonly PlanService[]): EnvFile[] {
  return services.map(({ name }) => ({ file: `${name}.env`, secret: serviceEnvSecret(name) }));
}

/**
 * The names of the values that hold the app's own address, as a shell `case` pattern: the host
 * lists as plan-schema's `hostListKind` reads them (`ALLOWED_HOSTS`, `CSRF_TRUSTED_ORIGINS`, each
 * with or without a prefix), `APP_URL` (013 US8) and Symfony's `DEFAULT_URI` (083). The masking
 * file leaves them alone, as the redactor does.
 */
const HOST_LIST_NAMES =
  "ALLOWED_HOSTS|?*_ALLOWED_HOSTS|CSRF_TRUSTED_ORIGINS|?*_CSRF_TRUSTED_ORIGINS|APP_URL|DEFAULT_URI";

/** The app's env file on the app's server, from its deploy secret. */
export const APP_ENV_FILE: EnvFile = { file: "app.env", secret: DEPLOY_SECRETS.appEnv };

/**
 * The app's env files on the app's server: `app.env`, with a PostgreSQL's own logins the
 * release's {@link RELEASE_DB_ENV} (047), and beside its pooler the workers'
 * {@link WORKER_DB_ENV} (050), each from its deploy secret.
 */
export function appEnvFiles(plan: DeployPlan): EnvFile[] {
  return [
    APP_ENV_FILE,
    ...(hasReleaseDbEnv(plan) ? [{ ...RELEASE_DB_ENV, required: true }] : []),
    ...(hasWorkerDbEnv(plan) ? [WORKER_DB_ENV] : []),
  ];
}

/**
 * The app env files a copy server `server` receives (`app.env`, plus `worker.db.env` beside a
 * PostgreSQL pooler when workers run on `server`), each from its per-server deploy secret (033).
 */
export function copyServerEnvFiles(plan: DeployPlan, server: string): EnvFile[] {
  const secrets = copyServerEnvSecrets(server);
  return [
    { file: "app.env", secret: secrets.appEnv },
    ...(hasWorkerDbEnv(plan) && processServices(plan, server).length > 0
      ? [{ file: WORKER_DB_ENV.file, secret: secrets.workerDbEnv }]
      : []),
  ];
}

/**
 * The masking file Grafana Alloy reads on `server`: on the app's server with Grafana Cloud on
 * (`observability.grafanaCloud.enabled`) or monitoring on, from {@link appEnvFiles}; on an extra
 * server with monitoring on, from the env files it receives (`envFiles`). It is `file` (`mask.re`)
 * in the folder `dir`, written in place (Alloy follows the file, not a rename) on the stdin of a
 * command `on` the machine, owner-only as the env files, right after them. It holds every value of
 * those env files of 8 characters or more (each line of a multi-line value, as the redactor's
 * literals) except the host lists ({@link HOST_LIST_NAMES}), longest first (RE2's alternation takes
 * the first that matches, so a value that begins another can't leave the rest of it unmasked),
 * escaped and joined as one RE2 alternation in a capture group (Alloy's `stage.replace` masks only
 * groups), or `[^\s\S]`, which never matches, when there is none. Nothing on a server Alloy
 * doesn't run on.
 */
export function maskFileWrite(
  plan: DeployPlan,
  server: string,
  envFiles: readonly EnvFile[],
  dir: string,
  on: On,
  file = "mask.re",
): string[] {
  const monitored = monitoringOf(plan) !== undefined;
  const grafanaCloud = server === APP_SERVER && plan.observability?.grafanaCloud?.enabled === true;
  if (!monitored && !grafanaCloud) return [];
  const secrets = envFiles.map((env) => `"\${${env.secret}:-}"`);
  // One env file is read as it is; several are joined, one after the other.
  const values =
    secrets.length === 1 ? secrets.join("") : `"$(printf '%s\\n' ${secrets.join(" ")})"`;
  const names = envFiles.map((env) => env.file);
  const files = names.length === 1 ? `${names[0]}'s values` : `the values of ${names.join(", ")}`;
  return [
    `# Grafana Alloy's masking file: ${files} as one RE2 alternation, longest first.`,
    "parts=",
    "while IFS= read -r line; do",
    '  [[ "$line" == [A-Za-z_]*=* ]] || continue',
    `  case "\${line%%=*}" in ${HOST_LIST_NAMES}) continue ;; esac`,
    '  value="${line#*=}"',
    '  case "$value" in',
    "    \\'*\\') value=\"${value:1:-1}\" ;;",
    '    \\"*\\")',
    // Undoes the env file's double quotes: \\ (kept apart first), \", \n and $$.
    '      value="${value:1:-1}"',
    "      value=\"${value//\\\\\\\\/$'\\x01'}\"",
    '      value="${value//\\\\\\"/\\"}"',
    "      value=\"${value//\\\\n/$'\\n'}\"",
    '      value="${value//\\$\\$/\\$}"',
    "      value=\"${value//$'\\x01'/\\\\}\"",
    "      ;;",
    "  esac",
    "  while IFS= read -r part; do",
    "    if (( ${#part} >= 8 )); then parts+=\"${#part}\"$'\\t'\"$part\"$'\\n'; fi",
    '  done <<< "$value"',
    `done <<< ${values}`,
    "mask=\"$(printf '%s' \"$parts\" | sort -rn | cut -f2- | sed 's/[][\\.*+?(){}|^$]/\\\\&/g' | paste -sd '|' -)\"",
    'if [[ -n "$mask" ]]; then mask="($mask)"; else mask=\'[^\\s\\S]\'; fi',
    `printf '%s' "$mask" | ${on(`umask 077 && cat > ${dir}/${file}`)}`,
  ];
}

/** In the app's folder: a new masking file, before its text goes into `mask.re`. */
export const NEW_MASK = ".mask.new";

/**
 * The deploy's masking script ({@link maskFileWrite}) as a bash script that runs on `server` (the
 * app's by default), from the env files in the app's folder `dir` there (by default its path on
 * the server): {@link appEnvFiles} on the app's server, the env files of the services that run
 * there on an extra one. For a change of the app's settings outside the deploy (a service's move
 * between the app's servers, a credential rotation, a rollback that puts the app's earlier values
 * back). It gives `mask.re` there its new text once the disk has the room for it ({@link PUT_OVER}),
 * so a full disk leaves the earlier one whole and the script fails; with `file`, it only writes that
 * file. Empty where Alloy masks no log line.
 */
export function maskFileScript(
  plan: DeployPlan,
  server: string = APP_SERVER,
  dir: string = appDir(plan),
  file?: string,
): string {
  const envFiles =
    server === APP_SERVER
      ? // A native game's host with nothing in Compose gets only the login (093).
        linuxGsmOf(plan) !== undefined && !hasSupportingServices(plan)
        ? [APP_ENV_FILE]
        : appEnvFiles(plan)
      : [
          ...serviceEnvFiles([...servicesRunningOn(plan, server), ...standbysOn(plan, server)]),
          ...(appCopyServers(plan).includes(server) ? copyServerEnvFiles(plan, server) : []),
        ];
  const lines = maskFileWrite(plan, server, envFiles, dir, HERE, file ?? NEW_MASK);
  if (lines.length === 0) return "";
  const [next, mask] = [`${dir}/${NEW_MASK}`, `${dir}/mask.re`];
  const script = [
    "set -euo pipefail",
    ...(file === undefined ? [`trap 'rm -f ${next}' EXIT`, ...PUT_OVER] : []),
    ...envFiles.map((env) => `${env.secret}="$(cat ${dir}/${env.file})"`),
    ...lines,
    ...(file === undefined
      ? [`if [ -f ${mask} ]; then put_over ${next} ${mask}; else mv -f ${next} ${mask}; fi`]
      : []),
  ];
  return `${script.join("\n")}\n`;
}
