import { underscoredSpellings } from "./client-address";

/**
 * The request headers that describe the site a visitor asked for, besides `X-Forwarded-Host` and
 * `X-Forwarded-Proto`, which every proxy OpsCrew runs in front of an app sets itself. It removes
 * these, except behind the user's own proxy, which may send them on purpose.
 */
export const SITE_HEADERS = ["X-Forwarded-Scheme", "X-Forwarded-Ssl", "X-Forwarded-Port"] as const;

/**
 * All five written with `_`, which CGI-style apps (PHP, WSGI) can't tell from those with `-`.
 * nginx, and Caddy from 2.11, drop them by themselves.
 */
export const UNDERSCORED_SITE_HEADERS: readonly string[] = [
  "X-Forwarded-Host",
  "X-Forwarded-Proto",
  ...SITE_HEADERS,
].flatMap(underscoredSpellings);
