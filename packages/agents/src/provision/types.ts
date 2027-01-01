import type { CloudflareClient } from "@opscrew/connector-cloudflare";
import type { GitHubClient } from "@opscrew/connector-github";
import type {
  ApplyStackOptions,
  CertificateDetails,
  DeployBranch,
  PortainerClient,
  PortainerClientDeps,
  PortainerEndpoint,
} from "@opscrew/connector-portainer";

import type { HostFacts } from "@opscrew/connector-ssh-host";
import type {
  CredentialCheck,
  DockerTransport,
  FetchLike,
  GitPlatformClient,
  IacEngine,
  LoadBalancerApi,
  ObjectStorageApi,
  PolicyResult,
  RemoteExec,
  ResourceChange,
  ResourceMove,
  ServerAdoptionApi,
  ServerPoolApi,
  ServerSnapshotApi,
  VpsConnector,
} from "@opscrew/contracts";
import type { EnginePreference } from "@opscrew/iac-engine";
import type { CloudProvider, DeployPlan } from "@opscrew/plan-schema";
import type { TcpConnect } from "@opscrew/secops";
import type { DnssrvClient } from "../dnssrv/client";
import type { LocalhostServices } from "../localhost/services";
import type { CloudRunnerHost } from "../runners/cloud";
import type { RunnerGitHubApi } from "../runners/github";
import type { EncryptedKeyServices } from "../runners/keys";
import type { RunnerHostServices } from "../runners/machine";
import type { RefreshRecoveryOptions } from "../secrets";
import type {
  EnvAnswer,
  EnvBatchContext,
  EnvQuestion,
  HostAdapterApi,
  OwnServerConnection,
  StorageLogin,
} from "../shared";
import type { FirewallApis } from "../shared/firewalls";
import type { TypedApproval } from "../shared/host-plan";
import type { ProviderBackupsApis } from "../shared/provider-backups";
import type { PublicAddressLookup } from "../shared/public-dns";
import type { OtherAppsServices } from "../shares/guard";
import type { KubernetesServices } from "./kubernetes-client";
import type { LoadBalancerHttpsProbeInput } from "./load-balancer";
import type { LoginsSnapshot } from "./postgres-logins";
import type { PostgresRebuildSummary } from "./postgres-rebuild";
import type { StorageKeyQuestion } from "./storage";

/**
 * The Cloudflare calls provisioning needs (a `CloudflareClient` or a test fake). `listAccounts`
 * finds the account of a Cloudflare Tunnel when the zone does not name it.
 */
export type CloudflareApi = Pick<
  CloudflareClient,
  "verifyToken" | "findZone" | "listDnsRecords" | "getIpRanges" | "listAccounts"
>;

/**
 * A one-file branch OpsCrew writes: only ever a deploy branch, `opscrew-deploy` or
 * `opscrew-deploy-<env>` (the type allows no other name).
 */
type DeployBranchInput = Parameters<GitHubClient["createOrphanBranch"]>[0] & {
  branch: DeployBranch;
};

/**
 * The GitHub calls provisioning needs (a `GitHubClient` or a test fake). The branch calls are
 * used only for the user's Portainer, and only on the environment's deploy branch.
 */
export type GitHubApi = Pick<
  GitHubClient,
  | "getRepo"
  // What a managed cloud's login for the deploys is bound to.
  | "oidcSubject"
  | "getActionsPublicKey"
  | "deleteActionsSecret"
  | "setActionsSecret"
  | "actionsSecretExists"
  // Whether the environment has OpsCrew's agent's token, by its name only (ADR 0036).
  | "environmentSecretExists"
  | "findOpenPullRequest"
  | "createPullRequest"
  | "updatePullRequest"
  | "dispatchWorkflow"
  // A move's maintenance window waits for the app's deploys that run.
  | "listWorkflowRuns"
  // Where an environment's deploy secrets live, once the app has several (`checkSecretsPlacement`).
  | "environmentCapability"
  | "getEnvironment"
  | "putEnvironment"
  // The rules of a GitHub environment OpsCrew created: its default reviewer and branch rule.
  | "account"
  | "addDeploymentBranch"
  | "listDeploymentBranches"
  // Its branch rule moves with the branch the environment follows.
  | "deleteDeploymentBranch"
  // Whether the branch the environment followed before still has its deploy workflow.
  | "fileSha"
  | "environmentPublicKey"
  | "setEnvironmentSecret"
  | "deleteEnvironmentSecret"
  // The scheduled check: its workflow's state, its open alerts, pauses and the included minutes.
  | "checkWorkflowState"
  | "openIssues"
  | "getRepoVariable"
  | "setRepoVariable"
  | "deleteRepoVariable"
  | "includedMinutes"
  // The image the environment's `opscrew-<env>` label names, before a values-only rollout (#557).
  | "taggedDigest"
  // Which run built the image an app on the user's own Docker Swarm gets (#619).
  | "imageFacts"
  | "workflowRun"
