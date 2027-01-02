import type { GitHubClient } from "@opscrew/connector-github";
import type {
  ComputeCatalog,
  CredentialCheck,
  Money,
  ServerSnapshotApi,
  VpsProviderId,
} from "@opscrew/contracts";
import type { EnginePreference } from "@opscrew/iac-engine";
import type {
  CloudProvider,
  DeployTarget,
  DesignOption,
  ManagedCloudProvider,
  Retarget,
  ServerlessProvider,
} from "@opscrew/plan-schema";
import type { DestroyPreview } from "../destroy";
import type { OwnServerAnswers } from "../interview/own-server";
import type { PortainerAnswers } from "../interview/portainer";
import type { ImageReads } from "../promote/types";
import type { GitHubApi, ProvisionServices } from "../provision";
import type { ServerSecretsServices } from "../provision/server-secrets";
import type { ServerAddress, SharesReference } from "../shared";
import type { LostProbe } from "./lost-check";
import type { CloudProbe } from "./managed-probe";

/** The GitHub calls a move needs: the deploy secrets plus running the deploy workflow. */
export interface RetargetGitHubApi
  extends GitHubApi,
    ImageReads,
    Pick<
      GitHubClient,
      | "deleteBranch"
      // The build of a promoted site, which a move deploys again.
      | "runArtifacts"
    > {
  /** Waits for the dispatched run `runId` to complete. */
  waitForWorkflowRun(
    owner: string,
    repo: string,
    options: {
      workflowFile: string;
      ref: string;
      runId: number;
      timeoutMs?: number;
      pollMs?: number;
      /** Called once when the run waits for a required reviewer, with the run's page. */
      onWaiting?: (htmlUrl: string) => Promise<void> | void;
    },
  ): Promise<{ id: number; conclusion: string | null; htmlUrl: string }>;
}

/**
 * Collaborators that talk to the outside world. Each defaults to the real implementation built
 * from `PhaseDeps`; tests replace them with fakes.
 */
export interface RetargetServices
  extends Pick<
      ProvisionServices,
      | "engine"
      | "cloudflare"
      | "tcpConnect"
      | "detectPublicIpv4"
      | "remote"
      | "askEnv"
      | "askEnvBatch"
      | "askStorageKey"
      | "askEncryptedKey"
      // The sides on the user's own server and in their Portainer.
      | "own"
      | "runnerGitHub"
      // The runner's host adapter on a server OpsCrew created (`runner: server`, #774).
      | "runnerHost"
      | "gitPlatform"
      | "portainer"
      // A site's move: OpsCrew's rules in the zone, and the Pages verification record's value.
      | "sharedCloudflare"
      | "askPagesVerification"
      // The private network's and the monitoring's host plans on servers OpsCrew created.
      | "serverHost"
      // The look for apps from other repositories on the server a move starts from.
      | "otherApps"
      // The firewalls a provider's connector applies (ADR 0029, D8).
      | "firewalls"
      // The object storage a server's design orders, in a move from a managed cloud (104).
      | "objectStorage"
      // OpsCrew Managed DNS (#187): the domain's records at the cutover.
      | "dnssrv"
      // A third-party edge or DNS provider (#607): its key's check, its zone and its origin server.
      | "edgeFetch"
      // The provider's load balancer a lost app server was behind (126).
      | "loadBalancers"
      // A lost app server's servers on demand, deleted from this computer (100, 105).
      | "serverPool"
    >,
    // The host adapter of the deploy secrets' store on a server (#774).
    Pick<ServerSecretsServices, "host" | "randomBytes"> {
  /** Credential checks per provider (default: `vpsConnector(id).verifyCredentials`). */
  providers?: Partial<
    Record<VpsProviderId, { configured: boolean; verify(): Promise<CredentialCheck> }>
  >;
  /** GitHub REST API (default: client from `resolveGitHubToken`); `null` means no token. */
  github?: RetargetGitHubApi | null;
  /** Server lookup and snapshots per provider (default: `vpsConnector(id).servers`). */
  servers?: Partial<Record<VpsProviderId, ServerSnapshotApi>>;
  /**
   * Price catalogues per provider, for the new server's options and the old server's cost after
   * an abort (default: the provider connector's live catalogue, else its dated price list).
   */
  catalogs?: Partial<Record<VpsProviderId, ComputeCatalog>>;
  /**
   * The addresses a hostname resolves to from this computer, to confirm a DNS change the user made
   * (default: `dns.promises.lookup` with `all: true`).
   */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Asks a server that may be lost, from this computer (default: `defaultLostProbe`). */
  lostProbe?: LostProbe;
  /** Asks the app at a managed cloud's own address (default: `askApp`). */
  cloudProbe?: CloudProbe;
  /** CNAME lookups in public DNS, for a certificate's records (default `node:dns/promises`). */
  resolveCname?: (name: string) => Promise<string[]>;
  /** TXT lookups there, each record in its pieces (default `node:dns/promises`). */
  resolveTxt?: (name: string) => Promise<string[][]>;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds for wait loops. */
  now?: () => number;
}

