/**
 * The fixed, read-only Docker commands `logs` runs (FR-1703): listing a part's containers by
 * Compose's labels, and `docker logs` of one container. Every command is fixed text plus checked
 * parts: names against the container-name pattern `status` reads names with, whole numbers, and a
 * `since` of digits. Nothing else can reach a command.
 */
import type { ContainerLogLine } from "@opscrew/connector-portainer";
import { linuxGsmJournalHelperPath } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { shellQuote } from "@opscrew/iac-templates";
import { CONTAINER_NAME } from "../status/components";

/** Docker's `since`: whole Unix seconds, or `<seconds>.<nanoseconds>` (`sinceAfter`). */
const SINCE = /^\d{1,12}(\.\d{9})?$/;

/** The format of the container listing: each container's name, one per line. */
const NAMES_FORMAT = "{{.Names}}";

/** True when `name` is a container, Compose project or Compose service name a command may hold. */
export function isContainerName(name: string): boolean {
  return CONTAINER_NAME.test(name);
}

function checkedName(name: string): string {
  if (!isContainerName(name)) {
    throw new OpsCrewError("INTERNAL", "A container name OpsCrew does not read logs of.");
  }
  return name;
}

/**
 * `docker ps` arguments that list the containers of Compose project `project` and service
 * `service` (one-off containers left out), or all of the project's, by name.
 * @throws OpsCrewError `INTERNAL` for a project or service that is no container name.
 */
export function listArgs(project: string, service?: string): string[] {
  return [
    "ps",
    "-a",
    "--filter",
    `label=com.docker.compose.project=${checkedName(project)}`,
    ...(service === undefined
      ? []
      : [
          "--filter",
          `label=com.docker.compose.service=${checkedName(service)}`,
          "--filter",
          "label=com.docker.compose.oneoff=False",
        ]),
    "--format",
    NAMES_FORMAT,
  ];
}

/** What `docker logs` reads: the latest `tail` lines, after `since`, and whether it follows. */
export interface LogsQuery {
  tail: number;
  /** Whole Unix seconds, or `<seconds>.<nanoseconds>`. */
  since?: string;
  follow?: boolean;
}

/**
 * `docker logs --timestamps --tail <n> [--since <unix>] [--follow] <container>` as arguments.
 * @throws OpsCrewError `INTERNAL` for a container that is no container name, a tail that is no
 * positive whole number, or a `since` that is not Docker's Unix form.
 */
export function logsArgs(container: string, query: LogsQuery): string[] {
  const { tail, since } = query;
  if (!Number.isSafeInteger(tail) || tail <= 0) {
    throw new OpsCrewError("INTERNAL", "The log tail is a positive whole number of lines.");
  }
  if (since !== undefined && !SINCE.test(since)) {
    throw new OpsCrewError("INTERNAL", "The log since is whole Unix seconds or <s>.<ns>.");
  }
  return [
    "logs",
    "--timestamps",
    "--tail",
    String(tail),
    ...(since === undefined ? [] : ["--since", since]),
    ...(query.follow === true ? ["--follow"] : []),
    checkedName(container),
  ];
}

/**
 * The shell command line of `docker <args>` built by {@link listArgs} or {@link logsArgs}: their
 * parts are checked or fixed, and the listing's format is quoted.
 */
export function dockerCommand(args: readonly string[]): string {
  return ["docker", ...args.map((arg) => (arg === NAMES_FORMAT ? shellQuote(arg) : arg))].join(" ");
}

function asCommand(command: string | readonly string[]): string {
  return typeof command === "string" ? command : dockerCommand(command);
}

/** A command (or {@link dockerCommand} args) for a login that runs through passwordless sudo, or itself. */
export function remoteRead(command: string | readonly string[], sudo: boolean): string {
  return `${sudo ? "sudo -n " : ""}${asCommand(command)}`;
}

/**
 * `command` in the background, ended within a second of the process `parent` going (the measured
 * wrapper of spike result 8): without a terminal, a quiet `docker logs --follow` outlives ssh.
 */
function untilSshGoes(command: string, parent: string): string {
  return `${command} & p=$!; while kill -0 ${parent} 2>/dev/null && kill -0 $p 2>/dev/null; do sleep 1; done; kill $p 2>/dev/null; wait $p`;
}