> & {
  // When GitHub last got a secret (#580); a fake without them has no dates.
  actionsSecretUpdatedAt?: GitHubClient["actionsSecretUpdatedAt"];
  environmentSecretUpdatedAt?: GitHubClient["environmentSecretUpdatedAt"];
  /** Used only to verify the rollout workflow and exact committed runtime before a PostgreSQL cutover. */
  fileText?: GitHubClient["fileText"];
  /** Used on Own Swarm to tag a healthy deploy commit and optionally publish a GitHub Release (FR-11317). */
  branchHead?: GitHubClient["branchHead"];
  createAnnotatedTag?: GitHubClient["createAnnotatedTag"];
  createRelease?: GitHubClient["createRelease"];
  createOrphanBranch(input: DeployBranchInput): Promise<{ commit: string }>;
  replaceOrphanBranch(input: DeployBranchInput): Promise<{ commit: string; previous: string }>;
  branchHoldsOnly(
    owner: string,
    repo: string,
    branch: DeployBranch,
    file: { path: string; content: string },
  ): Promise<boolean>;
};

/**
 * Collaborators that talk to the outside world. Each defaults to the real implementation built
 * from `PhaseDeps` (env, fetch, runner); tests replace them with fakes.
 */
/** A provider's credential check, as its connector does it (fakes in tests). */
export interface ProviderCheck {
  configured: boolean;
  verify(): Promise<CredentialCheck>;
  /**
   * Its servers, which provision compares with the infrastructure state to take over one an
   * earlier apply lost; without it none is looked up.
   */
  servers?: ServerSnapshotApi;
  /** Read-only managed load balancer health API, when the provider supports managed LBs. */
  loadBalancers?: LoadBalancerApi;
  /**
   * The adoption of servers ordered in the provider's portal (ADR 0029, D14), for a provider
   * whose servers OpsCrew adopts (default: its connector's).
   */
  adoption?: ServerAdoptionApi;
  /**
   * Resolves a human OS image name to a provider image id for an existing server (OVHcloud VPS
   * two-plan order, feature 080 design 6); defaults to the provider connector's implementation.
   */
  resolveServerImageId?: VpsConnector["resolveServerImageId"];
}

