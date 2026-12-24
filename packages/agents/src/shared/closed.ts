/**
 * Whether `opscrew maintenance on` keeps an app closed (feature 107), as the commands beside it read
 * it: from the marker in the app's folder on each server and the page in its proxy's folder, or from
 * the answer visitors get.
 */
import { appDirs, type ClosedMarker, ClosedMarkerSchema } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { CLOSED_FILE, OpsCrewError, realSleep } from "@opscrew/core";
import { CLOSED_HEADER, closedPageName, shellQuote } from "@opscrew/iac-templates";

/** What {@link closedReadLines} prints before the marker's text, and when only the page is there. */
export const CLOSED_READ_PRESENT = "---OPSCREW-CLOSED-PRESENT---";
export const CLOSED_READ_PAGE = "---OPSCREW-CLOSED-PAGE---";

/** The edge proxy's folder with the sites' files on a server. */
const SITES = "/srv/edge/sites";

const READ_TIMEOUT_MS = 15_000;
/** How often {@link askClosedAgain} asks, and how long it waits between. */
const ASKS = 3;
const ASK_AGAIN_MS = 5_000;

/**
 * What says that the app is closed on one server: its marker, or `unreadable` for one that can't be
 * read and for a page that an `opscrew maintenance` which stopped on its way left without one.
 */
export type ServerClosedReading = ClosedMarker | "unreadable";

/** Read-only POSIX sh lines that print whether `app` is closed on this server; nothing when it isn't. */
export function closedReadLines(app: string): string[] {
  const marker = shellQuote(`${appDirs(app).app}/${CLOSED_FILE}`);
  return [
    `if [ -f ${marker} ]; then`,
    `  printf '\\n%s\\n' ${shellQuote(CLOSED_READ_PRESENT)}`,
    `  dd if=${marker} bs=4096 count=1 2>/dev/null || true`,
    `elif [ -f ${shellQuote(`${SITES}/${closedPageName(app)}`)} ]; then`,
    `  printf '\\n%s\\n' ${shellQuote(CLOSED_READ_PAGE)}`,
    "fi",
  ];
}

/** What {@link closedReadLines} printed, wherever it is in `stdout`; undefined for an open app. */
export function parseClosedReading(stdout: string): ServerClosedReading | undefined {
  const lines = stdout.split(/\r?\n/);
  const at = lines.indexOf(CLOSED_READ_PRESENT);
  if (at < 0) return lines.includes(CLOSED_READ_PAGE) ? "unreadable" : undefined;
  try {
    const parsed = ClosedMarkerSchema.safeParse(JSON.parse(lines.slice(at + 1).join("\n")));
    return parsed.success ? parsed.data : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Reads whether `app` is closed on `remote`'s server; undefined too when it doesn't answer. */
export async function readClosed(
  remote: RemoteExec,
  app: string,
): Promise<ServerClosedReading | undefined> {
  const said = await askClosed(remote, app);
  return said === "open" ? undefined : said;
}

/** {@link readClosed} for a caller that must know when the server doesn't answer: undefined then. */
export async function askClosed(
  remote: RemoteExec,
  app: string,
): Promise<ServerClosedReading | "open" | undefined> {
  const result = await remote
    .run(closedReadLines(app).join("\n"), { timeoutMs: READ_TIMEOUT_MS })
    .catch(() => undefined);
  return result?.exitCode === 0 ? (parseClosedReading(result.stdout) ?? "open") : undefined;
}

/** {@link askClosed}, asked again before a server that misses an answer counts as silent. */
export async function askClosedAgain(
  remote: RemoteExec,
  app: string,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<ServerClosedReading | "open" | undefined> {
  for (let left = ASKS - 1; ; left--) {
    const said = await askClosed(remote, app);
    if (said !== undefined || left === 0) return said;
    await sleep(ASK_AGAIN_MS);
  }
}

/** The refusal of a command that would open the app or start it elsewhere. */
export function closedRefusal(doing: string, flags: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app is closed for maintenance, and OpsCrew does not ${doing} meanwhile: it would open the app. Nothing was changed.`,
    { hint: `Open it with \`opscrew maintenance off${flags}\` first, then run the command again.` },
  );
}

/** True when a proxy answered with the page of a closed app, or for its load balancer's check. */
export function closedAnswer(headers: Headers | undefined): boolean {
  return headers?.get(CLOSED_HEADER) === "on";
}
