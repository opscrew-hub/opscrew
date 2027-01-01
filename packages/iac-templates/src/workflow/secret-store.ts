// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell or GitHub Actions syntax, not JavaScript templates.
/**
 * How a deploy reads its values: from the Git host, or with `environment.secrets: server` (feature 122)
 * from the store in the app's folder on its own server, where the job runs. The store is written by the
 * host plan of `@opscrew/connector-ssh-host` (`planDeploySecrets`), and these are its readers.
 *
 * `.deploy-secrets` is a link to the folder of the set in use: one file per secret, and `version` with
 * the set's id and its names. Its lock is held shared while a job reads, so a set is never replaced
 * under it. The values go into shell variables that no program the job starts inherits.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { secretsOnServer } from "@opscrew/plan-schema";
import { appDir } from "../edge";
import { shellQuote } from "../runtime/services";
import { MIN_MASKED_LENGTH } from "./encrypted-env";
import { PIPELINE_FACTS } from "./git-host-facts";
import { deploySecretName, deploySecretSource, provisionCommand, run, secret } from "./shared";

/** The store's names, the same as the connector's that writes it (a test compares them). */
export const SECRET_STORE = {
  folder: ".deploy-secrets",
  lock: ".deploy-secrets.lock",
  version: "version",
} as const;

/** In the app's folder: the version id of the deploy secrets the last finished deploy read. */
export const SECRET_STORE_USED_FILE = ".deploy-secrets.used";

/** A value a deploy's step reads, under its own name (`OPSCREW_APP_ENV`). */
export interface DeployValue {
  name: string;
  /** At the Git host it is a plain variable that every environment shares, not a secret. */
  variable?: true;
  /** The deploy goes on without it; any other one missing in the store stops the deploy. */
  optional?: true;
}

/**
 * The name `plan`'s deploy knows the secret `name` by: with the environment's prefix at the Git host,
 * as it is in the server's store.
 */
export function readSecretName(plan: DeployPlan, name: string): string {
  return deploySecretSource(plan, name) === "server" ? name : deploySecretName(plan, name);
}

/** A step's `env:` lines for `values` at the Git host; none where it reads them from the store. */
export function deployValueEnv(plan: DeployPlan, values: readonly DeployValue[]): string[] {
  if (secretsOnServer(plan)) return [];
  return values.map(
    ({ name, variable }) =>
      `    ${name}: ${variable === true ? `\${{ vars.${name} }}` : secret(plan, name)}`,
  );
}

/** The line of a deploy that says where the store is, before it reads it. */
export const storeLine = (plan: DeployPlan): string =>
  `store=${appDir(plan)}/${SECRET_STORE.folder}`;

/**
 * POSIX sh that takes the store's lock and checks the store: a set with its version id, each file it
 * names, and each of `values` that isn't optional. Anything missing stops the job, naming the command
 * that writes the store again. Then `$store` is its folder, `$store_id` its version id and
 * `$store_names` its names, between spaces.
 */
function openStore(
  plan: DeployPlan,
  values: readonly DeployValue[],
  o: { annotate: boolean; unchanged: boolean },
): string[] {
  const required = values.filter(({ optional }) => optional !== true).map(({ name }) => name);
  const again = `${o.unchanged ? "Nothing was changed. " : ""}Run \`${provisionCommand(plan)}\` on the computer that set the app up, which writes them again, then deploy again.`;
  const say = `${o.annotate ? "::error::" : ""}The app's deploy secrets on its server`;
  return [
    storeLine(plan),
    `store_stop() { printf '%s\\n' ${shellQuote(say)}" $1. "${shellQuote(again)}${o.annotate ? "" : " >&2"}; exit 1; }`,
    `if [ ! -r "$store/${SECRET_STORE.version}" ] || [ ! -r "$store.lock" ]; then store_stop "are missing ($store)"; fi`,
    'exec 8< "$store.lock"',
    'flock -s -w 60 8 || store_stop "were being written for over a minute"',
    `store_id="$(sed -n 's/^id=\\([a-z0-9]\\{16\\}\\)$/\\1/p' "$store/${SECRET_STORE.version}")"`,
    `store_names="$(sed -n 's/^names=\\([A-Z0-9_ ]*\\)$/x \\1 /p' "$store/${SECRET_STORE.version}")"`,
    'if [ -z "$store_id" ] || [ -z "$store_names" ]; then store_stop "are damaged"; fi',
    'store_names="${store_names#x}"',
    "for store_name in $store_names; do",
    '  if [ ! -f "$store/$store_name" ] || [ ! -r "$store/$store_name" ]; then store_stop "are damaged: $store_name is gone or can\'t be read"; fi',
    "done",
    ...(required.length === 0
      ? []
      : [
          `for store_name in ${required.join(" ")}; do`,
          '  case "$store_names" in *" $store_name "*) ;; *) store_stop "are incomplete: $store_name is missing" ;; esac',
          "done",
        ]),
  ];
}

