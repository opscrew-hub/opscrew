import { OpsCrewError } from "./errors";

/** The names around a Git platform's token that decide which host it is for. */
export interface TokenHostRule {
  /** The platform, as users read it. */
  displayName: string;
  /** The platform's public host. */
  defaultHost: string;
  /** The variable that names the user's own host of this platform. */
  hostVariable: string;
}

/** `raw` (a host, or its https address) as `<name>[:<port>]` in lower case; undefined when empty. */
function hostOf(raw: string | undefined): string | undefined {
  const host = raw
    ?.trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  return host === "" ? undefined : host;
}

/**
 * The web host of an SSH remote on `host`. SSH has a port of its own, so an https port other than
 * the usual one is known only from the user's `setting` (`GITLAB_HOST` and the like), when that
 * names the same host.
 */
export function webHostOf(host: string, setting: string | undefined): string {
  const own = hostOf(setting);
  return own?.replace(/:\d+$/, "") === host.toLowerCase() ? own : host;
}

/** Whether the user's `setting` (`GITLAB_HOST` and the like) names `host` as their own instance. */
export function namesHost(setting: string | undefined, host: string): boolean {
  const own = hostOf(setting);
  const target = hostOf(host);
  return own !== undefined && (target === own || target?.replace(/:\d+$/, "") === own);
}

/**
 * The first token set in `variables`, for requests to `host` (absent: the platform's default host).
 * A token in the environment doesn't say which host it is for, so it goes only to the default host
 * and to the one the user set in `rule.hostVariable`.
 * @throws OpsCrewError `CREDENTIALS_MISSING` when a token is set and `host` is any other.
 */
export function envTokenFor(
  env: Record<string, string | undefined>,
  variables: readonly string[],
  rule: TokenHostRule,
  host?: string,
): string | undefined {
  const variable = variables.find((name) => env[name]?.trim());
  if (variable === undefined) return undefined;
  const target = hostOf(host) ?? rule.defaultHost;
  if (target === rule.defaultHost || namesHost(env[rule.hostVariable], target)) {
    return env[variable]?.trim();
  }
  throw new OpsCrewError(
    "CREDENTIALS_MISSING",
    `${variable} is set, but nothing says that it is for ${target}, so OpsCrew did not use it.`,
    {
      hint: `If ${target} is your ${rule.displayName}, set ${rule.hostVariable}=${target} in your environment, then run the command again.`,
    },
  );
}
