// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * `app.dependsOn` (#617): the companions the release command needs, such as the app's own database,
 * are up and healthy before it runs. The deploy starts and changes every companion after the
 * release command, so that a failed one leaves the version that runs with the companions it had.
 * These are therefore only started here, when they are missing or stopped, and never replaced;
 * except those that no finished deploy ever started, which no running version uses
 * ({@link COMPANIONS_NEW}): the next deploy's fix must reach them.
 */
import {
  type CompanionService,
  companionsOf,
  type DeployPlan,
  storageVolumeKey,
} from "@opscrew/plan-schema";
import { planFilePath } from "../workflow/shared";
import { companionFolders, companionOwnerCommand } from "./companion-folders";
import { takenBackLines, takeoverRefusal } from "./companion-takeover";
import { companionsInOrder, writeCompanionEnvFilesScript } from "./companions";
import { shellQuote } from "./services";

/** In the app's folder, by name: the companions a deploy made here, until a deploy starts them all. */
export const COMPANIONS_NEW = ".companions.new";

/** The companions of `app.dependsOn` and those they need themselves, in the order they start in. */
export function releaseCompanions(
  plan: Pick<DeployPlan, "app" | "companions">,
): CompanionService[] {
  const ordered = companionsInOrder(plan);
  const needed = new Set(plan.app.dependsOn ?? []);
  // Each comes after those it needs, so one pass from the end finds them all.
  for (const companion of [...ordered].reverse()) {
    if (needed.has(companion.name)) for (const name of companion.dependsOn ?? []) needed.add(name);
  }
  return ordered.filter((companion) => needed.has(companion.name));
}

/** The shortest limit of the wait for a companion. */
const COMPANION_WAIT_SECONDS = 300;

/**
 * How long a deploy waits for one of the plan's companions to be up: 5 minutes, or as long as the
 * slowest health check among them may take. Without a limit, one that ends right after each start
 * would hold the deploy for ever (#621).
 */
export function companionWaitSeconds(plan: Pick<DeployPlan, "companions">): number {
  return Math.max(
    COMPANION_WAIT_SECONDS,
    ...companionsOf(plan).map(({ healthCheck: check }) =>
      check === undefined
        ? 0
        : check.startPeriodSeconds + check.retries * (check.intervalSeconds + check.timeoutSeconds),
    ),
  );
}

/** `printf` of an error that names the companion `$_companion` wherever `text` has `%s`. */
function notUp(plan: DeployPlan, text: string, why = ""): string {
  const message = `::error::The companion %s${why} did not start or did not pass its health check within ${companionWaitSeconds(plan)} seconds, so ${text}`;
  const names = message.match(/%s/g)?.map(() => '"$_companion"') ?? [];
  return `printf ${shellQuote(`${message}\\n`)} ${names.join(" ")}`;
}

/** The loop that starts `names` one after the other, each healthy before the next. */
function startLines(
  plan: DeployPlan,
  names: string,
  o: { keep?: string; why?: string; failed: string; undo?: readonly string[] },
): string[] {
  const keep = o.keep === undefined ? "" : ` ${o.keep}`;
  return [
    `for _companion in ${names}; do`,
    `  if ! docker compose up -d --no-deps${keep} --wait --wait-timeout ${companionWaitSeconds(plan)} "$_companion"; then`,
    `    ${notUp(plan, o.failed, o.why)}`,
    ...(o.undo ?? []).map((line) => `    ${line}`),
    "    exit 1",
    "  fi",
    "done",
  ];
}

const NEEDED = (plan: DeployPlan) =>
  `, which app.dependsOn in ${planFilePath(plan)} needs up before the release command,`;

/** The deploy's own step, after the release command: every companion as this plan has it, in order. */
export function allCompanionLines(plan: DeployPlan): string[] {
  const names = companionsInOrder(plan).map(({ name }) => name);
  return names.length === 0
    ? []
    : startLines(plan, names.join(" "), {
        failed:
          "the new version was not started. In the app's folder, `docker compose logs %s` shows why. Fix it and deploy again.",
        undo: takenBackLines(plan),
      });
}

