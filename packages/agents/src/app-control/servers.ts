/**
 * Server shell resolution, run-id generation and timestamp helpers for `opscrew start`, `stop`
 * and `restart` (feature 079, T7903).
 */
import { randomBytes } from "node:crypto";
import { AppControlRunIdSchema, localExec } from "@opscrew/connector-ssh-host";
import type { Clock, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { computer, findShell, type LocalhostServices } from "../localhost/services";
import type { PortainerServices, ProvisionServices } from "../provision/types";
import { serverShell } from "../status/servers";

/** Injectable services for {@link controlApp}. */
export interface AppControlServices {
  /** Override per-server `RemoteExec` (keyed by server name or host in tests). */
  remote?: ProvisionServices["remote"];
  /** Override `localhost` computer helpers in tests. */
  localhost?: LocalhostServices;
  /** Override GitHub client for the running-deploy check in tests. */
  github?: import("../snapshot/types").SnapshotServices["github"];
  /** Override other-apps inspection in tests. */
  otherApps?: import("../shares/guard").OtherAppsServices;
  /** The engine that reads a cloud's outputs (default: OpenTofu or Terraform on this computer). */
  engine?: ProvisionServices["engine"];
  /** Override Portainer client factory in tests. */
  portainer?: { client?: PortainerServices["client"] };
  /** Override 12-char lowercase hex generator for local run ids in tests. */
  randomHex?: () => string;
  /** Override sleep for health / Portainer polling in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Override monotonic clock for polling in tests. */
  now?: () => number;
}

/**
 * Returns a Docker-capable `RemoteExec` for `serverName` on `plan`:
 * - `localhost`: runs through `localExec` (or `services.remote` in tests);
 * - cloud server / `own` / `home`: runs through `serverShell(...).docker` (which automatically
 *   wraps commands with `sudo -n` when the own server's login requires sudo for Docker).
 */
export async function appControlDockerShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  serverName: string,
  services: AppControlServices = {},
): Promise<RemoteExec> {
  if (plan.target.provider === "localhost") {
    if (services.remote !== undefined) {
      return services.remote("localhost");
    }
    const comp = computer(deps, services.localhost);
    const shell = await findShell(comp);
    if (shell === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "OpsCrew could not find a POSIX shell on this computer to talk to Docker. Nothing was changed.",
        { hint: "Install Git for Windows (which includes bash) or ensure sh is on PATH." },
      );
    }
    return localExec({
      runner: deps.runner,
      shell,
      env: deps.env,
      homeDir: deps.paths.homeDir,
    });
  }

  const { docker } = await serverShell(
    deps,
    plan,
    serverName,
    services.remote === undefined ? {} : { remote: services.remote },
  );
  return docker;
}

/**
 * Generates the run id stored in `.stopped` and audit entries (FR-7912, design 6):
 * - in GitHub Actions (`OPSCREW_ACTIONS_RUN` set): `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>`;
 * - otherwise: `local-<12 lowercase hex>`.
 */
export function makeAppControlRunId(
  env: NodeJS.ProcessEnv,
  randomHex: () => string = () => randomBytes(6).toString("hex"),
): string {
  if (env.OPSCREW_ACTIONS_RUN && env.GITHUB_RUN_ID) {
    const candidate = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT || "1"}`;
    const parsed = AppControlRunIdSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  const hex = randomHex()
    .replace(/[^0-9a-f]/gi, "")
    .toLowerCase()
    .slice(0, 12)
    .padEnd(12, "0");
  return `local-${hex}`;
}

/** UTC ISO-8601 timestamp to the second (`YYYY-MM-DDTHH:MM:SSZ`) from `clock`. */
export function utcSecondNow(clock: Clock): string {
  return `${clock.now().toISOString().slice(0, 19)}Z`;
}