export interface ProvisionServices {
  /** Picks the IaC engine (default: `selectEngine` from `@opscrew/iac-engine`). */
  engine?: (preference: EnginePreference) => Promise<IacEngine>;
  /** Credential check for the plan's provider (default: `vpsConnector` over its token). */
  provider?: ProviderCheck;
  /**
   * Credential checks of the providers of the extra servers OpsCrew creates, other than the app
   * server's, by provider (default: `vpsConnector` over each one's token).
   */
  providers?: Partial<Record<CloudProvider, ProviderCheck>>;
  /**
   * The firewalls of the providers whose connector applies them (ADR 0029, D8), by provider
   * (default: each provider connector's `firewalls`).
   */
  firewalls?: FirewallApis;
  /**
   * The automated backups of the providers whose connector turns them on (Contabo's Auto Backup),
   * by provider (default: each provider connector's `backups`).
   */
  providerBackups?: ProviderBackupsApis;
  /**
   * Read-only managed load balancer health API override (tests; production uses the plan's cloud
   * provider connector's `loadBalancers`).
   */
  loadBalancers?: LoadBalancerApi;
  /** Direct HTTPS origin probe override for managed load balancer cutover tests. */
  probeLoadBalancerHttps?: (input: LoadBalancerHttpsProbeInput) => Promise<void>;
  /**
   * Public IPv4 detection override for managed LB `"prepare"` on source-filtering providers
   * (`httpAllowedFrom: "edge"`), temporarily allowing Run 2's direct HTTPS probe before `"active"`
   * drops the `/32`. Defaults to `OPSCREW_LB_PROBE_IPV4` or querying public IP endpoints.
   */
  detectPublicIpv4?: () => Promise<string | undefined>;
  /** Port-18090 binding check override for managed load balancer removal tests. */
  checkLoadBalancerPortBound?: (server: string, ip: string, port: number) => Promise<boolean>;
  /** HTTP health-gate probe override (`GET http://<ip>:18091<healthPath>`) for Feature 112 tests. */
  probeLoadBalancerGateHttp?: (
    server: string,
    ip: string,
    port: number,
    healthPath: string,
    host?: string,
  ) => Promise<number>;
  /** Minimum wait (ms) after `rollback` before `edge` destroys the idle LB (default 300s). */
  loadBalancerMinRollbackWaitMs?: number;
  /** Bounded timeout (ms) waiting for LB health / HTTPS convergence before cutover (default 120s). */
  loadBalancerHealthTimeoutMs?: number;
  /** Poll interval (ms) while waiting for LB health / HTTPS convergence (default 5s). */
  loadBalancerHealthPollMs?: number;
  /** Cloudflare API (default: client from `CLOUDFLARE_API_TOKEN`); `null` means no token. */
  cloudflare?: CloudflareApi | null;
  /** HTTP fetch override for non-Cloudflare edge/DNS providers (tests). */
  edgeFetch?: FetchLike;
  /** GitHub REST API (default: client from `resolveGitHubToken`); `null` means no token. */
  github?: GitHubApi | null;
  /** Git platform API for non-GitHub plans (e.g. GitLab); `null` means no token. */
  gitPlatform?: GitPlatformClient | null;
  tcpConnect?: TcpConnect;
  /** Remote shell on the new server (default: `SshRemoteExec` with the deploy key). */
  remote?: (host: string) => RemoteExec;
  /**
   * The snapshot a switch to PostgreSQL's own logins takes first (047): which switching databases
   * never ran, and the snapshot with the parts `skip` names left out (default: `neverRan` and
   * `opscrew snapshot`'s, with these services).
   */
  snapshot?: LoginsSnapshot;
  /**
   * The app's server's shell for the read-only look of a PostgreSQL rebuild's plan (045, T4508)
   * (default: `serverRemote` with the server's recorded login and pinned host key).
   */
  postgresRebuildRemote?: (plan: DeployPlan) => Promise<RemoteExec>;
  /** Supply the environment's secret-free workflow renderer in offline adapter tests. */
  postgresWorkflowFiles?: (
    plan: DeployPlan,
  ) => readonly import("@opscrew/iac-templates").RenderedFile[];
  /**
   * The Docker API of the server `server` (default: `docker system dial-stdio` over its login; in the
   * user's Portainer, `app`'s is Portainer's Docker proxy), where the off-server copy's write check
   * runs the pinned rclone.
   */
  docker?: (server: string) => DockerTransport;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds for wait loops. */
  now?: () => number;
  /** Interactive question for each production environment value (CLI prompt). */
  askEnv?: (question: EnvQuestion) => Promise<EnvAnswer>;
  /**
   * Interactive batch prompt for all user-supplied production environment values (CLI wizard with
   * keep-all re-provision, back navigation, and summary/edit confirmation). Takes precedence over
   * `askEnv` when provided.
   */
  askEnvBatch?: (
    questions: readonly EnvQuestion[],
    context: EnvBatchContext,
  ) => Promise<Readonly<Record<string, EnvAnswer>>>;
  /**
   * Interactive question for the scheduled check's webhook address, asked with `prompt` (CLI
   * prompt, hidden input); `undefined` when the user cancels. Never logged.
   */
  askCheckWebhook?: (question: {
    kind: "slack" | "discord" | "ntfy";
    prompt: string;
  }) => Promise<string | undefined>;
  /**
   * Interactive question for the key of the app's bucket at a provider, asked once with the
   * console steps (CLI prompt, hidden input). Never logged.
   */
  askStorageKey?: (question: StorageKeyQuestion) => Promise<StorageLogin>;
  /**
   * Interactive question for the key of the environment's encrypted file, where everyone who reads
   * the file has the same one, or for its key file (CLI prompt, hidden input). Never logged.
   */
  askEncryptedKey?: EncryptedKeyServices["askEncryptedKey"];
  /**
   * The object storage OpsCrew orders through its provider's API for a bucket there (Contabo;
   * default: the connector's `objectStorage`).
   */
  objectStorage?: ObjectStorageApi;
  /**
   * GitHub Pages: interactive question for the value of GitHub's domain verification record, which
   * GitHub shows only on its settings `page` once `domain` is added there (CLI prompt). Not a
   * secret: it is public in DNS.
   */
  askPagesVerification?: (question: { domain: string; page: string }) => Promise<string>;
  /** A server the user owns: its shell and the host adapter (fakes in tests). */
  own?: OwnServerServices;
  /**
   * The Cloudflare client for what OpsCrew apps share: OpsCrew's rules in the zone and the
   * account's Zero Trust organization and one-time PIN login (default: Cloudflare's client with
   * `CLOUDFLARE_API_TOKEN`).
   */
  sharedCloudflare?: CloudflareClient;
  /** OpsCrew Managed DNS (`dns.provider: "dnssrv"`, #187); default: its client over `OPSCREW_DNSSRV_TOKEN`. */
  dnssrv?: DnssrvClient;
  /** What a public resolver answers for a name, asked while names move to an edge (default: DNS over HTTPS). */
  resolveName?: (host: string) => Promise<PublicAddressLookup>;
  /** The user's Portainer (`target.provider: portainer`): its client and local randomness (fakes in tests). */
  portainer?: PortainerServices;
  /** Finds an optional tool on `PATH`, such as gixy-ng (default: `findExecutable`). */
  which?: (name: string) => string | undefined;
  /** The system's temporary folder, whose files are not kept (default: `os.tmpdir()`). */
  tempDir?: string;
  /** The localhost target: this computer's OS, CPU, ports, requests and GHCR (fakes in tests). */
  localhost?: LocalhostServices;
  /** GitHub's runner API for a self-hosted runner (default: the client of the user's token). */
  runnerGitHub?: RunnerGitHubApi;
  /**
   * The server's runner on a server OpsCrew created: its inspection and apply as deploy (default:
   * `inspectRunners` and `applyHostPlan`; a fake in tests).
   */
  runnerHost?: CloudRunnerHost;
  /**
   * The scheduled check's key on a server OpsCrew created: the host adapter's apply as deploy
   * (default: `applyHostPlan`; a fake in tests).
   */
  checkHost?: Pick<HostAdapterApi, "apply">;
  /**
   * The private network's host plans on the servers OpsCrew created, as deploy, who becomes root
   * through Docker in the image `rootImage` names (default: `inspectHost` and `applyHostPlan`; a
   * fake in tests).
   */
  serverHost?: {
    inspect(remote: RemoteExec, options: { rootImage?: string }): Promise<HostFacts>;
    apply: HostAdapterApi["apply"];
  };
  /**
   * The look at the server OpsCrew created for apps from other repositories that share it, before a
   * change that would break them (default: SSH with the deploy key and ssh-host's `inspectHost`;
   * a fake in tests).
   */
  otherApps?: OtherAppsServices;
  /**
   * The runner machine of `runner: host`: its admin login's shell and the host adapter (default:
   * SSH with its recorded login, `inspectHost` and `applyHostPlan`; fakes in tests).
   */
  runnerMachine?: RunnerHostServices;
  /** Opens the on-demand pool with this id at its provider (tests; default the provider's calls). */
  serverPool?: (poolId: string) => ServerPoolApi;
  /** Existing Kubernetes cluster target (`target.provider: kubernetes`): client/transport/wait fakes. */
  kubernetes?: KubernetesServices;
}

