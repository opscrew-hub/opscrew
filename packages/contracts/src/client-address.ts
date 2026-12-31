/**
 * The request headers that name a client's address. Every proxy OpsCrew runs in front of an app
 * sends the address it worked out and removes these, on its own servers and on a managed cloud's.
 */

/** The ones besides `X-Forwarded-For` and `X-Real-IP`, which the proxy sets itself. */
export const CLIENT_ADDRESS_HEADERS = [
  "Forwarded",
  "X-Client-IP",
  "X-Cluster-Client-IP",
  "True-Client-IP",
  "CF-Connecting-IP",
  "CF-Connecting-IPv6",
  "Fastly-Client-IP",
] as const;

/** Every spelling of `name` with `_` for one or more of its `-`. */
export function underscoredSpellings(name: string): string[] {
  return name
    .split("-")
    .slice(1)
    .reduce(
      (all, part) => all.flatMap((start) => [`${start}-${part}`, `${start}_${part}`]),
      [name.split("-")[0] ?? ""],
    )
    .filter((spelling) => spelling !== name);
}

/**
 * The same names written with `_`, which CGI-style apps (PHP, WSGI) can't tell from those with `-`.
 * nginx, and Caddy from 2.11, drop them by themselves.
 */
export const UNDERSCORED_ADDRESS_HEADERS: readonly string[] = [
  "X-Forwarded-For",
  "X-Real-IP",
  ...CLIENT_ADDRESS_HEADERS,
].flatMap(underscoredSpellings);
