import type {
  CloudDeployTarget,
  CloudProvider,
  OwnDeployTarget,
  PortainerDeployTarget,
} from "@opscrew/plan-schema";

/** Category of a rendered file, used for diff summaries and approvals. */
export type RenderedFileKind = "infra" | "runtime" | "workflow" | "docker" | "doc";

/** A file OpsCrew writes into the user's repository. */
export interface RenderedFile {
  /** Repo-relative POSIX path, for example `opscrew/infra/prod/main.tf`. */
  path: string;
  /** File content with LF line endings and a trailing newline. */
  content: string;
  kind: RenderedFileKind;
  /** Optional POSIX file mode, for example `0o644`. */
  mode?: number;
  /**
   * The template a pipeline file (a workflow, a deploy-step script, a check file) renders from,
   * at its revision in `TEMPLATE_REVISIONS`, for the marker the writer stamps on it (feature 061).
   */
  template?: { id: string; revision: number };
}

/**
 * Secret-free inputs for rendering, in addition to the deploy plan. Never put tokens, passwords or
 * private keys here: rendered files are committed.
 */
export interface RenderContext {
  opscrewVersion: string;
  /** Repository that builds and deploys the app (GHCR image `ghcr.io/<owner>/<repo>`). */
  github: { owner: string; repo: string };
  /** Deploy key public half (`ssh-ed25519 AAAA… comment`). */
  deploySshPublicKey: string;
  /**
   * The scheduled check's authorized_keys line for the deploy user
   * (`restrict,command="<the check key's read-only command>" <key> opscrew-check:<owner>/<repo>`,
   * as `checkKeyLine` in `@opscrew/connector-ssh-host` writes it), which a new cloud server gets
   * at its first boot; absent without the check (the files stay as they were).
   */
  checkKeyLine?: string;
  /**
   * Further Ubuntu packages a new cloud server installs at its first boot, for what its runner opens
   * the environment's encrypted file with (`packages` in `ENCRYPTION_TOOLS`); absent for none (the
   * files stay as they were).
   */
  firstBootPackages?: readonly string[];
  /** Email for TLS certificate registration (Caddy ACME). */
  acmeEmail?: string;
  cloudflare?: {
    zoneId?: string;
    /**
     * Cloudflare account id. Required when the plan uses a Cloudflare Tunnel (an own server in
     * tunnel mode, or a Portainer subdomain) or Cloudflare's hosting (a Worker): tunnels, Access
     * and Workers belong to the account.
     */
    accountId?: string;
    /**
     * Account's `workers.dev` subdomain (for example `acme` in `<worker>.acme.workers.dev`). Used
     * when a Cloudflare Workers site is served on `*.workers.dev` with no custom domain.
     */
    workersDevSubdomain?: string;
    /**
     * Id of the account's one-time PIN login method, which OpsCrew creates outside the IaC
     * configuration when the account has none. Required with a Portainer subdomain (Portainer's
     * login).
     */
    oneTimePinIdentityProviderId?: string;
  };
  /** Non-Cloudflare edge/DNS zone metadata (for example Bunny DNS zone id or Gcore zone name). */
  edge?: {
    /** Numeric DNS zone id when OpsCrew manages DNS records on a non-Cloudflare provider. */
    dnsZoneId?: number;
    /** DNS zone name (for example `example.com`) looked up by the provider's connector. */
    dnsZoneName?: string;
  };
  /**
   * True when the app is a WordPress site (detection's `wordpress` framework, which the plan does
   * not carry): the probe rule of a Bunny.net, Gcore or Fastly edge in front of it then leaves
   * `/wp-admin` and `/wp-login.php` open, so its owner can sign in, and still blocks every other
   * probe path (`/xmlrpc.php` too, unless the plan's `security.wordpressXmlrpc` leaves it open,
   * T8315). Absent or false: the rule blocks them all.
   */
  wordpress?: boolean;
  /**
   * Cloudflare's IP ranges (IPv4, then IPv6, from Cloudflare's API). When Cloudflare's proxy
   * serves the app's hostnames, a cloud firewall opens ports 80/443 only to them, and requests from
   * them carry the visitor's address in `CF-Connecting-IP`, which the server's proxy then uses as
   * the client's address: nginx in the app's site, Caddy in the edge's main configuration and the
   * app's site. Every app on a server should get the same ranges, since the edge's file is shared.
   */
  cloudflareRanges?: readonly string[] | undefined;
  /**
   * Compact-CIDR IP ranges of the active edge provider (for example Fastly's `/public-ip-list`
   * IPv4 + IPv6 CIDRs). When set, takes precedence over `cloudflareRanges` for cloud firewalls
   * (`http_allowed_cidrs`) and server reverse-proxy real-IP trust lists.
   */
  edgeRanges?: readonly string[] | undefined;
  /**
   * The SSH port on a server the user owns: the login port in public mode (the port this computer
   * and GitHub Actions connect to, which differs from sshd's when a router forwards it), sshd's
   * port in tunnel mode (from inspection, `sshd -T`). Default 22, must be an integer 1-65535. In
   * tunnel mode the tunnel routes the SSH hostname to `ssh://localhost:<port>`; in public mode the
   * deploy workflow's `ssh`/`scp` calls use it. The runbook's direct SSH commands use it in both
   * modes.
   */
  sshPort?: number;
  /**
   * The SSH port the deploy workflow connects to on each extra server the user owns, by its name
   * in `plan.servers` (from the server record); absent or 22 means the default. Each must be an
   * integer 1-65535, as {@link sshPort}.
   */
  serverSshPorts?: Readonly<Record<string, number>>;
  /**
   * The server's addresses from OpsCrew's local state (they are never in the plan), for the
   * runbook. The runbook leaves them out when the domain is behind Cloudflare's proxy.
   */
  serverIpv4?: string;
  serverIpv6?: string;
  /** The project's folder `~/.opscrew/projects/<id>/`, which the runbook names; never an absolute path. */
  projectId?: string;
  /**
   * For a promoted environment: the `cicd.branch` of the environment that builds the images it is
   * promoted with (the first of its sources that follows a branch). Its workflow's verify job
   * requires the image's build run on that branch. Absent for a plan that follows a branch.
   */
  builderBranch?: string | undefined;
  /**
   * For a promoted environment on Cloudflare's hosting: the `cicd.workflowPath` of the environment
   * that builds the sites it is promoted with (the first of its sources that follows a branch, as
   * for {@link builderBranch}). Its deploy job requires the build's run to be of that workflow.
   * Absent for a plan that follows a branch.
   */
  builderWorkflowPath?: string | undefined;
  /**
   * The folders of the repository's other apps (`appsOf`'s `dir`). The deploy workflow of an app
   * at the repository root leaves them out of its push filter unless its `app.sharedPaths` names
   * them, so a change to another app alone does not deploy it.
   */
  otherAppDirs?: readonly string[] | undefined;
  /**
   * The build's ignore file as the render read it from the repository (FR-7710, FR-7711):
   * `<Dockerfile>.dockerignore`, else `<context>/.dockerignore` (Railpack: only the latter), with
   * its SHA-256 (of its bytes without carriage returns) and text, or `absent` at the path the build
   * would read. Only its rules and SHA-256 reach the workflow. Absent for Buildpacks and for a target with no server workflow.
   */
  buildIgnore?: { path: string; sha256: string; text: string } | { path: string; absent: true };
  /**
   * `<context>/railpack.json` of a Railpack build as the render read it: its SHA-256 (of its bytes
   * without carriage returns), or `absent` (FR-7711). Absent for another builder.
   */
  railpackConfig?: { sha256: string } | { absent: true };
  /**
   * Which sides the root module contains during a move (`opscrew retarget`), from `moveLayout`.
   * Without it the root module deploys `plan.target` as `module "server"`.
   */
  layout?: InfraLayout;
  /**
   * While a site moves between Cloudflare's hosting and GitHub Pages (`opscrew retarget`): the
   * root holds the Worker as a shell without custom domains beside GitHub Pages' DNS records, in
   * one root and state. Without it the root deploys `plan.target`.
   */
  siteMove?: true;
  /**
   * During a move with a Portainer side whose DNS records are still the user's (`web.records`
   * not true): the Cloudflare ids of those records, which the move's root adopts into
   * `module "dns"` with `import` blocks. `a` is the domain's A record, `aaaa` its AAAA record and
   * `www` the `www.` CNAME, each only when it exists and the root renders that record. The agents
   * read them through the Cloudflare connector.
   */
  adoptRecords?: { a: string; aaaa?: string; www?: string } | undefined;
  /**
   * The app's server hosts this app alone (always so on a cloud server) and the app's private
   * network has devices: Beszel's hub and Portainer's web UI, whose files every app on a server
   * shares, are then also published on the app's server's private address. Default false, so the
   * dashboards' files stay the same from every app's plan.
   */
  dashboardsOnNetwork?: boolean | undefined;
  /**
   * OpsCrew's agent for the hosted dashboard (ADR 0036): `on` when the environment has its token
   * and the repository its URL; `removed` when it had the agent before (the committed workflow has
   * its lines), so the deploy removes it and its `agent.env`; absent renders exactly what it did
   * before.
   */
  serverAgent?: "on" | "removed" | undefined;
  /**
   * Game-server action agent (ADR 0043): `removed` when the environment had `gameServer.agent`
   * enabled before and later removed the entire `gameServer` block from `plan.yaml`, so the next
   * deploy stops and removes the agent containers and `game-agent.env` cleanly; absent keeps
   * non-game-server snapshots byte-identical.
   */
  gameAgent?: "removed" | undefined;
  /**
   * Ordered, reversible cutover stage for managed provider load balancers (`scaling.loadBalancer.kind`
   * `"provider"`, Feature 058, Constitution I):
   * - `"prepare"` (default when no LB is recorded as active yet): create the load balancer and
   *   private-network/firewall attachments while DNS and front-server balancing stay on `app`.
   * - `"active"`: DNS points at the managed load balancer and the front-server edge balancer retires.
   * - `"rollback"`: restore DNS and front-server edge balancing back to `app` while keeping the
   *   load balancer alive until the next approved plan removes it (`"edge"`).
   * - `"edge"`: omit the managed load balancer module (removing it if previously created).
   * - `"join"`: no load balancer yet. Running servers still have to join the provider's private
   *   network, which restarts them there, one at a time (126, FR-12605).
   */
  loadBalancerStage?: LoadBalancerStage | undefined;
  /**
   * The servers this run puts in the provider's private network behind a managed load balancer,
   * besides those the plan records as joined (126).
   */
  privateNetworkJoin?: readonly string[] | undefined;
  /**
   * Health-check gate cutover stage when adding kept-server autoscaling to an already-active
   * provider load balancer (Feature 112): `"prepare"` opens `:18091` on firewalls and Compose
   * while keeping the load balancer checking `:18090` until a deploy publishes `:18091`;
   * `"active"` switches the load balancer's health check to `:18091`.
   */
  loadBalancerHealthGate?: "prepare" | "active" | undefined;
}