/**
 * Collaborators for the user's Portainer. Each defaults to the real implementation: the pinned
 * client of `@opscrew/connector-portainer`, a TLS handshake for the certificate's public key, and
 * Node's random bytes and UUIDs.
 */
export interface PortainerServices {
  /** The Portainer client (default: `portainerClient`, pinned to the confirmed certificate). */
  client?: (
    endpoint: PortainerEndpoint,
    token: string,
    deps: PortainerClientDeps,
  ) => PortainerClient;
  /** The certificate Portainer presents (default: `inspectCertificate`). */
  inspectCertificate?: (url: string) => Promise<CertificateDetails>;
  /** Random bytes for the value key (default: `crypto.randomBytes`). */
  randomBytes?: (size: number) => Uint8Array;
  /** A new webhook id (default: `crypto.randomUUID`). */
  randomUUID?: () => string;
  /** The stack apply's bounded wait (clock and sleep). */
  wait?: ApplyStackOptions["wait"];
}

/**
 * Collaborators for a server the user owns (`target.provider: own`). Each defaults to the real
 * implementation: an SSH shell with the recorded admin login and `@opscrew/connector-ssh-host`.
 */
export interface OwnServerServices {
  /** The admin login's shell (default: `SshRemoteExec` with the login from `.opscrew/server.json`). */
  remote?: (connection: OwnServerConnection) => RemoteExec;
  /** Inspection and apply (default: `inspectHost` and `applyHostPlan`). */
  host?: HostAdapterApi;
  /**
   * Proves after an SSH or firewall change that new logins still work (default: new SSH
   * connections as the deploy user and the admin login, see `ownServerLoginCheck`).
   */
  verifyLogin?: () => Promise<boolean>;
  /** Home directory for `~/` key paths (default: `HOME`, `USERPROFILE`, then the OS's). */
  homeDir?: string;
}

