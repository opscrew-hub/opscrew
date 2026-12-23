import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { testPlan } from "./deploy";
import { ownPlan } from "./own";

/** The mail server of the tests' plans. */
export const MAIL = {
  runtime: "mailcow",
  hostname: "mail.example.com",
  domain: "example.com",
  timezone: "Europe/Berlin",
} as const;

/** A mail server's plan: on the user's own server, or on one OpsCrew creates at Hetzner. */
export function mailPlan(o: { cloud?: boolean; dns?: "cloudflare" | "none" } = {}): DeployPlan {
  const base =
    o.cloud === true ? testPlan({ domain: "shop.example.com" }) : ownPlan({ postgres: false });
  const { healthPath: _path, port: _port, ...app } = base.app;
  const { url: _url, ...deployment } = base.deployment;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...app, name: "post", env: [], healthCheck: { kind: "process" } },
    services: [],
    codeChanges: [],
    deploy: { strategy: "recreate" },
    deployment,
    security: { ...base.security, httpAllowedFrom: "any" },
    dns:
      o.dns === "none"
        ? { provider: "none", domain: MAIL.hostname, proxied: false }
        : { provider: "cloudflare", domain: MAIL.hostname, zone: MAIL.domain, proxied: false },
    mailServer: MAIL,
  });
}
