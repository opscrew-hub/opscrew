/**
 * The records an app has in DNS that OpsCrew doesn't write (`dns.provider: none`, #607): no plan
 * of OpsCrew's takes them away, so the approval that ends what they point at names them.
 */
import { listText } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { proxyingEdge, rootMainFile } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { edgeHostnames } from "../dnssrv/edge";
import { servedDomain } from "../dnssrv/left";
import { committedFile, deployedEdge } from "./dnssrv-edge";

/**
 * What an approval says of the names in the user's own DNS that the infrastructure served and the
 * plan doesn't any more, or with `teardown` of all of them: change or delete them before it.
 * Undefined with none, and when OpsCrew writes the DNS they are in.
 */
export async function ownDnsNote(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
  { teardown }: { teardown?: boolean },
): Promise<string | undefined> {
  const domain = servedDomain(plan);
  if (domain === undefined) return undefined;
  const file = rootMainFile(plan);
  const main = (await committedFile(deps, file)) ?? "";
  if (/module "dns" \{|output "edge_cname_target"/.test(main)) return undefined;
  const edge = await deployedEdge(deps, plan);
  if (edge === undefined ? plan.dns.provider !== "none" : !/manage_dns\s+= false/.test(main)) {
    return undefined;
  }
  const values = await committedFile(deps, file.replace(/main\.tf$/, "terraform.tfvars.json"));
  const served = [domain, ...(/"www": true/.test(values ?? "") ? [`www.${domain}`] : [])];
  // Without an edge before, the names stay at the server, or move behind the edge that is new.
  const kept = teardown !== true && (edge === undefined || proxyingEdge(plan) === edge);
  const stay = kept ? edgeHostnames(plan) : [];
  const names = served.filter((name) => !stay.includes(name));
  if (names.length === 0) return undefined;
  const at = edge === undefined ? "the server" : edgeProvider(edge).displayName;
  const one = names.length === 1;
  const which = listText(names);
  return teardown === true
    ? `OpsCrew doesn't write the DNS of ${domain}. If at your DNS provider ${which} still ${one ? "points" : "point"} at ${at}, change or delete ${one ? "that record" : "those records"} before you confirm: the teardown deletes what ${one ? "it leads" : "they lead"} to.`
    : `OpsCrew doesn't write the DNS of ${domain}. If at your DNS provider ${which} still ${one ? "points" : "point"} at ${at}, change or delete ${one ? "that record" : "those records"} before you approve this: the app is no longer served there afterwards.`;
}
