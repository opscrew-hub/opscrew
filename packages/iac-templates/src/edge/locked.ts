/**
 * The reverse proxy's 503 locked page for an encrypted environment (feature 081, T8108;
 * Plan design 6, FR-8114): while `/run/opscrew/unlocked/<app>` is absent, Caddy (`file` matcher)
 * and nginx (`-f`) answer 503 with `Retry-After: 300`, `Cache-Control: no-store` and a plain
 * HTML page on every host and path (including the health check path), switching within one
 * request when the marker appears.
 */
import { cryptUnlockedMarker, UNLOCKED_DIR } from "../runtime/crypt-paths";

/** `Retry-After` header value in seconds sent while an encrypted environment is locked. */
export const LOCKED_RETRY_AFTER_SECONDS = 300;

/** `Cache-Control` header value sent on the locked page so caches never hold it. */
export const LOCKED_CACHE_CONTROL = "no-store";

/** Exact plain-English message rendered on the locked page (FR-8114). */
export const LOCKED_MESSAGE =
  "This site's data is locked after a restart. It opens automatically within minutes, or when its owner unlocks it.";

/** Self-contained HTML page served with status 503 while an encrypted environment is locked. */
export const LOCKED_PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Site locked</title></head><body><h1>Site temporarily locked</h1><p>${LOCKED_MESSAGE}</p></body></html>`;

/** Read-only bind mount added to the edge proxy container so it can inspect unlocked markers. */
export const UNLOCKED_EDGE_MOUNT = `${UNLOCKED_DIR}:${UNLOCKED_DIR}:ro`;

/**
 * Caddy named matcher and `handle @locked` block for `app`: checks `/run/opscrew/unlocked/<app>`
 * via the `file` matcher and answers 503 when missing.
 */
export function caddyLockedDirectives(app: string): { matcher: string[]; handle: string[] } {
  return {
    matcher: [
      "\t@locked {",
      "\t\tnot file {",
      `\t\t\troot ${UNLOCKED_DIR}`,
      `\t\t\ttry_files /${app}`,
      "\t\t}",
      "\t}",
    ],
    handle: [
      "\thandle @locked {",
      '\t\theader Content-Type "text/html; charset=utf-8"',
      `\t\theader Retry-After "${LOCKED_RETRY_AFTER_SECONDS}"`,
      `\t\theader Cache-Control "${LOCKED_CACHE_CONTROL}"`,
      `\t\trespond \`${LOCKED_PAGE_HTML}\` 503`,
      "\t}",
    ],
  };
}

/** Escapes a string for a double-quoted nginx directive value. */
function nginxDoubleQuoted(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/**
 * nginx directives checking `!-f /run/opscrew/unlocked/<app>` at server level and routing to
 * internal named location `@opscrew_locked` via internal status 553 (mapped to HTTP 503) so
 * real backend or rate-limit 503s are never intercepted.
 */
export function nginxLockedLines(app: string): string[] {
  const marker = cryptUnlockedMarker(app);
  return [
    "\terror_page 553 =503 @opscrew_locked;",
    `\tif (!-f ${marker}) {`,
    "\t\treturn 553;",
    "\t}",
    "\tlocation @opscrew_locked {",
    "\t\tauth_basic off;",
    '\t\tdefault_type "text/html; charset=utf-8";',
    `\t\tadd_header Retry-After "${LOCKED_RETRY_AFTER_SECONDS}" always;`,
    `\t\tadd_header Cache-Control "${LOCKED_CACHE_CONTROL}" always;`,
    `\t\treturn 503 "${nginxDoubleQuoted(LOCKED_PAGE_HTML)}";`,
    "\t}",
  ];
}
