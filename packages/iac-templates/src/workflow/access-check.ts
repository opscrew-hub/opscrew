// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * A pipeline's check from outside of an app behind Cloudflare Access (`security.cloudflareAccess`).
 * Access answers a visitor without a login with a redirect to its login page, which curl counts as
 * a success, so without this the page would pass for the new version. Where the health path is
 * behind Access too, that page is what must answer, and any other answer means that the app is
 * open. A health path OpsCrew leaves open is asked as for any app, unless the login page answers
 * there. The lines work in bash and in BusyBox's sh.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { behindAccess } from "../access";
import { healthPath, provisionCommand } from "./shared";

/**
 * Whether `$1`, where a redirect leads, is Access's login page: check.mjs's `isAccessLogin` in
 * shell.
 */
export const ACCESS_LOGIN_FUNCTION: readonly string[] = [
  "access_login() {",
  '  _to="${1#https://}"',
  '  [ "$_to" != "$1" ] || return 1',
  '  case "${_to%%[/?#]*}" in *.cloudflareaccess.com) ;; *) return 1 ;; esac',
  '  case "/${_to#*/}" in /cdn-cgi/access/sso/*) return 1 ;; esac',
  "}",
];

/**
 * Sets `open` to the status of `$answer` when it shows that the app isn't behind Access, else to
 * nothing: check.mjs's `isOpenAnswer`, for an answer that isn't the login page.
 */
export const OPEN_ANSWER =
  'case "${answer%% *}" in "" | 000 | 403 | 429 | 5??) open= ;; *) open="${answer%% *}" ;; esac';

/** One request to `url` with curl, which prints its status and where a redirect leads. */
export function curlAnswer(url: string, options = ""): string {
  return `curl -s${options} -o /dev/null --max-time 10 -w '%{http_code} %{redirect_url}' "${url}"`;
}

/** {@link curlAnswer} with BusyBox's wget, which follows redirects: the first answer counts. */
export function wgetAnswer(url: string): string {
  return `wget -qS -O /dev/null --timeout=10 "${url}" 2>&1 | tr -d '\\r' | awk '/^ *HTTP\\// { n++; if (n == 1) status = $2 } n == 1 && tolower($1) == "location:" { to = $2 } END { print status " " to }'`;
}

/** How one pipeline asks and says it. */
export interface AccessCheck {
  /** Prints the status and where a redirect leads of one request: {@link curlAnswer}. */
  ask: string;
  /** The path it asks. */
  path: string;
  /** The address in the messages. */
  url: string;
  tries: number;
  /** Seconds between two tries. */
  pause: number;
  /** A command that says `text` (in double quotes) as a warning or as an error. */
  say: (level: "warning" | "error", text: string) => string;
  /** What is known of the new version without the check from outside, as a sentence. */
  known: string;
  /**
   * Said as a warning, and nothing fails, when no try got past the TLS handshake (curl's exit 35, 51
   * or 60): the address has no certificate yet.
   */
  pending?: string;
}

/** `::warning::` and `::error::`, for GitHub Actions and the forges that run its workflows. */
export const annotate: AccessCheck["say"] = (level, text) => `echo "::${level}::${text}"`;

/** The same in a pipeline without them. */
export const plainly: AccessCheck["say"] = (level, text) =>
  `echo "${level === "error" ? "Error" : "Warning"}: ${text}"${level === "error" ? " >&2" : ""}`;

/** True when the plan has the app behind Access, so its check from outside needs these lines. */
export const checksAccess = (plan: DeployPlan): boolean =>
  plan.security.cloudflareAccess !== undefined;

/** What an open app's check says (`$open` is the status it answered). */
export function openText(plan: DeployPlan, url: string): string {
  return `${url} belongs behind Cloudflare Access, but it answered HTTP $open and did not send a visitor to Cloudflare Access, so whoever knows the address reaches the app. Run \\\`${provisionCommand(plan)}\\\`, which puts Access back, then deploy again.`;
}

/** What the check says when Access's login page answered where it belongs. */
export const loginText = (known: string): string =>
  `A visitor without a login is sent to Cloudflare Access, so the app itself can't be asked from outside. ${known}`;

/** What the check says when the login page answered at the health path OpsCrew leaves open. */
export function closedPathText(plan: DeployPlan, url: string, known: string): string {
  return `Cloudflare Access's login page answers at ${url}, the health path that OpsCrew leaves open there, so the app itself could not be asked from outside. ${known} Run \\\`${provisionCommand(plan)}\\\`, which opens that path again.`;
}

/**
 * The whole check where the health path is behind Access: asks until the login page answers, and
 * fails (`exit 1`) when it didn't within `tries`.
 */
export function behindAccessLines(plan: DeployPlan, check: AccessCheck): string[] {
  const { ask, url, tries, pause, say, known, pending } = check;
  return [
    ...ACCESS_LOGIN_FUNCTION,
    "try=1",
    ...(pending === undefined ? [] : ["tls_only=1"]),
    "while :; do",
    "  code=0",
    `  answer="$(${ask})" || code=$?`,
    '  if access_login "${answer#* }"; then',
    `    echo "${loginText(known)}"`,
    "    break",
    "  fi",
    `  ${OPEN_ANSWER}`,
    ...(pending === undefined ? [] : ['  case "$code" in 35 | 51 | 60) ;; *) tls_only=0 ;; esac']),
    `  if [ "$try" -ge ${tries} ]; then`,
    '    if [ -n "$open" ]; then',
    `      ${say("error", openText(plan, url))}`,
    ...(pending === undefined
      ? []
      : [
          '    elif [ "$tls_only" -eq 1 ]; then',
          `      ${say("warning", pending)}`,
          "      break",
        ]),
    "    else",
    `      ${say("error", `${url} did not send a visitor without a login to Cloudflare Access. Its last answer: HTTP \${answer%% *} (000 is none).`)}`,
    "    fi",
    "    exit 1",
    "  fi",
    "  try=$((try + 1))",
    `  sleep ${pause}`,
    "done",
  ];
}

/**
 * `lines`, a pipeline's own check from outside, for an app behind Access: replaced by
 * {@link behindAccessLines} where the path it asks is behind it, else run unless the login page
 * answers there. As they are for any other app.
 */
export function accessCheckLines(
  plan: DeployPlan,
  check: AccessCheck,
  lines: readonly string[],
): string[] {
  if (!checksAccess(plan)) return [...lines];
  if (behindAccess(plan, check.path)) return behindAccessLines(plan, check);
  return [
    ...ACCESS_LOGIN_FUNCTION,
    `answer="$(${check.ask})" || true`,
    'if access_login "${answer#* }"; then',
    `  ${check.say("warning", closedPathText(plan, check.url, check.known))}`,
    "else",
    ...lines.map((line) => (line === "" ? "" : `  ${line}`)),
    "fi",
  ];
}

/** The {@link AccessCheck} of a pipeline on a platform without annotations, at `domain`. */
export function outsideAccessCheck(
  plan: DeployPlan,
  domain: string,
  answer: (url: string) => string = curlAnswer,
): AccessCheck {
  const path = healthPath(plan);
  const url = `https://${domain}${path}`;
  const ask = answer(url);
  return { ask, path, url, tries: 10, pause: 5, say: plainly, known: SERVER_CHECKED };
}

/** What the server's own check of a new version means for one that can't be asked from outside. */
export const SERVER_CHECKED = "The server checked the new version itself.";
