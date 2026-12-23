/**
 * Feature 086's checks of a plan that sets `app.build.jsRuntime` (T8607), once design has assembled
 * it: the commands its containers run besides the server, the folders a Deno app must be allowed
 * to write, the npm settings files kept out of the image, and a Dockerfile in the repository that
 * was written for other settings.
 */
import { escapeRegExp, listText } from "@opscrew/core";
import type { JsRuntimeSignals } from "@opscrew/detect";
import {
  bunCommand,
  filesFolder,
  type JsBuiltApp,
  missingJsProgram,
  sqliteFolder,
  storageVolumeFolders,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { checkJsRuntimeConfig, npmTokenVariable, SEVERITY_RANK } from "@opscrew/secops";
import { JS_RUNTIME_TITLES, NPM_TOKEN } from "./js-runtime";
import { lineOf, type PythonAppCheck } from "./python-checks";

const PLAN_FILE = "opscrew/plan.yaml";

/** What Deno's sandbox may never be opened with: `denoPermissions` can't grant it either. */
const REFUSED_RULES = new Set(["js-runtime/deno-allow-all", "js-runtime/deno-sandbox-escape"]);

/** A command of the plan that runs in the app's image. */
interface PlanCommand {
  /** What to call it. */
  name: string;
  command: string;
  /** It is turned off, so it doesn't run yet. */
  off?: true;
}

/** The plan's commands that run in the app's image besides the server, those turned off too. */
function planCommands(plan: DeployPlan): PlanCommand[] {
  const { releaseCommand, migrations, healthCheck } = plan.app;
  const { workers, cron } = plan.processes;
  const seed = plan.environment?.previews?.seed;
  const off = (enabled: boolean): { off?: true } => (enabled ? {} : { off: true });
  return [
    ...(releaseCommand === undefined
      ? []
      : [{ name: "The release command (app.releaseCommand)", command: releaseCommand }]),
    ...(migrations === undefined
      ? []
      : [
          {
            name: "The migrations' status command (app.migrations.status)",
            command: migrations.status,
          },
          {
            name: "The migrations' down command (app.migrations.down)",
            // Its placeholders are filled in with a migration's name or number.
            command: migrations.down.replace(/\{[A-Za-z]+\}/g, "1"),
          },
        ]),
    ...(healthCheck?.kind === "command"
      ? [{ name: "The health check (app.healthCheck.command)", command: healthCheck.command }]
      : []),
    ...(seed === undefined || seed === null
      ? []
      : [{ name: "The previews' seed (environment.previews.seed)", command: seed }]),
    ...workers.map(({ name, command, enabled }) => ({
      name: `The worker ${name}`,
      command,
      ...off(enabled),
    })),
    ...cron.flatMap(({ name, command, enabled }) =>
      command === undefined ? [] : [{ name: `The cron job ${name}`, command, ...off(enabled) }],
    ),
  ];
}

/**
 * Checks a plan that sets `app.build.jsRuntime` (module comment); a plan without one is not
 * checked, so it designs as it did. A command that opens Deno's sandbox, or that names Deno in a form
 * OpsCrew doesn't read in full, refuses the plan. A command
 * whose program the image lacks is a warning, since the user changes it in the plan design writes.
 * `signals` holds what `deno task <name>` runs, in the app's folder `appDir`.
 */
export function checkJsPlan(
  plan: DeployPlan,
  app: JsBuiltApp,
  signals: Pick<JsRuntimeSignals, "tasks" | "taskDependencies">,
  appDir = ".",
): PythonAppCheck {
  const build = plan.app.build;
  const runtime = build?.jsRuntime;
  if (runtime === undefined) return { refused: [], warnings: [] };
  const commands = planCommands(plan);
  const findings = checkJsRuntimeConfig({
    runtime,
    commands,
    tasks: signals.tasks ?? {},
    taskDependencies: signals.taskDependencies ?? {},
    taskFolder: appDir,
  });
  const refuses = (finding: (typeof findings)[number]) =>
    REFUSED_RULES.has(finding.ruleId) || SEVERITY_RANK[finding.severity] >= SEVERITY_RANK.high;
  const warnings = findings
    .filter((f) => !refuses(f) && f.severity === "medium")
    .map((f) => lineOf(f));
  for (const { name, command, off } of commands) {
    // The runtime's image is what counts once it is turned on.
    if (off === true) continue;
    const missing = missingJsProgram(runtime, command);
    if (missing === undefined) continue;
    const other = runtime === "bun" ? bunCommand(command) : command;
    const change =
      other !== command && missingJsProgram(runtime, other) === undefined
        ? `Change it to \`${other}\` in ${PLAN_FILE}`
        : `Change it in ${PLAN_FILE} to a command ${JS_RUNTIME_TITLES[runtime]} runs`;
    warnings.push(
      `${name} runs \`${missing}\`, which the app's ${JS_RUNTIME_TITLES[runtime]} image doesn't have, so it fails when it starts. ${change}.`,
    );
  }
  if (runtime === "deno") warnings.push(...unwritableFolders(plan));
  const tokens = app.npmTokenFiles ?? [];
  if (tokens.length > 0) {
    const [holds, them] = tokens.length === 1 ? ["holds", "it"] : ["hold", "them"];
    const variables = [...new Set(tokens.map(npmTokenVariable))].join(" or ");
    warnings.push(
      `${listText(tokens)} ${holds} a package registry's token, so OpsCrew's .dockerignore keeps ${them} out of the image, and a private package won't install in its build. Revoke the token. When the app needs private packages, write ${variables} in its place and add ${NPM_TOKEN} to app.env with secret: true and buildSecret: true: OpsCrew's Dockerfile gives it to the install steps only.`,
    );
  }
  return { refused: findings.filter(refuses).map((f) => lineOf(f)), warnings };
}

/**
 * A warning for `files` with a package registry's token that a Node.js image without
 * `app.build.jsRuntime` is built from: OpsCrew's Dockerfile, at `path`, takes the token out of the
 * image's copy, and one written before it did (`existing`, its text) doesn't. Undefined without such files.
 */
export function nodeTokenWarning(
  files: readonly string[],
  path: string,
  existing: string | undefined,
  command: string,
): string | undefined {
  if (files.length === 0) return undefined;
  const [holds, it] = files.length === 1 ? ["holds", "it"] : ["hold", "them"];
  const found = `${listText(files)} ${holds} a package registry's token`;
  const takenOut =
    existing === undefined ||
    files.every((file) => new RegExp(`^RUN .*/${escapeRegExp(file)}'`, "m").test(existing));
  return takenOut
    ? `${found}, which anyone with a copy of the repository can use. OpsCrew's Dockerfile installs with ${it} and takes the token out before it makes the image. Revoke the token if someone else has had a copy.`
    : `${found}, and ${path} doesn't keep it out of the image, so anyone with a copy of the image could use it. Revoke the token. Then delete ${path} and run \`opscrew analyze\`, \`${command}\` and \`opscrew adapt\`: adapt writes a Dockerfile that takes the token out.`;
}

/** A warning when the plan keeps folders that `denoPermissions` doesn't let the app write. */
function unwritableFolders(plan: DeployPlan): string[] {
  const permissions = plan.app.build?.denoPermissions ?? [];
  const write = permissions.find((entry) => /^write(?:=|$)/.test(entry));
  if (write === "write") return [];
  const allowed = write?.slice("write=".length).split(",") ?? [];
  const covers = (folder: string) =>
    allowed.some((path) => {
      const own = path.replace(/\/+$/, "");
      return folder === own || folder.startsWith(`${own}/`);
    });
  const folders = [
    sqliteFolder(plan),
    filesFolder(plan),
    ...storageVolumeFolders(plan).map(({ folder }) => folder),
  ].filter((folder): folder is string => folder !== undefined && !covers(folder));
  if (folders.length === 0) return [];
  const entry = `write=${[...allowed, ...folders].join(",")}`;
  return [
    `The plan keeps ${listText(folders)}, and app.build.denoPermissions doesn't let the app write there, so Deno refuses every write. ${write === undefined ? `Add "${entry}" to` : `Change "${write}" to "${entry}" in`} app.build.denoPermissions in ${PLAN_FILE}${folders.some((folder) => !folder.startsWith("/app/")) ? `, and let it read the same folders ("read=/app,${folders.filter((f) => !f.startsWith("/app/")).join(",")}")` : ""}.`,
  ];
}

/** What a Dockerfile OpsCrew wrote for a JavaScript runtime holds of the plan. */
function bakedJs(text: string) {
  const starts = text.split(/\r?\n/).filter((line) => /^exec (?!"\$@")/.test(line));
  return {
    runtime: /\(jsRuntime "([\w-]+)" in /.exec(text)?.[1],
    permissions: [...starts.join("\n").matchAll(/--allow-([\w-]+(?:=[^\s'"]+)?)/g)]
      .map((match) => match[1] as string)
      .sort(),
    // Without the permissions, which are compared on their own.
    start: starts.map((line) => line.replace(/ --allow-\S+/g, "")).join("\n"),
    token: text.split(/\r?\n/).some((line) => /^RUN .*--mount=\S*\bid=NPM_TOKEN\b/.test(line)),
  };
}

/**
 * A warning when the Dockerfile in the repository at `path` (`existing`, its text) was not written
 * for the plan's JavaScript settings, naming what differs from the one OpsCrew would write now
 * (`planned`). Adapt leaves a Dockerfile that exists as it is, so the warning stays, on every
 * design, until the user deletes the file. Undefined when they agree.
 */
export function jsDockerfileWarning(
  path: string,
  existing: string,
  planned: string,
  command: string,
): string | undefined {
  const has = bakedJs(existing);
  const wants = bakedJs(planned);
  const differs: string[] = [];
  if (has.runtime !== wants.runtime) {
    // Another runtime's Dockerfile, or none of OpsCrew's: the rest says nothing.
    differs.push(
      `app.build.jsRuntime (${has.runtime ?? "not set"} in the Dockerfile, ${wants.runtime ?? "not set"} in the plan)`,
    );
  } else {
    if (has.permissions.join(" ") !== wants.permissions.join(" ")) {
      const listed = (entries: readonly string[]) => entries.join(" ") || "none";
      differs.push(
        `app.build.denoPermissions (${listed(has.permissions)} in the Dockerfile, ${listed(wants.permissions)} in the plan)`,
      );
    }
    if (has.start !== wants.start) differs.push("the command that starts the server");
    if (has.token !== wants.token) {
      differs.push(
        `the build secret ${NPM_TOKEN} (${has.token ? "given to the install steps in the Dockerfile, not marked in the plan" : "not given to the install steps in the Dockerfile, marked in the plan"})`,
      );
    }
  }
  if (differs.length === 0) return undefined;
  return `${path} was written for other JavaScript settings than the plan's: ${listText(differs)}. \`opscrew adapt\` leaves a Dockerfile that exists as it is, so the image would not run as the plan says. Delete ${path}, then run \`opscrew analyze\`, \`${command}\` and \`opscrew adapt\`: adapt writes the Dockerfile for the plan.`;
}
