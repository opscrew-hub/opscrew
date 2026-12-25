import { OpsCrewError } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import type { PhaseDeps } from "../context";

const DNSSRV_ACME_TOKEN_RE = /^dnssrv_acme_[0-9A-Za-z_-]{8,200}$/;

/**
 * The ACME DNS-01 token of OpsCrew Managed DNS from `OPSCREW_DNSSRV_ACME_TOKEN`, added to the
 * redactor: it may write only `_acme-challenge.<domain>`. `need` says what needs it, up to the verb.
 */
export function requireDnssrvAcmeToken(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  domain: string,
  need: string,
  command: string,
): string {
  const token = deps.env.OPSCREW_DNSSRV_ACME_TOKEN?.trim();
  if (!token) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `OPSCREW_DNSSRV_ACME_TOKEN is missing: ${need} a host-scoped ACME DNS-01 token bound to _acme-challenge.${domain}. Nothing on the server was changed.`,
      {
        hint: `Create an ACME DNS-01 token scoped to _acme-challenge.${domain} in your OpsCrew Managed DNS dashboard, set OPSCREW_DNSSRV_ACME_TOKEN=dnssrv_acme_..., then run \`${command}\` again.`,
      },
    );
  }
  deps.redactor.addLiteral(token, "OPSCREW_DNSSRV_ACME_TOKEN");
  if (!DNSSRV_ACME_TOKEN_RE.test(token)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OPSCREW_DNSSRV_ACME_TOKEN is not in dnssrv_acme_* format. Nothing on the server was changed.",
      {
        hint: `Set OPSCREW_DNSSRV_ACME_TOKEN to a valid ACME DNS-01 token (dnssrv_acme_...) scoped to _acme-challenge.${domain}, then run \`${command}\` again.`,
      },
    );
  }
  return token;
}

/**
 * The token of the DNS provider `id` for the server's certificate (`EdgeProviderAcmeDns01`, #607),
 * added to the redactor. It stays on the server, so the key that provisions the edge is refused.
 */
export function requireProviderAcmeToken(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  input: { id: string; zone: string; need: string; command: string },
): string {
  const { displayName, acmeDns01, credentials } = edgeProvider(input.id);
  if (acmeDns01 === undefined) {
    throw new OpsCrewError("INTERNAL", `${displayName} has no way to write an ACME DNS-01 record.`);
  }
  const { envVar, tokenPattern, createUrl, create, reach } = acmeDns01;
  const unchanged = "Nothing on the server was changed.";
  const hint = `Create ${create.replaceAll("{zone}", input.zone)}, at ${createUrl}. ${reach} It is kept on the server in a file of root's; whoever holds the app's deploy key can become root there and read it. Then set ${envVar} and run \`${input.command}\` again.`;
  const token = deps.env[envVar]?.trim();
  if (!token) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `${envVar} is missing: ${input.need} a token of its own for ${input.zone} at ${displayName}. ${unchanged}`,
      { hint },
    );
  }
  deps.redactor.addLiteral(token, envVar);
  if (credentials.envVars.some((name) => deps.env[name]?.trim() === token)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${envVar} is the same key as ${credentials.envVars.join(" or ")}, which can do more than the certificate needs and must not be kept on the server. ${unchanged}`,
      { hint },
    );
  }
  if (!tokenPattern.test(token)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${envVar} doesn't look like the token OpsCrew needs from ${displayName}. ${unchanged}`,
      { hint },
    );
  }
  return token;
}
