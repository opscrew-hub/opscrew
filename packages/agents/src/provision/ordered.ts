/**
 * The two plans of a server OpsCrew orders in a declared provider location (OVHcloud VPS, ADR 0029,
 * 080 design 6): the first orders it, and the second, once its OS image id is known, rebuilds it
 * with the admin SSH key.
 */
import type { ApprovalRecord } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { ordersInLocation } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { adoptsServers, readCreatedServer, stringOutput } from "../shared";
import {
  createdTarget,
  ORDERED_VARIABLES,
  recordOrderedAdminKey,
  resolveOrderedServerImage,
} from "./created";
import { type PlanAndApplyOptions, type PlanAndApplyResult, planAndApply } from "./plan-apply";
import { currentOutputs } from "./steps";
import type { LaterPlan, ProvisionServices } from "./types";

/** True for a server OpsCrew orders with two plans. */
export function ordersServer(plan: Pick<DeployPlan, "target">): boolean {
  const created = createdTarget(plan);
  return (
    created !== undefined && ordersInLocation(created.provider) && !adoptsServers(created.provider)
  );
}

/** What a `--plan-only` run that shows the first of the two plans says of the second. */
export function orderedServerFollows(): LaterPlan & { plan: string } {
  return {
    plan: "the infrastructure plan that installs the new server with your SSH key",
    why: "A second infrastructure plan, which installs the ordered server again with your admin SSH key, follows once the order is applied, because OpsCrew can read its system image's id only then: applying the order shows it and asks for its approval separately.",
  };
}

async function resolveImage(
  deps: PhaseDeps,
  plan: DeployPlan,
  outputs: Readonly<Record<string, unknown>>,
  services: Pick<ProvisionServices, "provider">,
): Promise<string> {
  const resolve = services.provider?.resolveServerImageId;
  return resolveOrderedServerImage(deps, {
    plan,
    outputs,
    ...(resolve !== undefined ? { connector: { resolveServerImageId: resolve } } : {}),
  });
}

/**
 * Before the main plan: when an earlier run ordered the server and stopped before its image id was
 * saved for it, the id is resolved now, so the main plan becomes the rebuild plan (with the image
 * and the key) and passes the policies.
 */
export async function resolveEarlierOrder(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    /** The infrastructure state's outputs before this run. */
    outputs: Readonly<Record<string, unknown>> | undefined;
    services: Pick<ProvisionServices, "provider">;
  },
): Promise<void> {
  const { plan, outputs } = input;
  if (!ordersServer(plan) || outputs === undefined) return;
  const serverId = stringOutput(outputs, "server_id");
  if (serverId === undefined) return;
  const record = await readCreatedServer(deps.paths);
  if (record !== undefined && (record.imageId === undefined || record.imageServerId !== serverId)) {
    await resolveImage(deps, plan, outputs, input.services);
  }
}

/**
 * After the main plan: resolves the image of a server just ordered and applies the second plan,
 * approved by its hash, that rebuilds it with the admin key. Returns the outcome whose outputs hold
 * the server now (`applied` when there was nothing to rebuild).
 */
export async function rebuildOrdered(
  deps: PhaseDeps,
  input: {
    applied: PlanAndApplyResult;
    /** The main plan's call, which the second repeats without its own hooks. */
    main: Pick<
      PlanAndApplyOptions,
      | "engine"
      | "dir"
      | "env"
      | "deployPlan"
      | "files"
      | "command"
      | "phase"
      | "firewalls"
      | "providerBackups"
      | "servers"
    >;
    services: Pick<ProvisionServices, "provider">;
    /** The main plan was a saved one (`--approve`), which may carry an earlier admin key. */
    saved: boolean;
    record: (approval: ApprovalRecord) => Promise<void>;
  },
): Promise<PlanAndApplyResult> {
  const { applied, main } = input;
  const { deployPlan: plan, env } = main;
  if (!ordersServer(plan)) return applied;
  const outputs = await currentOutputs(applied, main.engine, main.dir, env);
  const serverId = stringOutput(outputs, "server_id");
  if (serverId === undefined) return applied;
  const server = await readCreatedServer(deps.paths);
  if (server?.imageId === undefined || server.imageServerId !== serverId) {
    env[ORDERED_VARIABLES.imageId] = await resolveImage(deps, plan, outputs, input.services);
    const rebuilt = await planAndApply(deps, {
      ...main,
      approvalNotes: () => [
        "Rebuilds the newly ordered VPS with your admin SSH key (plan 2 of 2).",
      ],
      afterApply: async (_saved, approval) => {
        if (approval !== undefined) await input.record(approval);
      },
    });
    const adminKey = env[ORDERED_VARIABLES.adminKey];
    if (rebuilt.applied && adminKey !== undefined) {
      await recordOrderedAdminKey(deps, serverId, adminKey);
    }
    return rebuilt;
  }
  if (server.adminKeyFingerprint === undefined && !input.saved) {
    // A resumed order and a run that stopped before the key was recorded: a fresh plan without
    // changes proves the state has this key already.
    const adminKey = env[ORDERED_VARIABLES.adminKey];
    if (adminKey !== undefined) await recordOrderedAdminKey(deps, serverId, adminKey);
  }
  return applied;
}
