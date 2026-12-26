/**
 * Read-only lookup of other OpsCrew apps on the server before migrating a Docker game to bare-metal
 * LinuxGSM (issue #632 item 4, FR-9212 `shared-native-destination`).
 */
import { inspectHost, otherActiveApps } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { type OtherAppsServices, otherAppsOnServer } from "../shares/guard";
import { deployShell } from "../status/certificates";
import { MIGRATE_COMMAND, refused } from "./texts";

export interface ReadOtherAppsForMigrationOptions {
  readonly remote?: RemoteExec | undefined;
  readonly rootImage?: string | undefined;
  readonly services?: OtherAppsServices | undefined;
}

/**
 * Reads the names of any other active (or unreadable-record) OpsCrew apps on the server hosting
 * `plan`, failing closed when the server cannot be inspected.
 *
 * - On a cloud VPS OpsCrew created (`isCloudTarget`), reuses {@link otherAppsOnServer} (SSH as
 *   `deploy`, root through Docker).
 * - On a standalone user-owned Linux server (`target.provider: "own"` without `target.shares`),
 *   runs read-only `inspectHost` over SSH and reads `facts.apps`.
 * - Returns `[]` for targets `evaluatePlanRefusals` already handles (e.g. `target.shares` or
 *   unsupported targets).
 */
export async function readOtherAppsForMigration(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ReadOtherAppsForMigrationOptions = {},
): Promise<readonly string[]> {
  if (isCloudTarget(plan.target)) {
    const found = await otherAppsOnServer(deps, plan, {
      ...(options.services !== undefined ? { services: options.services } : {}),
    });
    if (!found.reached) {
      throw refused(
        `OpsCrew could not inspect the server for other OpsCrew apps (${found.reason}), so it cannot confirm this server has no other apps before migrating "${plan.app.name}" to bare-metal LinuxGSM.`,
        `Run \`${MIGRATE_COMMAND}\` from the computer that provisioned this server (with SSH access), then try again.`,
      );
    }
    const others = new Set<string>();
    for (const record of found.apps) {
      if (record.state === "active" && record.app !== plan.app.name) {
        others.add(record.app);
      }
    }
    for (const name of found.unreadable) {
      if (name !== plan.app.name) others.add(name);
    }
    return [...others].sort();
  }

  if (plan.target.provider === "own" && plan.target.shares === undefined) {
    const inspect = options.services?.inspect ?? inspectHost;
    const remote =
      options.remote ??
      (await deployShell(deps, plan, {
        ...(options.services?.remote !== undefined ? { remote: options.services.remote } : {}),
      }));
    if (remote === undefined) {
      throw refused(
        `OpsCrew could not connect to the server over SSH to check for other OpsCrew apps before migrating "${plan.app.name}" to bare-metal LinuxGSM.`,
        `Run \`${MIGRATE_COMMAND}\` from a computer with SSH access to the server, then try again.`,
      );
    }
    let facts: Awaited<ReturnType<typeof inspect>>;
    try {
      facts = await inspect(remote, {
        rootImage: options.rootImage ?? IMAGES.caddy.ref,
      });
    } catch {
      throw refused(
        `OpsCrew could not inspect the server for other OpsCrew apps before migrating "${plan.app.name}" to bare-metal LinuxGSM.`,
        `Check SSH connectivity and permissions on the server, then run \`${MIGRATE_COMMAND}\` again.`,
      );
    }
    const others = new Set<string>();
    for (const record of otherActiveApps(facts.apps, plan.app.name)) {
      others.add(record.app);
    }
    for (const app of facts.apps) {
      if (app.record === null && app.name !== plan.app.name) {
        others.add(app.name);
      }
    }
    return [...others].sort();
  }

  return [];
}