export interface ProvisionOptions {
  /** A plugin apply may select one maintenance hash, or exclude maintenance from an ordinary apply. */
  postgresRebuildHash?: string | false;
  /** Signals the start of private database diagnostics to callers that return reporter output. */
  onPostgresRebuild?: () => void;
  cancelPostgresRebuild?: boolean;
  /** Plan and print the plan hash; do not apply. */
  planOnly?: boolean;
  /**
   * Every hash given with `--approve` (each names one plan of an earlier `--plan-only` run). The
   * saved infrastructure plan among them is applied instead of planning again (on servers OpsCrew
   * creates: the first one that names a saved plan, else the first other than this run's
   * Cloudflare plan); a Cloudflare, host or stack plan is granted by the approval handler when its
   * hash is one of them, so the CLI's non-interactive handler approves those requests by these
   * hashes.
   */
  approveHashes?: readonly string[];
  /**
   * `--host-key SHA256:…`: the host key fingerprint of the user's own server, required on the
   * first connection when nobody can answer a prompt.
   */
  hostKey?: string;
  /**
   * The user's explicit choice for password logins on their own server, needed only when other
   * login users have a password and no SSH key: `off` turns password logins off anyway, `keep`
   * leaves them as they are. Without it such a server's SSH step is blocked.
   */
  passwordLogins?: "off" | "keep";
  /** Overrides `plan.infra.engine`. */
  engine?: EnginePreference;
  /** Push the deploy branch and open a pull request (default true). */
  push?: boolean;
  /** Set the GitHub Actions deploy secrets (default true). */
  secrets?: boolean;
  /**
   * The user's Portainer: the app's image on GitHub Container Registry is public, so Portainer
   * pulls it without a registry entry. OpsCrew cannot see a package's visibility before the first
   * build, so it treats the image as private (a registry entry with a read-only token) unless told.
   */
  publicImage?: boolean;
  /**
   * The user's Portainer: send the repository token (`OPSCREW_REPO_READ_TOKEN`) or the registry
   * token (`OPSCREW_GHCR_READ_TOKEN`) again, after rotating it. Portainer never shows them back,
   * so OpsCrew replaces them only when asked; set it only on the run that should replace them.
   * `previewGate`: the previews' gate and GitHub get a new token (`opscrew rotate preview-token`).
   */
  replaceTokens?: { repository?: boolean; registry?: boolean; previewGate?: boolean };
  /**
   * What the recovery copy's first key needs, asked only when the first copy is made: the user's
   * own age recipient, or the file to write a new key to (a prompt or `--key-out`), and a backup
   * recipient. `given`: every recipient the user named, for keys the repository brought with it.
   */
  recovery?: Pick<
    RefreshRecoveryOptions,
    "recipient" | "keyOut" | "sealFirstKey" | "backup" | "given"
  >;
  /**
   * GitHub Pages: `--pages-verification <value>`, the value of GitHub's domain verification record
   * from the GitHub account's Pages settings. It replaces the one an earlier run recorded.
   */
  pagesVerification?: string;
  /**
   * `opscrew secure --open-public-ssh` reached the servers over the private network: the cloud
   * firewalls drop public SSH until this run's infrastructure apply opens it, so every connection
   * to a server before that apply goes over the private network, as with public SSH closed
   * (`closedPlan`). After the apply, the plan's public reach applies.
   */
  privateSshUntilApply?: boolean;
  /**
   * `--skip-other-apps-check`: go on when OpsCrew can't look at the server OpsCrew created for
   * other apps that share it, or when only their kept data is there, before a change that would
   * break them (a replace, a resize, a switch between Cloudflare's proxy and DNS only, a private
   * network). It never covers an app that runs there, and approves nothing.
   */
  skipOtherAppsCheck?: boolean;
  /**
   * `--rotate-storage-key`: ignore any saved object-storage key in `storage_key.json` and ask
   * for (or read from environment variables) a replacement key, saving the new key on success.
   */
  rotateStorageKey?: boolean;
  /**
   * `--image <repo@sha256:64hex>` (Kubernetes targets): pinned container image digest to render
   * and apply when no previous digest is recorded yet or when deploying a new digest.
   */
  image?: string;
  services?: ProvisionServices;
}

