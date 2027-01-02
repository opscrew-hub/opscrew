/** What a cluster needs to know of a database besides its entry in the catalog (feature 125). */
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import type { SnapshotPart } from "../../workflow/snapshots";

/** A row of `KUBERNETES_DATABASES`. What it runs is sh in the database's own image unless it says otherwise. */
export interface KubernetesDatabase {
  /** What its container runs, and the one of a server beside it, with its data in `folder`. */
  command: (o: {
    plan: DeployPlan;
    service: PlanService;
    folder: string;
    /** For the one of a server beside the app's, which no setup runs for. */
    alone?: boolean;
  }) => readonly string[];
  /** The user and group it runs as. They own its files, so a later image must keep them. */
  user: { runAsUser: number; runAsGroup: number };
  /** The folder of its data in the volume, which it makes itself and so owns. */
  dataFolder: string;
  /** What its containers have in their environment besides the catalog's. */
  environment: (dataFolder: string) => Record<string, string>;
  /** The folders it writes to besides its data. The rest of its disk is read-only. */
  writable: readonly string[];
  /** Exits 0 once it answers, asked over the Pod's own network, as the setup does. */
  ready: readonly string[];
  /** How long a clean stop may take before Kubernetes kills it. */
  stopGraceSeconds: number;
  /** The only processor its image is built for, when it isn't built for both. */
  onlyOn?: (service: PlanService) => "amd64" | undefined;
  /** Whether it calls itself by its Service's name, which its own Pod then finds without DNS. */
  callsItself?: (service: PlanService) => boolean;
  /** The memory one client of it takes. */
  clientMemoryMb: number;
  /** The memory a load takes beside the server's own. */
  loadMemoryMb: (service: PlanService) => number;
  /** Sets its clients' login from its Secret's variables. */
  login: () => string;
  /**
   * What the Job of `opscrew rotate` runs: the passwords of `variables` changed in the database at
   * `host`, from `FROM_<variable>` to `TO_<variable>` of its environment, of which it sends
   * `SET_<variable>`, the {@link stored} form. It changes nothing when the new ones already work, and
   * can go on from wherever it stopped. The Pods' network isn't encrypted, so it sends no password as
   * it is, unless the app's own logins do so too.
   */
  passwords: (host: string, variables: readonly string[]) => string;
  /**
   * What the database takes in a password's place, made on the user's computer: what it keeps of it, or
   * the password itself where the script encrypts its connection.
   */
  stored: (password: string) => string;
  /** Its logins send the password as it is, the app's own too. */
  loginsInClear?: true;
  /** Prints, with {@link login}, how many KiB the app's data at `host` takes. */
  size: (host: string) => string;
  /** Puts the copy `file` of `part` in place of the app's data at `host`. */
  load: (part: SnapshotPart, host: string, file: string) => string;
  /** Prints how many tables or collections the app has at `host`; none for a store without them. */
  count?: (part: SnapshotPart, host: string) => string;
  /** How a restore swaps its data. */
  restore: DatabaseSwap;
}

/**
 * How a restore keeps a database's data from before until the snapshot's is whole. Each is sh with the
 * database's login set, against the server at `host`, a shell word.
 */
export interface DatabaseSwap {
  /** What the data from before and the snapshot's need room in together. */
  needs: "volume" | "memory";
  /** Whether setting the data aside copies it, so that there must be room for as much again. */
  copies: boolean;
  /** Passes once the server takes logins. */
  answers: (host: string) => string;
  /**
   * Prints, in KiB, what is free of what {@link needs} names and what the app's data takes:
   * `<free> <used>`. `volumeKb` is the volume's size, for a server that can't ask for its disk.
   */
  room: (host: string, volumeKb: number) => string;
  /** Prints the name of any data a restore set aside, one on a line. */
  left: (host: string) => string;
  /** Sets the app's data aside as `name`. Cut halfway, the app's own is still in its place. */
  aside: (host: string, name: string) => string;
  /** Puts the data that is aside as `name` back over whatever is in its place; nothing when none is. */
  back: (host: string, name: string) => string;
  /** Deletes the data that is aside as `name`; nothing when none is. */
  done: (host: string, name: string) => string;
  /** What the user runs in the database's own container to save data that is aside, and to delete it. */
  byHand: (name: string) => { save: string; drop: string };
}

/** What the name of data that is set aside starts with. */
export const SET_ASIDE = "opscrew_before_";

/** The end of the name of what says that a copy set aside is whole. */
export const WHOLE = "_whole";
