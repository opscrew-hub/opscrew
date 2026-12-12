import type { StorageEdgeInput } from "./compose";

/** Where Caddy sees the app's files folder (a read-only bind of `<root>/<app>/files`). */
export const FILES_IN_CADDY = "/srv/files";

/** The verifier's service and port, on the edge's internal network `verify` only. */
export const VERIFIER_SERVICE = "verifier";
export const VERIFIER_PORT = 8080;

/** Garage's S3 port, which Caddy proxies to on the network `opscrew-storage`. */
const GARAGE_S3_PORT = 3900;

/**
 * The storage edge's Caddyfile: one site on `hostname`, with TLS from Caddy's own ACME and no `log`
 * directive, so no access log.
 * - `sftp-links`: each request goes first to the verifier (`forward_auth`), which sees the method
 *   and the raw request URI; on its 2xx the files folder is served read-only, with no listing and
 *   with the four headers of FR-7615 on every answer.
 * - `s3`: everything is proxied to Garage's S3 port, with the client's `Host` kept (Caddy's
 *   default), so signed requests and presigned links verify (FR-7624).
 */
export function renderStorageCaddyfile(input: StorageEdgeInput): string {
  const header = [
    `# OpsCrew's storage edge for ${input.app}; \`opscrew provision\` regenerates it.`,
    "# No log directive: Caddy keeps no access log.",
  ];
  const site =
    input.kind === "s3"
      ? [`\treverse_proxy ${input.garageService}:${GARAGE_S3_PORT}`]
      : [
          `\tforward_auth ${VERIFIER_SERVICE}:${VERIFIER_PORT} {`,
          "\t\turi /verify",
          "\t\theader_up X-Forwarded-Method {method}",
          "\t\theader_up X-Forwarded-Uri {uri}",
          "\t}",
          "\theader {",
          '\t\tContent-Security-Policy "sandbox"',
          '\t\tX-Content-Type-Options "nosniff"',
          '\t\tReferrer-Policy "no-referrer"',
          '\t\tCache-Control "private"',
          "\t}",
          `\troot * ${FILES_IN_CADDY}`,
          "\tfile_server",
        ];
  return [...header, "", `${input.hostname} {`, ...site, "}", ""].join("\n");
}