/** A plan that a later run shows, with an approval of its own. */
export interface PlanToCome {
  /** What the plan is, as the list of what follows names it (`the host plan for the new server`). */
  plan: string;
  /** Why it comes later, a sentence. */
  why: string;
  /** The case in which there is anything to plan (`if it needs a change`); absent when there is. */
  when?: string;
}

/** Something left that asks for no approval of a plan. */
export interface NoPlanToCome {
  plan?: undefined;
  when?: undefined;
  /** Why no plan of its own follows: whoever leaves something has to say one or the other. */
  noPlan: string;
  /** What is left, a sentence. */
  why: string;
}

/** Something a run leaves for later, most often a plan that can only be made then. */
export type LaterPlan = PlanToCome | NoPlanToCome;

/**
 * What a `--plan-only` run could not look at: `text` with the reason, as the item of a list, and
 * the plan it may need (`when`: in which case, default when there is something to change).
 */
export type NotChecked = { text: string } & (
  | { plan: string; when?: string }
  | { plan?: undefined; when?: undefined; noPlan: string }
);

/** What a run left of a mail server (feature 103), which has no deploy run or pull request. */
export interface MailServerOutcome {
  /** OpsCrew manages the mail domain's DNS records (on Cloudflare). */
  dns: boolean;
  /** What this run applied. */
  applied: { mailcow: boolean; dns: boolean };
  /** The plans that can't be made yet; empty once there is none to follow. */
  later: LaterPlan[];
  /** Someone else's records the mail server's would replace, each with the hash of its own plan. */
  replaces: { record: string; hash: string }[];
  /** The hashes among `serverHostPlanHashes` that are the server's firewall, not mailcow. */
  firewall?: string[];
}

