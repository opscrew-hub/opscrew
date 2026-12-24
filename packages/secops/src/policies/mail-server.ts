import type { PolicyResult } from "@opscrew/contracts";
import { type DeployPlan, onOneServer } from "@opscrew/plan-schema";

/** What {@link evaluateMailServerPolicies} reads of a plan. */
type MailServerPlan = Pick<DeployPlan, "target" | "dns"> &
  Partial<Pick<DeployPlan, "mailServer" | "environment" | "services" | "companions" | "servers">>;

/**
 * Policy checks for a mail server (feature 103), empty for every other plan. Three of mailcow's
 * containers can control the server, so nothing else may run there; the plan's schema refuses the
 * same, and this holds for a plan that didn't pass through it. The first check says so to the user
 * before they approve.
 */
export function evaluateMailServerPolicies(plan: MailServerPlan): PolicyResult[] {
  if (plan.mailServer === undefined) return [];
  const { target, dns } = plan;
  const own = target.provider === "own" ? target : undefined;
  const runner = plan.environment?.runner ?? "github";
  const beside = [
    ...(onOneServer(target.provider) ? [] : [`its target, ${target.provider}, isn't one server`]),
    ...(own?.shares === undefined ? [] : [`it shares the server of ${own.shares.app}`]),
    ...("sharedPorts" in target && (target.sharedPorts ?? []).length > 0
      ? ["other apps have ports there"]
      : []),
    ...("sharedWeb" in target && target.sharedWeb !== undefined
      ? ["other apps have websites there"]
      : []),
    ...(own?.swarm === undefined ? [] : ["the server is part of a Docker Swarm"]),
    ...(runner === "github" ? [] : ["a CI runner is there"]),
    ...((plan.services ?? []).length + (plan.companions ?? []).length === 0
      ? []
      : ["the plan has other containers"]),
  ];
  const alone = beside.length === 0;
  const direct = !dns.proxied && dns.edge === undefined;
  return [
    {
      policyId: "mail-server-dedicated",
      title: "Mail server has a server of its own",
      severity: "critical",
      passed: alone,
      message: alone
        ? "Only the mail server runs on this server. mailcow's installer runs as root there, and three of its containers (netfilter, dockerapi and ofelia) can control the whole server, so keep everything else off it."
        : `The mail server isn't alone on its server: ${beside.join("; ")}. Three of mailcow's containers can control the whole server; give it a server of its own.`,
      resource: "mailServer",
    },
    {
      policyId: "mail-server-dns-direct",
      title: "Mail server's DNS records lead straight to it",
      severity: "high",
      passed: direct,
      message: direct
        ? "The mail server's records aren't proxied, so mail reaches it; its address is public."
        : "The mail server's records go through a web proxy, which carries no mail; set dns.proxied to false and remove dns.edge.",
      resource: "dns",
    },
  ];
}