/** Fills the shell variable `into(name)` with each of `values` from the open store; empty without one. */
function takeValues(
  values: readonly DeployValue[],
  into: (name: string) => string = (name) => name,
): string[] {
  return values.flatMap(({ name, optional }) => {
    const take = `${into(name)}="$(cat "$store/${name}")"`;
    return optional === true
      ? [`${into(name)}=`, `case "$store_names" in *" ${name} "*) ${take} ;; esac`]
      : [take];
  });
}

const CLOSE_STORE = ["exec 8<&-", "unset store store_names store_name"];

/**
 * Hides each line of `values` in the job's log, as the Git host does by itself with its own secrets. A
 * line of a few characters gets no mask: it would hide parts of every other line.
 */
function maskLines(values: readonly DeployValue[]): string[] {
  const secrets = values.filter(({ variable }) => variable !== true);
  if (secrets.length === 0) return [];
  return [
    `printf '%s\\n' ${secrets.map(({ name }) => `"$${name}"`).join(" ")} | awk '{ sub(/\\r$/, "") } length($0) >= ${MIN_MASKED_LENGTH} { gsub(/%/, "%25"); gsub(/\\r/, "%0D"); print "::add-mask::" $0 }'`,
  ];
}

/** Where the job keeps the version id of the set it read, until the deploy worked. */
const READ_VERSION = '"$RUNNER_TEMP/opscrew-deploy-secrets"';

/**
 * GitHub's, Forgejo's and Gitea's first step for a plan with its secrets on the server, before anything
 * changes: the store has each of `values`, those of the whole job. None for any other plan.
 */
export function storeCheckStep(plan: DeployPlan, values: readonly DeployValue[]): string[] {
  if (!secretsOnServer(plan)) return [];
  return [
    "- name: Check that the server has the app's deploy secrets",
    ...run([
      "set -euo pipefail",
      ...openStore(plan, values, { annotate: true, unchanged: true }),
      `printf '%s\\n' "$store_id" > ${READ_VERSION}`,
    ]),
  ];
}

/**
 * The lines of a step's `run: |` block that give it `values` from the store, each in the shell variable
 * the step's `env:` has it in otherwise ({@link deployValueEnv}), but not exported. None when the plan's
 * secrets are at the Git host.
 */
export function storeReadLines(plan: DeployPlan, values: readonly DeployValue[]): string[] {
  if (!secretsOnServer(plan) || values.length === 0) return [];
  const { supportsAddMask } = PIPELINE_FACTS[plan.cicd.provider];
  return [
    "# The deploy secrets, from the folder on this server that only its deploy user reads.",
    `unset ${values.map(({ name }) => name).join(" ")}`,
    ...openStore(plan, values, { annotate: true, unchanged: false }),
    ...takeValues(values),
    `printf '%s\\n' "$store_id" > ${READ_VERSION}`,
    ...CLOSE_STORE,
    ...(supportsAddMask ? maskLines(values) : []),
  ].map((line) => `    ${line}`);
}

/** Leaves the version id `id` (a command that prints it) in the app's folder, in one rename. */
function usedLine(plan: DeployPlan, id: string): string {
  const file = `${appDir(plan)}/${SECRET_STORE_USED_FILE}`;
  return `(umask 077 && ${id} > ${file}.new && mv -f ${file}.new ${file})`;
}

/**
 * The same hosts' step after a deploy that worked (`when`, its condition): the version id of the
 * secrets it read goes into {@link SECRET_STORE_USED_FILE}, which says that the store works.
 */
export function storeUsedStep(plan: DeployPlan, when?: string): string[] {
  if (!secretsOnServer(plan)) return [];
  return [
    "- name: Note which deploy secrets this deploy read",
    ...(when === undefined ? [] : [`  if: ${when}`]),
    ...run(["set -euo pipefail", usedLine(plan, `cat ${READ_VERSION}`)]),
  ];
}

/** The shell variable a pipeline that is one script keeps the stored secret `name` in. */
const storedVariable = (name: string) => name.replace(/^OPSCREW_/, "_stored_");

/** {@link storeCheckStep} and {@link storeReadLines} for a pipeline whose job is one script (GitLab). */
export interface StoredValues {
  /** First in the job's script: checks the store and reads every value, before anything changes. */
  take: string;
  /** Prints the value of `name`, in place of `readVar`. */
  read: (name: string) => string;
  /** Once the deploy worked: {@link SECRET_STORE_USED_FILE}. */
  used: string;
}

/** {@link StoredValues} of `values`; `undefined` when the plan's secrets are at the Git host. */
export function storedValues(
  plan: DeployPlan,
  values: readonly DeployValue[],
): StoredValues | undefined {
  if (!secretsOnServer(plan)) return undefined;
  return {
    take: [
      "# The deploy secrets, from the folder on this server that only its deploy user reads.",
      // A variable a run brought in under one of these names would stay exported.
      `unset ${["_stored_id", ...values.map(({ name }) => storedVariable(name))].join(" ")}`,
      ...openStore(plan, values, { annotate: false, unchanged: true }),
      ...takeValues(values, storedVariable),
      "_stored_id=$store_id",
      ...CLOSE_STORE,
    ].join("\n"),
    read: (name) => `printf '%s\\n' "\${${storedVariable(name)}:-}"`,
    used: usedLine(plan, `printf '%s\\n' "$_stored_id"`),
  };
}