/** The targets a move goes to: a cloud provider, the user's own server, the user's Portainer. */
export type MoveTargetId = CloudProvider | "own" | "portainer";

/** The managed clouds a move goes to, in steps of its own (feature 104, `managed.ts`). */
export type MoveCloudId = ManagedCloudProvider;

/** One of the app's data mounts on the old side, as the summary lists it. */
export interface MoveData {
  /** The service whose data it is; `app` for the app's own files, `monitoring` for its stack's. */
  owner: string;
  /** Where the service mounts it in its container (`/var/lib/postgresql/data`). */
  key: string;
  /** Its size on the old side, in bytes. */
  bytes: number;
  /**
   * Copied (true: first while the app serves, then what changed in the maintenance window), or
   * the new side starts with it empty (false).
   */
  copy: boolean;
}

/** What the move will do, shown before anything changes. */
export interface RetargetSummary {
  /** The side being left (`plan.retarget.from.target`). */
  from: DeployTarget;
  /** The new side (`plan.target`). */
  to: DeployTarget;
  /** Plain-English steps in order. */
  steps: string[];
  /** Monthly price of the new side, paid on top while both run (nothing on the user's own). */
  extraMonthly: Money;
  /** Each data mount on the old side, its size and whether it is copied or starts empty. */
  data: MoveData[];
  /** Rough length of the maintenance window; undefined when nothing is copied (no window). */
  expectedDowntimeMinutes?: number;
  /**
   * Rough minutes before the window, while the app serves: the first copy of the data, and on a
   * server the deploy that starts the app there on it. Undefined without either.
   */
  preCopyMinutes?: number;
  /**
   * What changes with the new side, each with its reason: the image builder and the deploy
   * strategy design picks for it (empty when they stay). They go into opscrew/plan.yaml.
   */
  changes: string[];
  /** What the move does not carry over, said before it starts: a LinuxGSM game's world. */
  warnings?: string[];
}

/**
 * The question for one owner of data on the old side when it is not named with `--empty`: copy
 * its data (the default) or start it empty on the new side.
 */
export interface EmptyQuestion {
  /** A service's name, `app` (the app's own files) or `monitoring`. */
  owner: string;
  /** Its size on the old side, in bytes. */
  bytes: number;
  /** What starting empty loses, in one sentence. */
  loses: string;
}

