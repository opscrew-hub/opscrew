/**
 * OpsCrew's own variables in the app stack's environment in Portainer (`Env`), by what each holds.
 * A stack has one environment for all its services, so OpsCrew's values carry the `OPSCREW_`
 * prefix, which the app's variables may not use: the Postgres user, database name and password
 * (`POSTGRES_USER`, `POSTGRES_DB`, `POSTGRES_PASSWORD` in the `db` service, the values of
 * `OPSCREW_SERVICE_DB_ENV` on other targets), the app tunnel's token (`tunnel_token` of the root
 * module, `TUNNEL_TOKEN` in the `cloudflared` service) and, with origin TLS, the stack Caddy's
 * certificates.
 */
export const PORTAINER_STACK_VARIABLES = {
  dbUser: "OPSCREW_DB_USER",
  dbName: "OPSCREW_DB_NAME",
  dbPassword: "OPSCREW_DB_PASSWORD",
  tunnelToken: "OPSCREW_TUNNEL_TOKEN",
  /**
   * With origin TLS in web mode `caddy`: the app's Cloudflare origin certificate, its private key,
   * then the client certificate Cloudflare presents (`pull.pem`), as one PEM text in base64:
   * Portainer writes the stack's variables to an env file one line each, which a PEM's lines would
   * break.
   */
  originTls: "OPSCREW_ORIGIN_TLS",
  /**
   * With opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): `<username>:<bcrypt-hash>`,
   * kept in the stack's environment in Portainer (never committed to git) and written to Caddy's
   * tmpfs as `basic-auth.caddy` before Caddy starts.
   */
  basicAuth: "OPSCREW_BASIC_AUTH",
} as const;
