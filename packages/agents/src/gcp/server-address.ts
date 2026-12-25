import { join } from "node:path";
import type { ManagedCloudConnector } from "@opscrew/contracts";
import { errorText, readTextIfExists } from "@opscrew/core";
import type { PhaseDeps } from "../context";

/** What the plan of a Compute Engine server does about its public address. */
export interface ServerAddress {
  /** The address it has now, which this plan reserves so that it keeps it. */
  present?: string;
  /** The user's own reservation that it is, by name: the plan uses it and never deletes it. */
  reservedAs?: string;
  /** Why the plan leaves the address as it is, when it can't reserve it. */
  unknown?: string;
}

/**
 * Google Cloud lends a server an address until it stops; one from OpsCrew 0.2.17 or older has such
 * an address. Reserving that same address keeps it, so it is read from Google Cloud itself: the
 * last apply's may have changed since. One that the user reserved is used as it is. Empty when there
 * is nothing to look up: no server yet, or its address is reserved.
 */
export async function serverAddress(
  deps: Pick<PhaseDeps, "redactor">,
  connector: Pick<ManagedCloudConnector, "readStatus">,
  input: {
    app: { appName: string; environment: string; region: string; compute: string };
    /** The addresses the state holds. */
    held: readonly string[];
    /** The user's reservation that the infrastructure's files name already. */
    reservedAs: string | undefined;
    again: string;
  },
): Promise<ServerAddress> {
  const { app, held, again } = input;
  if (app.compute !== "compute-engine") return {};
  if (!held.includes("google_compute_instance.app")) return {};
  if (held.includes("google_compute_address.app")) return {};
  let found = "";
  // Whether Google Cloud said what the server has now.
  let answered = false;
  let addressless = false;
  try {
    const { compute } = await connector.readStatus({
      appName: app.appName,
      environment: app.environment,
      region: app.region,
      computeKind: app.compute,
      ...(input.reservedAs === undefined ? {} : { reservedAs: input.reservedAs }),
    });
    if (typeof compute.addressReservedAs === "string") {
      return { reservedAs: compute.addressReservedAs };
    }
    if (compute.address !== undefined && compute.addressReservedAs === false) {
      return { present: compute.address };
    }
    addressless = compute.address === undefined && !compute.status.startsWith("HTTP ");
    // A server that isn't found says nothing of the reservation; the list of them may.
    answered =
      addressless || (compute.address === undefined && compute.addressReservedAs === false);
    found =
      compute.address === undefined
        ? `the server's state there is ${compute.status}`
        : "it didn't list the project's reserved addresses";
  } catch (error) {
    found = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
  }
  // The files may name a reservation that the user has deleted since, and no plan works with that.
  if (input.reservedAs !== undefined && !answered) return { reservedAs: input.reservedAs };
  if (addressless) {
    return {
      unknown: `Google Cloud answered that the app's server has no public address now (${found}), so this plan leaves its address as it is, and the server can get another one when it next starts. Once it has one, run \`${again}\`: it reserves the address the server has then.`,
    };
  }
  return {
    unknown: `Google Cloud didn't say which public address the app's server has and whether it is reserved (${found}), so this plan leaves its address as it is, and another one can take its place whenever the server stops and starts. Once the server runs, run \`${again}\`: it reserves the address the server has then.`,
  };
}

/** The user's own reservation that the infrastructure's files in `infraDir` name, if they do. */
export async function reservedByUser(infraDir: string): Promise<string | undefined> {
  const text = (await readTextIfExists(join(infraDir, "compute.tf"))) ?? "";
  return /^data "google_compute_address" "app" \{\s+name\s+= "([a-z][-a-z0-9]*)"$/m.exec(text)?.[1];
}
