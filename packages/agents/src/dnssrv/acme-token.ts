import { OpsCrewError } from "@opscrew/core";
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