/**
 * The start script's lines (POSIX sh, in the app's folder, under `set -e`) just before the release
 * command: the companions' settings, their containers and volumes where they are missing, the new
 * folders' owner, then each started and healthy. Nothing without `app.dependsOn`.
 */
export function releaseCompanionLines(plan: DeployPlan): string[] {
  const companions = releaseCompanions(plan);
  if (companions.length === 0) return [];
  const names = companions.map(({ name }) => name);
  const mounted = new Set(
    companions.flatMap(({ volumes }) =>
      (volumes ?? []).map(({ volume }) => storageVolumeKey(volume)),
    ),
  );
  const folders = companionFolders(plan).filter(({ key }) => mounted.has(key));
  const own = companionOwnerCommand(plan, folders);
  return [
    ...takeoverRefusal(
      plan,
      names,
      `[ -n "$(docker compose ps -q "$_companion")" ] && ! grep -qxF "$_companion" ${COMPANIONS_NEW} 2> /dev/null`,
    ),
    ...writeCompanionEnvFilesScript({ ...plan, companions }),
    `for _companion in ${names.join(" ")}; do`,
    '  _id="$(docker compose ps -aq "$_companion")"',
    `  if [ -z "$_id" ]; then echo "$_companion" >> ${COMPANIONS_NEW}; fi`,
    "done",
    // Nothing for one no finished deploy started, which Compose may make anew.
    `keep_companion() { if ! grep -qxF "$1" ${COMPANIONS_NEW} 2> /dev/null; then echo --no-recreate; fi; }`,
    ...(own === undefined
      ? []
      : [
          ...own.before,
          `if ! { ${names.map((name) => `docker compose up --no-start --no-deps $(keep_companion ${name}) ${name}`).join(" && ")}; } || ! ${own.command}; then`,
          `  echo ${shellQuote("::error::OpsCrew could not give the companions' folders their owner, so this deploy stopped before the release command. Fix what Docker says above, then deploy again.")}`,
          "  exit 1",
          "fi",
        ]),
    ...startLines(plan, names.join(" "), {
      keep: '$(keep_companion "$_companion")',
      why: NEEDED(plan),
      failed:
        "the release command did not run and the new version was not started; a version that ran before goes on. In the app's folder, `docker compose logs %s` shows why. Fix it and deploy again. A companion that ran before is replaced only after the release command: if this deploy brings its fix, run `docker compose up -d --no-deps %s` there first.",
    }),
  ];
}

/**
 * The lines before a rollback's down migrations, which run in the same container as the release
 * command: the rollback stopped the companions with the app, so these start again as they are.
 */
export function migrationCompanionLines(plan: DeployPlan): string[] {
  const names = releaseCompanions(plan).map(({ name }) => name);
  return names.length === 0
    ? []
    : startLines(plan, names.join(" "), {
        keep: "--no-recreate",
        why: NEEDED(plan),
        failed: "no migration was undone. `docker compose logs %s` in the app's folder shows why.",
      });
}

/**
 * After the deploy started every companion: from now on a version uses them. Also without
 * `app.dependsOn`, which may be gone since a deploy that failed.
 */
export function companionsStartedLines(plan: DeployPlan): string[] {
  return companionsOf(plan).length === 0 ? [] : [`rm -f ${COMPANIONS_NEW}`];
}

/** What a failed release command's message adds, with a space before it. */
export function releaseCompanionsStay(plan: DeployPlan): string {
  const names = releaseCompanions(plan).map(({ name }) => name);
  return names.length === 0
    ? ""
    : ` The companions it needs (${names.join(", ")}) go on running, also after a first deploy, and the next deploy uses them.`;
}