export interface RetargetOptions {
  /**
   * Where to move to (default: `requirements.provider`). Must be another place than the plan's: a
   * server target for an app on a server, the other site host for a site.
   */
  to?: MoveTargetId | MoveCloudId | ServerlessProvider;
  /** Design option id to use instead of asking (a move to a cloud provider). */
  option?: string;
  /**
   * `--to own`: how OpsCrew reaches the new server (the interview's server questions, or the
   * answers file's `server.*`). It must be reachable from the internet and serve the app
   * directly: a Cloudflare Tunnel is refused.
   */
  ownServer?: OwnServerAnswers;
  /**
   * `--to own` beside another app (the answers' `server.shares*`): the repository folder on this
   * computer of the app whose server OpsCrew created, which the app moves onto as a second app; on
   * a server of the user's own, the app moves there with that app's login and pinned host key.
   */
  sharedServer?: SharesReference;
  /** `--host-key SHA256:…`: the new own server's host key, needed when nobody can confirm it. */
  hostKey?: string;
  /** `--password-logins off|keep`: the choice about other users' password logins there. */
  passwordLogins?: "off" | "keep";
  /**
   * `--to portainer`: the Portainer answers, Portainer reached and its certificate confirmed as
   * the interview does (`portainer.*`). Web mode `caddy` with the default updater only.
   */
  portainer?: PortainerAnswers;
  /**
   * `--to portainer`: the public address of the environment's host, where its Caddy serves the
   * app: the app's DNS records point there. Kept in OpsCrew's local state only.
   */
  portainerAddress?: ServerAddress;
  /** `--public-image`: the app's image is public on GitHub Container Registry (Portainer). */
  publicImage?: boolean;
  /**
   * `--pages-verification <value>`: the value of GitHub's domain verification record, for a site
   * moving to GitHub Pages (as `opscrew provision` takes it).
   */
  pagesVerification?: string;
  /**
   * `--empty <service>`: what starts empty on the new side instead of being copied: a service on
   * the app's server, `app` for the app's own files, `monitoring` for its stack's.
   */
  empty?: readonly string[];
  /**
   * Asks for each owner of data not named in `empty` whether to copy it (true, the default) or
   * start it empty; without it everything else is copied.
   */
  chooseEmpty?: (question: EmptyQuestion) => Promise<boolean>;
  /**
   * `--keep-bucket`: the app's bucket at the cloud provider being left stays there (and keeps
   * billing) instead of moving to the new provider's object storage.
   */
  keepBucket?: boolean;
  /** Apply the saved plan with this hash (from an earlier non-interactive run) and continue. */
  approvePlanHash?: string;
  /** Allow the maintenance window without a prompt (non-interactive runs). */
  allowDowntime?: boolean;
  /** The user switched DNS themselves (DNS provider `other` or `none`). */
  dnsSwitched?: boolean;
  /** Overrides `plan.infra.engine`. */
  engine?: EnginePreference;
  services?: RetargetServices;
  /** Picks a design option (CLI prompt); without it the recommended option is used. */
  choose?: (options: DesignOption[]) => Promise<string>;
  /** Shown once before the first change; returning false stops with nothing changed. */
  confirmStart?: (summary: RetargetSummary) => Promise<boolean>;
  /**
   * `--skip-other-apps-check`: start the move when OpsCrew can't look at the server OpsCrew
   * created for other apps that share it, or when only their kept data is there. It never covers
   * an app that runs there, and approves nothing.
   */
  skipOtherAppsCheck?: boolean;
  /**
   * `--server-lost app`: the app's server is gone for good (feature 105). The move asks it whether
   * it is, refuses when anything answers, and then goes on without it (`plan.retarget.lost`).
   */
  serverLost?: string;
  /**
   * `--confirm-off app`: the user says that the machine which answers at the lost server's address,
   * and which OpsCrew can't place, isn't that server. It never outweighs the recorded host key or
   * the app itself.
   */
  confirmOff?: string;
  /** `--restore <id>`: the copy off the server a lost server's data comes back from. */
  restore?: string;
  /** `--key-file`: the text of the age key file that opens those copies. */
  identity?: string;
  /** The other flags a move's start got, as typed, for the commands that start it again. */
  startFlags?: readonly string[];
  /**
   * A lost server, in a terminal: the user types the name of a part that no source brings back,
   * to start it empty. Without it, or when it returns false, the move is refused.
   */
  nameEmpty?: (part: Omit<EmptyQuestion, "bytes">) => Promise<boolean>;
}

/** `--server-lost app` for a move that began with its old side, which died since (feature 105). */
export interface GiveUpOptions {
  serverLost?: string;
  /** `--confirm-off app`: what answers at its address isn't that server. */
  confirmOff?: string;
}

export interface FinishRetargetOptions extends GiveUpOptions {
  /** Snapshot the old server first: `auto` (default) when it held the database or backups. */
  snapshot?: "auto" | boolean;
  approvePlanHash?: string;
  engine?: EnginePreference;
  services?: RetargetServices;
  /** Typed confirmation of the old server's deletion (the CLI asks for the app name). */
  confirm?: (preview: DestroyPreview) => Promise<boolean>;
}

export interface AbortRetargetOptions extends GiveUpOptions {
  approvePlanHash?: string;
  engine?: EnginePreference;
  services?: RetargetServices;
  /** Typed confirmation of the new server's deletion (the CLI asks for the app name). */
  confirm?: (preview: DestroyPreview) => Promise<boolean>;
}

export interface RetargetResult {
  /** The step the move reached, or `finished` / `aborted`. */
  step: Retarget["step"] | "finished" | "aborted";
  /**
   * True when the command did all it can: the move switched (`runRetarget`), finished or aborted.
   * False when it stopped on purpose (a plan to approve, a flag to pass); `next` says how to go on.
   */
  done: boolean;
  /** Set when a non-interactive run stopped before an apply: approve it with this hash. */
  pendingPlanHash?: string;
  /** Snapshot of the old server taken by `--finish`, when one was taken. */
  snapshotId?: string;
  /** Plain-English next steps for the CLI to print. */
  next: string[];
}