/**
 * The remote command that follows `command` (or `docker <args>`) and ends when ssh goes: the login
 * shell's parent is sshd's session, so the follower ends with it. Through sudo the wrapper runs as
 * root, whose own parent is sudo (which outlives ssh), so the login shell passes its parent's id in.
 */
export function remoteFollow(command: string | readonly string[], sudo: boolean): string {
  const cmd = asCommand(command);
  return sudo
    ? `sudo -n sh -c ${shellQuote(untilSshGoes(cmd, '"$0"'))} "$PPID"`
    : untilSshGoes(cmd, "$PPID");
}

/** Docker's timestamp at the start of a `--timestamps` line, then a space and the text. */
const TIMESTAMPED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})) ?/;

/** Maximum `-n` line count accepted by `/usr/local/libexec/opscrew-linuxgsm-journal-<app>`. */
const MAX_JOURNAL_TAIL = 99_999;

/**
 * Arguments for `/usr/local/libexec/opscrew-linuxgsm-journal-<app>`:
 * `-n <tail> [--since @<unix>] [-f]`. Caps `tail` at {@link MAX_JOURNAL_TAIL} to match the
 * helper's 5-digit argument guard.
 * @throws OpsCrewError `INTERNAL` for an invalid tail or `since`.
 */
export function journalHelperArgs(query: LogsQuery): string[] {
  const { tail, since } = query;
  if (!Number.isSafeInteger(tail) || tail <= 0) {
    throw new OpsCrewError("INTERNAL", "The log tail is a positive whole number of lines.");
  }
  if (since !== undefined && !SINCE.test(since)) {
    throw new OpsCrewError("INTERNAL", "The log since is whole Unix seconds or <s>.<ns>.");
  }
  const sinceSeconds = since === undefined ? undefined : since.split(".")[0];
  return [
    "-n",
    String(Math.min(tail, MAX_JOURNAL_TAIL)),
    ...(sinceSeconds === undefined ? [] : ["--since", `@${sinceSeconds}`]),
    ...(query.follow === true ? ["-f"] : []),
  ];
}

/**
 * The shell command line of the root-owned read-only journal helper
 * (`/usr/local/libexec/opscrew-linuxgsm-journal-<app> <args>`).
 */
export function journalHelperCommand(app: string, query: LogsQuery): string {
  return [linuxGsmJournalHelperPath(app), ...journalHelperArgs(query)].join(" ");
}

/** `journalctl --utc --output=short-iso-precise` timestamp at line start. */
const JOURNAL_TIMESTAMPED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)(?:Z|\+0000) /;

/**
 * One line of `journalctl --utc --output=short-iso-precise`, split into its UTC ISO-8601 time and
 * text; `undefined` for journalctl banners (`-- No entries --`, `-- Boot ... --`) or non-timestamped lines.
 */
export function journalLogLine(text: string): ContainerLogLine | undefined {
  const match = JOURNAL_TIMESTAMPED.exec(text);
  if (match === null) return undefined;
  return {
    stream: "stdout",
    time: `${match[1] as string}Z`,
    line: text.slice(match[0].length),
  };
}

/**
 * One line of `docker logs --timestamps` on `stream`, split into its time and text; `undefined`
 * for a line without Docker's timestamp (Docker's own error, an ssh warning).
 */
export function dockerLogLine(
  stream: ContainerLogLine["stream"],
  text: string,
): ContainerLogLine | undefined {
  const match = TIMESTAMPED.exec(text);
  if (match === null) return undefined;
  return { stream, time: match[1] as string, line: text.slice(match[0].length) };
}

/** Accepted `--since` forms: a whole number and its unit. */
const DURATION = /^([1-9]\d{0,5})([smhd])$/;
const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3_600, d: 86_400 };

/**
 * `--since` in seconds: `30s`, `15m`, `2h` or `3d`.
 * @throws OpsCrewError `INVALID_INPUT` for anything else.
 */
export function parseSince(value: string): number {
  const match = DURATION.exec(value);
  if (match === null) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--since takes a whole number and a unit, such as 30s, 15m, 2h or 3d, not "${value}".`,
      { hint: "For example `--since 15m` shows the lines of the last 15 minutes." },
    );
  }
  return Number(match[1]) * (UNIT_SECONDS[match[2] as string] as number);
}
