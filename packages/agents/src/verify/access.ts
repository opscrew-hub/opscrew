/**
 * `opscrew verify` of an app behind Cloudflare Access (`security.cloudflareAccess`): what a visitor
 * without a login gets at the app's address must be Access's login page. Anything else is a
 * failure, because then the app is open to whoever knows the address.
 */
import type { CheckResult, FetchLike } from "@opscrew/contracts";
import { errorText } from "@opscrew/core";
import { isOpenAnswer } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { checkResult } from "../shared";
import { discard, type Visit, visit } from "../shared/access";

/** What the check of a page behind Access is, and what to do when Access isn't there. */
export interface AccessCheckInput {
  id: string;
  fetch: FetchLike;
  timeoutMs?: number | undefined;
  /** ` --app <key> --env <name>` for the command the check names. */
  flag: string;
  /** What Access stands in front of: "the app", "the previews". */
  subject: string;
  /** The app's hostnames that have this check already: a redirect there gives nothing away. */
  checked?: readonly string[];
}

const TITLE = "Cloudflare Access asks for a login";

/**
 * Whether a visitor without a login gets Access's login page at `target`, as the first answer:
 * `answer` when a check before already asked.
 */
export async function accessCheck(
  target: string,
  input: AccessCheckInput,
  answer?: Visit,
): Promise<CheckResult> {
  const { id } = input;
  const failed = (message: string) =>
    checkResult(id, TITLE, "critical", "fail", message, {
      target,
      remediation: `Run \`opscrew provision${input.flag}\`: it puts Access back in front of ${input.subject}. Then look at Zero Trust → Access → Applications in the Cloudflare dashboard.`,
    });
  let seen: Visit;
  try {
    const { fetch, timeoutMs } = input;
    seen = answer ?? (await visit(fetch, target, { follow: false, timeoutMs }));
    if (answer === undefined) await discard(seen.response);
  } catch (error) {
    return failed(`Could not reach ${target}: ${errorText(error)}.`);
  }
  const { login, status } = seen;
  const passed = (message: string) =>
    checkResult(id, TITLE, "critical", "pass", message, { target });
  if (login === target) {
    return passed(`${target} sends a visitor without a login to Cloudflare Access.`);
  }
  const elsewhere = input.checked?.find((name) => redirectsTo(seen.response, name));
  if (elsewhere !== undefined) {
    return passed(`${target} only redirects to ${elsewhere}, which has this check of its own.`);
  }
  return failed(
    isOpenAnswer(status)
      ? `${target} answered HTTP ${status} without a login, so whoever knows the address gets past Cloudflare Access.`
      : `${target} answered HTTP ${status} instead of Cloudflare Access's login page.`,
  );
}

/** Verify's last line about a site whose app nobody could ask from outside. */
export function behindLoginLine(url: string, summary: string, flag: string): string {
  return `${url} sends visitors without a login to Cloudflare Access (${summary}). The app itself couldn't be asked from outside: \`opscrew status${flag}\` shows whether it runs.`;
}

/** Whether `response` redirects to `host` over HTTPS. */
function redirectsTo({ status, headers }: Response, host: string): boolean {
  const to = headers.get("location") ?? "";
  if (status < 300 || status > 399 || !URL.canParse(to)) return false;
  const { protocol, hostname } = new URL(to);
  return protocol === "https:" && hostname === host;
}

/**
 * {@link accessCheck} of each of the app's hostnames, for a plan with Access; none for any other.
 * `front` is what the front page of the first one already answered, and `"unreachable"` when it
 * gave no answer, which its own check reports.
 */
export async function accessChecks(
  plan: DeployPlan,
  hosts: readonly string[],
  input: Omit<AccessCheckInput, "id" | "subject">,
  front?: Visit | "unreachable",
): Promise<CheckResult[]> {
  if (plan.security.cloudflareAccess === undefined) return [];
  const checks: CheckResult[] = [];
  for (const [index, name] of hosts.entries()) {
    const id = index === 0 ? "cloudflare-access" : `cloudflare-access-${name.split(".")[0]}`;
    const target = `https://${name}/`;
    if (index === 0 && front === "unreachable") {
      const why = "Skipped because the site did not answer.";
      checks.push(checkResult(id, TITLE, "critical", "skip", why, { target }));
      continue;
    }
    const answer = index === 0 && front !== "unreachable" ? front : undefined;
    const checked = hosts.slice(0, index);
    checks.push(await accessCheck(target, { ...input, id, subject: "the app", checked }, answer));
  }
  return checks;
}