export interface ProvisionResult {
  planHash?: string;
  /**
   * With `--plan-only`: the hash of the plan to rebuild an existing PostgreSQL on the pgvector image
   * (045, T4508), shown with its lines. The run stops there, with nothing changed, and this version
   * applies no such plan.
   */
  postgresRebuildPlanHash?: string;
  /**
   * With `--plan-only`: the hash of the switch to separate PostgreSQL logins (047), to approve
   * too; absent when no database switches.
   */
  postgresLoginsPlanHash?: string;
  /** Model-facing effects and duration, without host or database identifiers. */
  postgresRebuildSummary?: PostgresRebuildSummary;
  /** Verified archive checksum for an approved, isolated rehearsal. */
  postgresRebuildArchive?: string;
  postgresReleaseStaged?: boolean;
  postgresCutover?: boolean;
  postgresActivated?: boolean;
  postgresCancelled?: boolean;
  postgresCancellationStaged?: boolean;
  /**
   * The Cloudflare plan's SHA-256 hash (OpsCrew's shared rules and Zero Trust pieces), when it has
   * changes: applied by this run or, with `--plan-only`, the hash to approve.
   */
  cloudflarePlanHash?: string;
  /**
   * The Cloudflare plan with `cloudflarePlanHash` deletes OpsCrew's rule (or a ruleset it created),
   * so approving it needs the app's name typed (`--confirm <app>` in scripts).
   */
  cloudflarePlanDeletes?: true;
  /**
   * The `storage` root's plan hash (the app's bucket), when it has changes: applied by this run
   * or, with `--plan-only`, the hash to approve. Before Contabo's object storage is ordered, the
   * hash of the plan that orders it: the bucket's plan follows once the storage exists.
   */
  storagePlanHash?: string;
  /**
   * The `backups` root's plan hash (the off-server copies' bucket, `snapshots.offsite`), when it
   * has changes: applied by this run or, with `--plan-only`, the hash to approve.
   */
  backupsPlanHash?: string;
  /** True when this run applied an infrastructure plan. */
  applied: boolean;
  /**
   * Set when the run did nothing but publish a database's promotion while the app's zone moves to
   * another Cloudflare account (`publishPromotionDuringMove`): the hash of the change of the deploy
   * secrets, when there is one to approve, and whether the deploys run again.
   */
  promotion?: { secretsHash?: string; resumed: boolean };
  /**
   * A server the user owns: the host plan's SHA-256 hash (its file is
   * `.opscrew/plans/host-<hash>.json`). With `--plan-only` it is the hash to approve.
   */
  hostPlanHash?: string;
  /** A server the user owns: true when this run applied host changes. */
  hostApplied?: boolean;
  /** This run created the app's server, or was the first to set up the user's own. */
  newServer?: boolean;
  /**
   * With `--plan-only`, leaving home: the host plan that removes the address updater while it still
   * has to run, and the deletion of the updater's records at each name it kept, which needs the app's name typed.
   */
  leaveHomeHostPlanHash?: string;
  homeRecordsPlanHashes?: string[];
  /**
   * With `--plan-only`: the plan that takes away the servers on demand that left `plan.yaml`, to
   * approve too, with the name `typedNames` has for it when it deletes any.
   */
  poolPlanHash?: string;
  /** With `--plan-only`: the scheduled check key's host plan hash (`check-key`), to approve too. */
  checkKeyPlanHash?: string;
  /**
   * With `--plan-only`: the hash of the Cloudflare uptime Worker's plan (`cloudflare-apply`), to
   * approve too; absent when it changes nothing.
   */
  uptimePlanHash?: string;
  /** With `--plan-only`: the host plan of the server's report to that Worker, to approve too. */
  uptimeReportPlanHash?: string;
  /**
   * With `--plan-only`: the hash of the deletion of the load balancer's uploaded certificate, once
   * the app left it, to approve too (it has no saved plan file).
   */
  loadBalancerCertificatePlanHash?: string;
  /** With `--plan-only`: the hash of the OpsCrew Managed DNS records' plan, to approve too. */
  dnsRecordsPlanHash?: string;
  /**
   * With `--plan-only`: the deletion of the records that an edit of the plan leaves at the domain
   * before (OpsCrew Managed DNS, or Cloudflare for a managed cloud), to approve too, with the app's
   * name typed. It goes before the infrastructure.
   */
  leftRecordsPlanHash?: string;
  /**
   * With `--plan-only`: the plan for the secret header or the client certificate the edge provider
   * in front of the app proves itself with, to approve too; absent when it changes nothing.
   */
  originHeaderPlanHash?: string;
  originMtlsPlanHash?: string;
  /**
   * With `--plan-only`, encryption at rest: the hash of the plan that moves the app's data into the
   * encrypted container, or out of it, to approve too with the name `typedNames` has for it.
   */
  dataMovePlanHash?: string;
  /** The user's own Docker Swarm: the hash of its plan (`.opscrew/plans/swarm-<hash>.json`). */
  swarmPlanHash?: string;
  /**
   * The user's own Docker Swarm, with `--plan-only`: the Cloudflare Access plan in front of the app,
   * or its removal once the plan has none, to approve too.
   */
  swarmAccessPlanHash?: string;
  /**
   * A Docker Swarm, the user's own or behind their Portainer, with `--plan-only`: the plans besides
   * the app's stack (scheduled snapshots, add-on stacks, the autoscaler, each installed or removed),
   * in the order they apply, each to approve too.
   */
  swarmStepPlanHashes?: string[];
  /** With `--plan-only`: what to call a plan, by its hash, when its field's name says too little. */
  planLabels?: Record<string, string>;
  /**
   * The runner machines' host plan hashes (each file is `.opscrew/plans/host-<hash>.json`): the
   * environment's runner removed from each machine it left, then, with `runner: host`, installed on
   * its machine. With `--plan-only` they are the hashes to approve.
   */
  runnerHostPlanHashes?: string[];
  /**
   * The host plans of the app's servers in the plan's order (feature 018; each file is
   * `.opscrew/plans/host-<hash>.json`): each extra server's own-server setup, and each server's
   * private network. With `--plan-only` they are the hashes to approve, one per plan.
   */
  serverHostPlanHashes?: string[];
  /**
   * A mail server (feature 103): the hash of the plan for its domain's new DNS records. With
   * `--plan-only` it is the hash to approve; a record it would replace has a plan of its own.
   */
  mailDnsPlanHash?: string;
  /** A mail server (feature 103): what this run did with mailcow and its records, and what is left. */
  mailServer?: MailServerOutcome;
  /**
   * A preview environment: the hash of the host plan that installs the previews' recipe (its file
   * is `.opscrew/plans/host-<hash>.json`), and whether this run applied it.
   */
  previewsHostPlanHash?: string;
  previewsApplied?: boolean;
  /**
   * The user's Portainer: the stack plan's SHA-256 hash (its file is
   * `.opscrew/plans/stack-<hash>.json`). With `--plan-only` it is the hash to approve.
   */
  stackPlanHash?: string;
  /**
   * The user's Portainer, with `--plan-only`: the stack plan follows the Cloudflare plan, because
   * the stack's Caddy needs the origin certificate it creates (`stackPlanHash` is then absent).
   */
  stackFollowsOriginTls?: true;
  /**
   * The user's Portainer, with `--plan-only` and `snapshots.offsite`: the stack plan follows a run
   * that applies, which first makes the recovery copy's age key the off-server copies are
   * encrypted to (`stackPlanHash` is then absent).
   */
  stackFollowsRecoveryKey?: true;
  /** The user's Portainer: true when this run changed something in Portainer. */
  stackApplied?: boolean;
  /**
   * The localhost target: the local plan's SHA-256 hash (its file is
   * `.opscrew/plans/local-<hash>.json`). With `--plan-only` it is the hash to approve.
   */
  localPlanHash?: string;
  /** The localhost target: true when this run changed the stack on this computer. */
  localApplied?: boolean;
  /**
   * An existing Kubernetes cluster (`target.provider: kubernetes`): the `K8sPlan`'s SHA-256 hash
   * (`.opscrew/plans/k8s-<hash>.json`). With `--plan-only` it is the hash to approve (`k8s-apply`).
   */
  k8sPlanHash?: string;
  /** An existing Kubernetes cluster: true when this run applied manifests or secrets to the namespace. */
  k8sApplied?: boolean;
  /**
   * GitHub Pages: the Pages plan's SHA-256 hash (its file is `.opscrew/plans/pages-<hash>.json`),
   * when it has changes. With `--plan-only` it is the hash to approve.
   */
  pagesPlanHash?: string;
  /**
   * GitHub Pages: the plan hash of the domain verification record's root (`iac-apply`), when it
   * has changes; `planHash` is the site's DNS records. With `--plan-only` it is the hash to approve.
   */
  pagesVerificationPlanHash?: string;
  /**
   * A hosting account: the SHA-256 hash of each hosting plan this run showed that changes
   * something (`hosting-apply`), in order: plan A (the agent), then plan B (the app). With
   * `--plan-only` they are the hashes to approve, each with its own `--approve <hash>`.
   */
  hostingPlanHashes?: string[];
  /**
   * With `--plan-only`: what approving a plan needs typed, by the plan's hash, for the plans whose
   * own field doesn't say it.
   */
  typedNames?: Record<string, TypedApproval>;
  /**
   * With `--plan-only`: the repository's full name, which the run that applies this needs typed (or
   * as `--confirm`) before it stores secrets everyone who can push can read.
   */
  confirmRepository?: string;
  /**
   * With `--plan-only`: what is left although no plan waits for it: most often a plan that can
   * only be made after something else is done. Absent when nothing is. After an apply: what that
   * run left for another one.
   */
  later?: LaterPlan[];
  /**
   * With `--plan-only`: what OpsCrew could not look at. It may have nothing to change. Absent when
   * it looked at everything.
   */
  notChecked?: NotChecked[];
  /** Root-module outputs after the run (server IPs, id, name, url). */
  outputs: Record<string, unknown>;
  /** Pull request with the generated files, when one was opened or already open. */
  prUrl?: string;
  /** Branch holding the generated files. */
  branch?: string;
  /**
   * The branch the pull request goes into, where the environment's workflow lives
   * (`workflowBranch`: the branch it follows, or the default branch for a promoted environment).
   */
  base?: string;
  /**
   * False when the deployment files did not change and GitHub has them, so nothing was committed
   * or pushed and no pull request was opened (`prUrl` is then one still open from earlier); absent
   * when the run stopped before that step.
   */
  published?: boolean;
  /** Whether this run pushed `branch` to GitHub; false with `published` means it still needs a push. */
  pushed?: boolean;
}

/** What `--plan-only` saves beside the plan file so `--approve <hash>` can apply it later. */
export interface SavedPlan {
  planHash: string;
  planFile: string;
  dir: string;
  engine: IacEngine["info"];
  createdAt: string;
  changes: ResourceChange[];
  /** Resources the plan only renames in the state (`moved` blocks); absent when none. */
  moves?: ResourceMove[];
  counts: { create: number; update: number; delete: number; replace: number };
  hasDestroy: boolean;
  policy: PolicyResult[];
  /** The engine's `show -json` output, so later phases (secure) can re-check policies. */
  planJson?: unknown;
  /** When this plan was applied; absent while it waits for its approval. */
  appliedAt?: string;
  /** The state a managed cloud's plan was made from. */
  state?: { lineage: string; serial: number };
}