/** A stage of the cutover to or from a managed load balancer; see `RenderContext`. */
export type LoadBalancerStage = "join" | "prepare" | "active" | "rollback" | "edge";

/**
 * The sides of the root module while a deployment moves (`opscrew retarget`). Each slot holds a
 * side: a server OpsCrew creates is its server module; a server the user owns and a Portainer
 * environment are an address, `server_ipv4`/`server_ipv6` in the `server` slot and
 * `previous_server_ipv4`/`previous_server_ipv6` in the `server_previous` slot, which the CLI
 * passes as `TF_VAR_*` (never in `terraform.tfvars.json`).
 */
export interface InfraLayout {
  /** The `server` slot and the target it holds; absent when the configuration has none. */
  server?: LayoutSide;
  /** The `server_previous` slot: the side being replaced. */
  previous?: LayoutSide;
  /** A `moved` block for the moves-only plans (rename before creating, rename back on abort). */
  moved?: { from: ServerModule; to: ServerModule };
  /** The slot the DNS module and the `server_*` outputs follow (the one that gets traffic). */
  live: ServerModule;
  /** Every provider whose `required_providers` entry, provider block and module are rendered. */
  providers: readonly CloudProvider[];
  /**
   * The provider of a lost server OpsCrew created (feature 105), which was never renamed: what it
   * left behind is in the state at `module.server`, where the new server goes, on the same provider
   * too.
   */
  lost?: CloudProvider;
  /**
   * The new side's provider, while the root module still holds the deploy key (and app tag) that
   * only servers the user gave up shared there (feature 105). The new server takes them from the
   * root, and they move into its module once the old side leaves it: a provider refuses the same
   * key twice.
   */
  keptShared?: CloudProvider;
  /**
   * The app's domain still leads to the cloud that the app leaves (feature 104), whose record is in
   * no state of this root: the root has none of the app's DNS records yet.
   */
  holdDns?: true;
}

/**
 * A side of a move: a server OpsCrew creates, a server the user owns (public mode) or a Portainer
 * environment without a Cloudflare Tunnel.
 */
export type LayoutSide = CloudDeployTarget | OwnDeployTarget | PortainerDeployTarget;

/** The two slots of a root module during a move, named after their server modules. */
export type ServerModule = "server" | "server_previous";
