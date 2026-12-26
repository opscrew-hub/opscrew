// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * Feature 107: the server's side of `opscrew maintenance on` and `off`.
 *
 * - {@link readMaintenance}: read-only: whether what is installed on a server knows a closed app,
 *   and which page visitors get now.
 * - {@link runMaintenanceStep}: one step of closing or opening the app on one server, under the app's
 *   lock and only while nothing else holds it. The step's own lines come from
 *   `@opscrew/iac-templates`, which renders them from the plan. The first step on a server also checks
 *   that its containers are still the approved ones.
 *
 * Each step can be cut at any line and run again.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { CLOSED_FILE, finishesAlone, OpsCrewError, otherHoldTest } from "@opscrew/core";
import { z } from "zod";
import {
  AppControlRunIdSchema,
  type ClosedMarker,
  ClosedMarkerSchema,
  CONTAINER_HELPERS,
  STOPPED_MARKER,
} from "./app-control";
import { AUTOSCALE_SCRIPT } from "./autoscale";
import { APPS_DIR } from "./constants";
import { COPY_CONTROL_SCRIPT } from "./copy-control";
import { CRASH_LOOP_SCRIPT } from "./crash-loop";
import { CREATED_COPIES_SCRIPT } from "./created-copies";
import { UNLOCK_SCRIPT } from "./crypt-files";
import { POOL_CONTROLLER_SCRIPT } from "./pool-controller";
import { shellQuote } from "./shell";
import { AppNameSchema, Sha256Schema } from "./types";

/** OpsCrew's own programs on a server that start or stop an app's containers. */
const PROGRAMS = [
  AUTOSCALE_SCRIPT,
  CRASH_LOOP_SCRIPT,
  CREATED_COPIES_SCRIPT,
  POOL_CONTROLLER_SCRIPT,
  COPY_CONTROL_SCRIPT,
  UNLOCK_SCRIPT,
];

const READ_TIMEOUT_MS = 30_000;

/** A web copy finishes its requests and a worker its job (10 minutes at most) before a step ends. */
const STEP_TIMEOUT_MS = 15 * 60_000;

/** How long a step waits for the app's lock: a controller holds it for seconds, a deploy for minutes. */
const LOCK_WAIT_SECONDS = 60;

/** The edge's folder on a server, as the scripts that write there name it. */
const EDGE = '"${OPSCREW_EDGE_DIR:-/srv/edge}"';

/** The app's site as the server's proxy has it, and the line that says that it knows a closed app. */
export interface MaintenanceSite {
  /** The site's file name in the edge's folder `sites`. */
  file: string;
  /** A line the site has once it can answer with the closed page. */
  note: string;
  /** The closed page's file name in the same folder. */
  page: string;
}

/** What {@link readMaintenance} found on one server. */
export interface MaintenanceFacts {
  /** False when the server's proxy has a site of the app that can't show the closed page yet. */
  site: boolean;
  /** OpsCrew's own programs there that don't know a closed app, by their paths. */
  oldPrograms: string[];
  /** SHA-256 of the page visitors get now; undefined while the proxy sends them to the app. */
  page?: string;
}

function appName(app: string): string {
  const checked = AppNameSchema.safeParse(app);
  if (!checked.success) throw new OpsCrewError("INVALID_INPUT", `Invalid app name "${app}".`);
  return checked.data;
}

const FileNameSchema = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,127}$/);

/** The fixed, read-only script of {@link readMaintenance}. */
export function renderReadMaintenanceScript(site: MaintenanceSite | undefined): string {
  const lines = [
    "# opscrew-host: maintenance.read",
    "set -eu",
    `for _p in ${PROGRAMS.join(" ")}; do`,
    `  if [ -r "$_p" ] && ! grep -qF ${shellQuote(CLOSED_FILE)} "$_p"; then printf 'old %s\\n' "$_p"; fi`,
    "done",
  ];
  if (site !== undefined) {
    const file = `${EDGE}/sites/${FileNameSchema.parse(site.file)}`;
    const page = `${EDGE}/sites/${FileNameSchema.parse(site.page)}`;
    lines.push(
      `if grep -qF ${shellQuote(site.note)} ${file} 2> /dev/null; then echo "site ready"; else echo "site old"; fi`,
      `if [ -f ${page} ]; then printf 'page %s\\n' "$(sha256sum < ${page} | cut -d ' ' -f 1)"; fi`,
    );
  }
  return `${lines.join("\n")}\necho end\n`;
}

