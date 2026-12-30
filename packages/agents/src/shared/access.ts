/**
 * An app behind Cloudflare Access, as the checks of its public address see it. A visitor without a
 * login gets Access's login page there, on every path but the health path OpsCrew leaves open, so
 * that answer says nothing about the app. Every request that asks the app itself goes through
 * {@link visit}, which tells that page from the app's own answer.
 */
import type { FetchLike } from "@opscrew/contracts";
import { behindAccess, isAccessLogin } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";

/** How many redirects {@link visit} follows, as `fetch` does. */
const REDIRECTS = 20;

/** What a visitor without a login got. */
export interface Visit {
  /** The last answer. Its body is still to be read, or discarded with {@link discard}. */
  response: Response;
  /** The status of the first answer, before any redirect was followed. */
  status: number;
  /** The address that sent the visitor to Access's login page, which was not followed further. */
  login?: string;
}

/** Ends an answer whose body nobody reads. */
export async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/** GETs `url` as a visitor, following redirects or not (`follow`), but never to Access's login page. */
export async function visit(
  fetch: FetchLike,
  url: string,
  o: { follow: boolean; timeoutMs?: number | undefined; headers?: Record<string, string> },
): Promise<Visit> {
  const signal = AbortSignal.timeout(o.timeoutMs ?? 10_000);
  let at = url;
  let status: number | undefined;
  for (let left = REDIRECTS; ; left--) {
    const response = await fetch(at, {
      method: "GET",
      redirect: "manual",
      signal,
      ...(o.headers === undefined ? {} : { headers: o.headers }),
    });
    status ??= response.status;
    // An app that logs its users in through Access itself ends on that page too: its own answer.
    if (!atAccess(at) && isAccessLogin(response)) return { response, status, login: at };
    const to = o.follow ? redirectOf(response, at) : undefined;
    if (to === undefined) return { response, status };
    await discard(response);
    if (left === 0) throw new Error("too many redirects");
    at = to;
  }
}

const atAccess = (url: string) => new URL(url).hostname.endsWith(".cloudflareaccess.com");

/** Where `response` of `url` redirects to; undefined for any other answer. */
function redirectOf(response: Response, url: string): string | undefined {
  if (![301, 302, 303, 307, 308].includes(response.status)) return undefined;
  const location = response.headers.get("location");
  if (location === null || !URL.canParse(location, url)) return undefined;
  const to = new URL(location, url);
  return to.protocol === "https:" || to.protocol === "http:" ? to.href : undefined;
}

/** What a login page at `url` means for a check of the app, as a sentence. */
export function behindLogin(url: string): string {
  return `${url} sends a visitor without a login to Cloudflare Access, so the app itself couldn't be asked from outside.`;
}

/**
 * Whether the login page at `path` is a fault: OpsCrew leaves the health path of an app behind
 * Access open, so its checks can ask the app there.
 */
export function closedHealthPath(plan: DeployPlan, path: string): boolean {
  return plan.security.cloudflareAccess !== undefined && !behindAccess(plan, path);
}
