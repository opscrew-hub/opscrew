import type { ServerAdoptionApi } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { vpsConnector } from "../providers";
import { adoptedTarget } from "../provision/adopted";
import { stringOutput } from "../shared/engine";
import { credentialsMissing } from "../shared/errors";
import type { DriftedResource } from "./types";

/** The provider of `terraform_data`, which records the server OpsCrew adopted. */
const BUILTIN_PROVIDER = "terraform.io/builtin/terraform";

/**
 * How the server the user ordered and OpsCrew adopted (ADR 0029, D14) differs at its provider from
 * what the state's outputs hold (`server_id`), read only through the provider's listing: gone from
 * the account, no longer tagged for the app, or disabled. Each is drift of the record of the server
 * (`module.server.<serverResourceType>`). None, without reading anything, for any other plan, and
 * before the state holds the server.
 * @throws OpsCrewError `CREDENTIALS_MISSING` when the provider's credentials aren't set, so its
 * listing can't be read.
 */
export async function adoptionDrift(
  deps: Pick<PhaseDeps, "env" | "fetch" | "redactor" | "version">,
  plan: Pick<DeployPlan, "target" | "app">,
  outputs: () => Promise<Record<string, unknown> | undefined>,
  adoption: Pick<ServerAdoptionApi, "listAdoptable"> | undefined,
): Promise<DriftedResource[]> {
  const created = adoptedTarget(plan);
  if (created === undefined) return [];
  const id = stringOutput((await outputs()) ?? {}, "server_id");
  if (id === undefined) return [];
  const { displayName, serverNoun, terraform } = cloudProvider(created.provider);
  const api = adoption ?? vpsConnector(created.provider, deps).adoption;
  if (api === undefined) throw credentialsMissing(created.provider);
  const app = plan.app.name;
  const server = (await api.listAdoptable()).find((listed) => listed.id === id);
  const differences =
    server === undefined
      ? [
          `${displayName} lists no ${serverNoun} ${id} on your account: it was cancelled or moved outside OpsCrew.`,
        ]
      : [
          ...(server.claimedByApp === app
            ? []
            : [
                server.claimedByApp === undefined
                  ? `${displayName}'s ${serverNoun} ${id} is no longer tagged for ${app}.`
                  : `${displayName}'s ${serverNoun} ${id} is tagged for another OpsCrew app, ${server.claimedByApp}, not ${app}.`,
              ]),
          ...(server.disabled ? [`${displayName} lists ${serverNoun} ${id} as disabled.`] : []),
        ];
  if (differences.length === 0) return [];
  const resource = terraform.serverResourceType;
  const dot = resource.indexOf(".");
  return [
    {
      address: `module.server.${resource}`,
      type: resource.slice(0, dot),
      name: resource.slice(dot + 1),
      provider: BUILTIN_PROVIDER,
      action: "update",
      attributes: [],
      differences: differences.map((difference) => deps.redactor.redact(difference)),
    },
  ];
}