/** Reads one server's {@link MaintenanceFacts}; `site` for a server whose proxy has the app's site. */
export async function readMaintenance(
  docker: RemoteExec,
  site: MaintenanceSite | undefined,
  serverName: string,
): Promise<MaintenanceFacts> {
  const result = await docker.run(renderReadMaintenanceScript(site), {
    timeoutMs: READ_TIMEOUT_MS,
  });
  const lines = result.stdout.split(/\r?\n/);
  if (result.timedOut || result.exitCode !== 0 || !lines.includes("end")) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read how the app is served on server ${serverName}.`,
    );
  }
  const after = (word: string) =>
    lines.flatMap((line) => (line.startsWith(`${word} `) ? [line.slice(word.length + 1)] : []));
  const page = Sha256Schema.safeParse(after("page")[0]);
  return {
    site: site === undefined || after("site")[0] === "ready",
    oldPrograms: after("old"),
    ...(page.success ? { page: page.data } : {}),
  };
}

/** The line that writes {@link CLOSED_FILE} in the app's folder, whole or not at all. */
export function closedMarkerLines(marker: ClosedMarker): string[] {
  const json = JSON.stringify(ClosedMarkerSchema.parse(marker));
  return [
    "_marker=$(mktemp .maintenance.XXXXXX)",
    `printf '%s\\n' ${shellQuote(json)} > "$_marker"`,
    'chmod 644 "$_marker"',
    `mv -f "$_marker" ${CLOSED_FILE}`,
  ];
}

/** One step of `opscrew maintenance` on one server. */
export interface MaintenanceStep {
  app: string;
  serverName: string;
  /** What the step does, for its error: "stop the web copy". */
  what: string;
  /** The fingerprint of the approved containers, on the first step on this server. */
  expected?: string;
  /** For the steps that stop something: the app must be closed there. */
  closed?: true;
  /**
   * The run whose marker the server must have, or `null` for none: another `opscrew maintenance` that
   * closed or opened the app since then ends the step. Unchecked when undefined.
   */
  marker?: string | null | undefined;
  /** The step starts an app that `opscrew stop` stopped there, so its marker doesn't end it. */
  wakes?: true;
  /** The step's lines, run in the app's folder; `exit 78` after `failed <service>` names what failed. */
  lines: readonly string[];
  /** What the step reads from its standard input. */
  input?: string;
}

/** The script of {@link runMaintenanceStep}. */
export function renderMaintenanceStep(step: Omit<MaintenanceStep, "serverName" | "input">): string {
  const app = appName(step.app);
  const expected = step.expected === undefined ? undefined : Sha256Schema.parse(step.expected);
  return [
    "# opscrew-host: maintenance.step",
    "set -eu",
    "LC_ALL=C",
    "LANG=C",
    "export LC_ALL LANG",
    `APP=${shellQuote(app)}`,
    `APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"`,
    `EDGE_DIR=${EDGE}`,
    'APP_DIR="$APPS_DIR/$APP"',
    'cd "$APP_DIR"',
    "exec 7> .start.lock",
    `flock -w ${LOCK_WAIT_SECONDS} 7 || exit 75`,
    `if ${otherHoldTest()}; then exit 76; fi`,
    ...(step.wakes === true ? [] : [`if [ -f ${STOPPED_MARKER} ]; then exit 80; fi`]),
    ...(step.closed === true ? [`if [ ! -f ${CLOSED_FILE} ]; then exit 81; fi`] : []),
    ...(step.marker === undefined
      ? []
      : step.marker === null
        ? [`if [ -f ${CLOSED_FILE} ]; then exit 82; fi`]
        : [
            `if ! grep -qF ${shellQuote(`"runId":"${AppControlRunIdSchema.parse(step.marker)}"`)} ${CLOSED_FILE} 2> /dev/null; then exit 82; fi`,
          ]),
    ...(expected === undefined
      ? []
      : [
          CONTAINER_HELPERS,
          `if [ "$(_list_containers | _sha256_stdin)" != ${expected} ]; then exit 77; fi`,
        ]),
    // Whatever a step stopped or started is finished, also when the connection is lost.
    ...finishesAlone(["set -eu", ...step.lines], { resultsMidway: true, stdin: true }),
    "",
  ].join("\n");
}

const FAILED_SERVICE = /^failed ([a-z0-9][a-z0-9_.-]{0,62})$/m;

/**
 * Runs one step on one server and returns the lines it printed. Its error names the server and, when
 * the step says so, the service that failed.
 */
export async function runMaintenanceStep(
  docker: RemoteExec,
  step: MaintenanceStep,
): Promise<string[]> {
  const on = `on server ${step.serverName}`;
  const result = await docker.run(renderMaintenanceStep(step), {
    timeoutMs: STEP_TIMEOUT_MS,
    ...(step.input === undefined ? {} : { input: step.input }),
  });
  if (!result.timedOut && result.exitCode === 0) {
    return result.stdout.split(/\r?\n/).filter((line) => line !== "");
  }
  const failed = FAILED_SERVICE.exec(result.stdout)?.[1];
  if (result.timedOut) {
    throw new OpsCrewError("COMMAND_FAILED", `OpsCrew waited too long to ${step.what} ${on}.`);
  }
  switch (result.exitCode) {
    case 75:
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A deploy or OpsCrew's controller is changing the app ${on} right now.`,
        { hint: "Wait for it to finish, then run the command again." },
      );
    case 76:
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A restore, a credential rotation, a move or a database promotion holds the app ${on}.`,
        { hint: "Finish or undo it first, then run the command again." },
      );
    case 77:
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `The app changed ${on} since that plan was made (a deploy, a start, a stop or a restart).`,
        { hint: "Run the command again to make a new plan." },
      );
    case 80:
      throw new OpsCrewError("PHASE_PRECONDITION", `The app is stopped ${on}.`, {
        hint: "Start it with `opscrew start` first.",
      });
    case 81:
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Something opened the app ${on} while it was being closed.`,
        { hint: "Run the command again to make a new plan." },
      );
    case 82:
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Another \`opscrew maintenance\` closed or opened the app ${on} meanwhile.`,
        { hint: "Wait for it to finish, then run the command again to make a new plan." },
      );
    default:
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Could not ${step.what} ${on}${failed === undefined ? ` (exit ${result.exitCode})` : `: ${failed} failed`}.`,
      );
  }
}
