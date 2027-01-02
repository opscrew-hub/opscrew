/** The public shapes of `opscrew snapshot`, `snapshot list` and `snapshot delete` (feature 024). */
import type { GitHubClient } from "@opscrew/connector-github";
import type { ServerSnapshotApi } from "@opscrew/contracts";
import type { CloudProvider } from "@opscrew/plan-schema";
import type { LocalhostServices } from "../localhost/services";
import type { KubernetesServices } from "../provision/kubernetes-client";
import type { PortainerServices, ProvisionServices } from "../provision/types";

/**
 * Collaborators that talk to the outside world. Each defaults to the real implementation built
 * from `PhaseDeps`; tests replace them with fakes.
 */
export interface SnapshotServices {
  /**
   * The deploy workflow's runs, and the deploy branch's files for a restore that clears a stuck
   * rollback's mark on Portainer (without `fileText` the branch counts as unreadable); default: a
   * client with the user's token; `null` means no token.
   */
  github?:
    | (Pick<GitHubClient, "listWorkflowRuns"> & Partial<Pick<GitHubClient, "fileText">>)
    | null;
  /** A server's shell, given its address (default: ssh with the login `opscrew logs` uses). */
  remote?: ProvisionServices["remote"];
  /** The registered host adapter used only for a separately approved replacement database fence. */
  serverHost?: Pick<NonNullable<ProvisionServices["serverHost"]>, "apply">;
  /** This computer (`target.provider: localhost`). */
  localhost?: LocalhostServices;
  /** The wait between two looks at a cloud (default: the real one). */
  sleep?: (ms: number) => Promise<void>;
  /** The engine that reads a cloud's outputs (default: OpenTofu or Terraform on this computer). */
  engine?: ProvisionServices["engine"];
  /** The user's Portainer: its client (default: pinned to the confirmed certificate). */
  portainer?: PortainerServices;
  /** The user's cluster: its client (default: the kubeconfig's). */
  kubernetes?: KubernetesServices;
  /**
   * A provider's whole-server snapshots (default: its connector with its token); `undefined` when
   * no token is set.
   */
  serverSnapshots?: (provider: CloudProvider) => ServerSnapshotApi | undefined;
}

/**
 * How a snapshot was taken: by hand, before a release (019's), on the schedule, or a provider's
 * snapshot of the whole server. `unknown`: its record is encrypted, and no key was given.
 */
export type SnapshotKind = "manual" | "release" | "scheduled" | "server" | "unknown";

/** One service's part of a data snapshot. */
export interface SnapshotService {
  /** The service's name, or `sqlite` for the app's SQLite volume. */
  name: string;
  /** Its kind (`postgres`, `kafka`, `sqlite`…). */
  kind: string;
  /** The server that holds its part: `app` or an extra server's name (absent elsewhere). */
  server?: string;
  /**
   * `copied`, with its file's size in bytes when known; `skipped`: left out (`--skip`, a stop-only
   * service not named, or nothing to copy); `failed`: its copy failed (Portainer's schedule).
   */
  state: "copied" | "skipped" | "failed";
  size?: number;
  /**
   * The generation of the service's values its copy was taken under, as the rotation record
   * counts them (feature 025), when above its first.
   */
  generation?: number;
}

/** One snapshot, as `opscrew snapshot list` shows it, the same in `--json`. */
export interface SnapshotEntry {
  /** Its id: the UTC time (`20261106T190000Z`), a release's digest, or the provider's id. */
  id: string;
  kind: SnapshotKind;
  /** When it was taken (ISO). */
  taken: string;
  /** The version that ran (`sha256:<hex>`); empty when unknown, and for a whole server. */
  version: string;
  /** Its size in bytes: the files' sizes added up, or the provider's billed size. */
  size?: number;
  /** The services it holds; none for a whole server. */
  services: SnapshotService[];
  /** Where it is, in words: `on the app's server`, `in your Portainer`, `at Hetzner`… */
  where: string;
  /** True when every part has its off-server copy (`offsite.done`). */
  offsite: boolean;
  /** True when no machine holds it: `where` is the place the off-server copies go to. */
  onlyCopy?: true;
  /** A whole-server snapshot's provider and server. */
  server?: { provider: CloudProvider; id: string; name: string };
}

export interface TakeSnapshotOptions {
  /** `--skip <service>`: services left out of the snapshot. */
  skip?: readonly string[];
  services?: SnapshotServices;
}

/** A snapshot `opscrew snapshot` took. */
export interface TakenSnapshot {
  id: string;
  /** Where it is, in words. */
  where: string;
  /** Each service's part, copied or left out. */
  services: SnapshotService[];
  /** What comes next, for one a cloud keeps. */
  next?: string;
}

export interface SnapshotCommandOptions {
  services?: SnapshotServices;
}

/** A snapshot `opscrew snapshot delete` removed, or found already gone. */
export interface DeletedSnapshot {
  id: string;
  where: string;
  outcome: "deleted" | "already gone";
}

/**
 * What `opscrew restore --drill` asks (029 plan.md 19.): a drill of the snapshot `id` (the latest
 * when absent) or with `remove` the removal of a kept copy.
 */
export interface DrillRequest {
  /** The snapshot's id; the latest complete one when absent. */
  id?: string;
  /** `--only <service>`: the one part the copy restores; every one by default. */
  only?: string;
  /** `--keep`: the copy stays for inspection until `--drill --remove`. */
  keep?: boolean;
  /** `--allow-other-version`: the copy runs today's version when the snapshot's is gone. */
  allowOtherVersion?: boolean;
  /** `--drill --remove`: the removal of a kept copy, alone. */
  remove?: boolean;
}

/** `opscrew restore --drill`'s options. */
export interface DrillSnapshotOptions extends Omit<DrillRequest, "id"> {
  /**
   * Called before a drill makes a database server at a cloud: `signal` then stops the drill, which
   * removes the server first; `release` ends that. Without it, a stopped run leaves the server.
   */
  stop?: () => { readonly signal: AbortSignal; readonly release: () => void };
  /** The user's age key, for the encrypted snapshots of a Kubernetes cluster. It stays here. */
  identity?: string;
  services?: SnapshotServices;
}

/** How a drill by hand ended, the same in `--json`. */
export interface DrillReport {
  /** The snapshot drilled, once chosen. */
  id?: string;
  /** Where, in words: `on the app's server`, `on this computer`. */
  where: string;
  /**
   * `healthy`, `unhealthy`, `not-restored`, `skipped` or `failed` (research R19, R29); `removed`
   * for a removal of a kept copy, and `none` when there was none.
   */
  outcome: "healthy" | "unhealthy" | "not-restored" | "skipped" | "failed" | "removed" | "none";
  /** The outcome in plain words, with what to do next. */
  summary: string;
  /** What this drill proves on its target (research R27's row). */
  proves: string;
  /** Each part restored, its file's size in bytes and seconds. */
  parts: { name: string; size: number; seconds: number }[];
  /** The app's health at the end and the seconds it took. */
  health?: { state: string; seconds: number };
  /** Each restored database's tables (collections for MongoDB), when read. */
  tables: { service: string; count?: number }[];
  /** What became of the copy. */
  removal?: "removed" | "kept" | "failed";
  /** A fixed word: why it was skipped or failed, or the part that did not restore. */
  reason?: string;
  /** With the reason `start`: the companion that did not start or get healthy on the copy (#617). */
  companion?: string;
  /** Restored services of the stop-only kinds: their data keeps production's logins. */
  ownLogins: string[];
}
