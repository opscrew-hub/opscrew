/**
 * Shared helpers for server-wide add-ons (self-hosted Gitea and self-hosted Headscale): saving
 * host plans, opening the server shell, and enforcing ADR 0035's exclusive-server guard.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { HostPlan } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, writeFileAtomic } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { refusedBeforeChange } from "../previews/host";
import { type OtherAppsServices, requireNoOtherApps } from "../shares/guard";
import { deployUserShell } from "./status";

/** Injectable collaborators shared by server-wide add-on commands (fakes in tests). */
export interface ServerAddonServices {
  /** Remote shell on the app's server (default: SSH via `deployUserShell`). */
  remote?: RemoteExec;
  /** Shared-server other-apps inspection collaborator (tests). */
  otherApps?: OtherAppsServices;
}

/** Saves a host plan JSON under `.opscrew/plans/host-<hash>.json` so CLI/MCP can reference it. */
export async function saveAddonHostPlan(
  deps: PhaseDeps,
  plan: HostPlan,
  hash: string,
): Promise<void> {
  await mkdir(deps.paths.files.plansDir, { recursive: true });
  await writeFileAtomic(
    join(deps.paths.files.plansDir, `host-${hash}.json`),
    `${canonicalJson(plan)}\n`,
  );
}

/** Resolves the server shell (`services.remote` in tests, real SSH in production). */
export async function addonServerShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  services?: ServerAddonServices,
): Promise<RemoteExec> {
  if (services?.remote !== undefined) return services.remote;
  return deployUserShell(deps, plan, {});
}

/** ADR 0035 shared-server guard: refuses running or removing a server-wide add-on on a shared server. */
export async function requireExclusiveServerAddon(
  deps: PhaseDeps,
  plan: DeployPlan,
  flag: string,
  command: string,
  addon: { label: string; noun: string; actionText: string },
  options: { skipOtherAppsCheck?: boolean; services?: ServerAddonServices },
): Promise<void> {
  const first = plan.target.provider === "own" ? plan.target.shares?.app : undefined;
  if (first !== undefined) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `This app shares the server OpsCrew created for "${first}", and ${addon.label} is a server-wide ${addon.noun} owned by "${first}".`,
      `Manage ${addon.label} from "${first}"'s repository, or move this app to its own server with \`opscrew retarget${flag}\`.`,
    );
  }
  await requireNoOtherApps(deps, plan, addon.actionText, command, {
    ...(options.skipOtherAppsCheck === undefined ? {} : { skip: options.skipOtherAppsCheck }),
    ...(options.services?.otherApps === undefined ? {} : { services: options.services.otherApps }),
  });
}
