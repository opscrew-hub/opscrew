import type { ManagedCloudConnector } from "@opscrew/contracts";
import { errorText } from "@opscrew/core";
import type { PhaseDeps } from "../context";

/** What the plan of a Compute Engine server does about its public address. */
export interface ServerAddress {
  /** The address it has now, which this plan reserves so that it keeps it. */
  present?: string;
  /** Why the plan leaves the address as it is, when it can't reserve it. */
  unknown?: string;
}

/**
 * Google Cloud lends a server an address until it stops; one from OpsCrew 0.2.17 or older has such
 * an address. Reserving that same address keeps it, so it is read from Google Cloud itself: the
 * last apply's may have changed since. Empty when there is nothing to look up: no server yet, or
 * its address is reserved.
 */
export async function serverAddress(
  deps: Pick<PhaseDeps, "redactor">,
  connector: Pick<ManagedCloudConnector, "readStatus">,
  input: {
    app: { appName: string; environment: string; region: string; compute: string };
    /** The addresses the state holds. */
    held: readonly string[];
    again: string;
  },
): Promise<ServerAddress> {
  const { app, held, again } = input;
  if (app.compute !== "compute-engine") return {};
  if (!held.includes("google_compute_instance.app")) return {};
  if (held.includes("google_compute_address.app")) return {};
  let found = "";
  try {
    const { compute } = await connector.readStatus({
      appName: app.appName,
      environment: app.environment,
      region: app.region,
      computeKind: app.compute,
    });
    if (compute.address !== undefined) return { present: compute.address };
    found = `the server's state there is ${compute.status}`;
  } catch (error) {
    found = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
  }
  return {
    unknown: `Google Cloud named no public address of the app's server (${found}), so this plan leaves its address as it is, and another one can take its place whenever the server stops and starts. Once the server runs, run \`${again}\`: it reserves the address the server has then.`,
  };
}
