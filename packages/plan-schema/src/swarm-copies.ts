/**
 * `app.replicas` and `target.overlayEncrypted` (feature 113): fixed copies of the web process on a
 * Docker Swarm, and encryption of the networks between its nodes. Both mean something only on a
 * Swarm, and several copies only when no copy keeps something the others can't see.
 */
import type { z } from "zod";
import { type StorageVolume, storageVolumesOf } from "./storage-volumes";

/** What the rules of `app.replicas` and `target.overlayEncrypted` read of a plan. */
export interface SwarmCopiesPlanFields {
  readonly app: {
    readonly replicas?: number | undefined;
    readonly single?: true | undefined;
    readonly healthCheck?: unknown;
    readonly publicPorts?:
      | readonly { readonly publishMode?: "host" | "ingress" | undefined }[]
      | undefined;
  };
  readonly target: {
    readonly provider: string;
    readonly swarm?: true | undefined;
    readonly overlayEncrypted?: true | undefined;
  };
  readonly deploy: { readonly strategy: string };
  readonly storage?:
    | {
        readonly sqlite?: unknown;
        readonly files?: unknown;
        readonly volumes?: readonly StorageVolume[] | undefined;
      }
    | undefined;
  readonly gameServer?: unknown;
}

/** The plan's rules for a Swarm's web copies and network encryption. */
export function checkSwarmCopies(plan: SwarmCopiesPlanFields, ctx: z.RefinementCtx): void {
  const issue = (path: string[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  if (plan.target.swarm !== true) {
    if (plan.target.overlayEncrypted !== undefined) {
      issue(
        ["target", "overlayEncrypted"],
        "is only for a Docker Swarm (target.swarm): it encrypts the traffic between a Swarm's nodes; remove it",
      );
    }
    if (plan.app.replicas !== undefined) {
      issue(
        ["app", "replicas"],
        "is only for a Docker Swarm (target.swarm); remove it, or on servers run more copies with app.servers",
      );
    }
    return;
  }
  if ((plan.app.replicas ?? 1) <= 1) return;
  const blockers: [present: boolean, why: string, fix?: string][] = [
    [
      plan.storage?.sqlite !== undefined,
      "the app keeps its data in SQLite (storage.sqlite), which two copies must never write at once",
      "move the data to a database service such as PostgreSQL",
    ],
    [
      plan.storage?.files !== undefined,
      "the app keeps files in a local folder (storage.files), which copies on other nodes can't see",
      "keep the files in object storage",
    ],
    [
      storageVolumesOf(plan).length > 0,
      "the app has local volumes (storage.volumes), which copies on other nodes can't see",
      "keep their files in object storage",
    ],
    [plan.app.single === true, "app.single says the web process must never run twice"],
    [plan.gameServer !== undefined, "a game server (gameServer) is one process with its own world"],
    [
      plan.gameServer === undefined && plan.app.healthCheck !== undefined,
      "the app has no web process (app.healthCheck), so there are no requests to spread over copies",
    ],
    [
      plan.gameServer === undefined &&
        (plan.app.publicPorts ?? []).some((entry) => (entry.publishMode ?? "host") === "host"),
      'the app opens public ports in "host" mode (app.publicPorts), and two copies can\'t bind the same host port on one node',
      'set publishMode to "ingress" on every app.publicPorts entry (if real client source IPs are not needed)',
    ],
  ];
  const present = blockers.filter(([applies]) => applies);
  // Most of the above ask for a recreate themselves, so it is named only when it stands alone.
  if (present.length === 0 && plan.deploy.strategy === "recreate") {
    present.push([
      true,
      'deploy.strategy "recreate" stops the old version before the new one starts, for an app that must not run twice',
      'set deploy.strategy to "rolling"',
    ]);
  }
  for (const [, why, fix] of present) {
    issue(
      ["app", "replicas"],
      `can't be more than 1: ${why}; ${fix === undefined ? "" : `${fix}, or `}remove app.replicas`,
    );
  }
}
