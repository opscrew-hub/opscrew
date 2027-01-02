import { PoolRecipeSchema, WorkerAutoscalePolicySchema } from "@opscrew/controllers";
import { isRepositoryAddress, isSharedKeyTool, type SharedKeyTool } from "@opscrew/core";
import { z } from "zod";
import {
  ECDSA_HOST_KEY_TYPES,
  HOST_SYSCTL_KEYS,
  HOSTNAME_RE,
  MAX_COMPOSE_BYTES,
  MAX_RECIPE_FILE_BYTES,
  PLATFORM_RUNNER_IDS,
  StorageRootSchema,
} from "./constants";
import { canonicalIpv4Cidr, canonicalSshSource } from "./ip-parse";
import type { RemovedRunnerKey, RunnerGpgKey } from "./runner-keys";
import { DesiredTuningSchema } from "./tuning-settings";

/** Version of the host plan format (`HostPlan.schemaVersion`). */
export const HOST_PLAN_SCHEMA_VERSION = 1;

/**
 * Host steps in the order a setup plan runs them. `deploy-key`, `app-dirs`, `app-record`,
 * `github-runner`, `tunnel-connector`, `network`, `network-filter` and `grant` are the app's own;
 * `edge` only appears in a teardown (the edge goes with the last app). `drills` is the app's own
 * too, planned from `DesiredHost.drills` (and removed by a teardown). `check-key`, `monitoring`,
 * `beszel` and `alloy` are planned by `planAddon` (and removed by a teardown), `previews` by
 * `planAddon` alone, `network`, `network-filter` and, before them, `admin-ports` (a native game's
 * admin pages) by `planNetwork` (and removed by a teardown or an undo), `public-ssh` by `planPublicSsh`, `grant` by `planGrant`, and `uptime-report` by
 * `planUptimeReport` (and removed by a teardown or an undo). `data-volume` is planned by
 * `planDataVolume` alone: a storage server's volume, or the user's folder for it (feature 076);
 * `storage` by `planStorage` alone: the storage server's SFTP login and storage edge, after it.
 * `deploy-secrets` is planned by `planDeploySecrets` alone (feature 122).
 */
export const HOST_STEP_IDS = [
  "package-repair",
  "docker",
  "docker-daemon",
  "deploy-user",
  "deploy-key",
  "sshd",
  "ufw",
  "ssh-firewall",
  "server-firewall",
  "private-interface",
  "web-filter",
  "network",
  "network-filter",
  "admin-ports",
  "tailscale-mesh",
  "public-ssh",
  "fail2ban",
  "unattended-upgrades",
  "sysctl",
  "ipv6-forwarding",
  "runtime-dirs",
  "app-dirs",
  "app-record",
  "dns-updater",
  "drills",
  "data-volume",
  "data-crypt",
  "storage",
  "github-runner",
  "platform-runner",
  "runner-sops",
  "edge",
  "tunnel-connector",
  "portainer",
  "check-key",
  "unlock-key",
  "postgres-cold-fence",
  "uptime-report",
  "dnssrv-acme-tls",
  "previews",
  "monitoring",
  "beszel",
  "alloy",
  "gitea",
  "headscale",
  "game-agent",
  "game-migrate",
  "linuxgsm",
  "steam-login",
  "deploy-secrets",
  "mailcow-install",
  "mailcow-admin",
  "mailcow-open",
  "mailcow-snapshots",
  "mailcow-restore",
  "copy-control",
  "crash-loop",
  "pool",
  "pool-rehearsal",
  "autoscale",
  "autoscale-pool",
  "grant",
  "canary-rollout",
] as const;

export type HostStepId = (typeof HOST_STEP_IDS)[number];

export const HostStepIdSchema = z.enum(HOST_STEP_IDS);

/** A host plan's space-separated parameter read back as its words. */
export const spaceList = z
  .string()
  .transform((text) => text.split(" ").filter((item) => item !== ""));

/** An OpsCrew app name, as plan-schema allows it. */
export const AppNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, {
  message: "must be lower-case letters, digits and dashes",
});

/** The id of the project folder an app on the server belongs to (its record names it). */
export const ProjectIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);

/** A lower-case domain name such as `shop.example.com`. */
export const HostnameSchema = z.string().regex(HOSTNAME_RE, {
  message: "must be a lower-case domain name such as shop.example.com",
});

/**
 * How an app is served, which sets the server's firewall stance: `public` (DNS only: the web
 * ports open to everyone), `web-filter` (behind Cloudflare's proxy: the web ports open to
 * Cloudflare's addresses only) or `tunnel` (through a Cloudflare Tunnel: no web port open).
 */
export const AccessModeSchema = z.enum(["public", "web-filter", "tunnel"]);
export type AccessMode = z.infer<typeof AccessModeSchema>;

/** A Compose service name. */
export const ServiceNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,62}$/, {
  message: "must be a Compose service name",
});

/** One of the app's servers, as plan-schema names it: `app`, or an extra server's name. */
export const ServerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,14}$/, {
  message: "must be a server's name such as app or monitoring",
});

/**
 * A file of the monitoring stack, by its path in the stack's folder (`compose.yaml`,
 * `grafana/dashboards/servers.json`): names of letters, digits, `.`, `_` and `-` that start with a
 * letter or digit, at most five deep, so never `..` or a dot-file.
 */
export const StackPathSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,4}$/, {
    message: "must be a path in the stack's folder such as grafana/dashboards/servers.json",
  });

/**
 * A file of a preview recipe, by its path in the recipe's folder (`bin/opscrew-preview`,
 * `template/edge/sites/shop-preview-pr-@N@.caddy`): names of letters, digits, `@`, `.`, `_` and
 * `-` that start with a letter, digit or `@`, at most six deep, so never `..` or a dot-file.
 */
export const RecipePathSchema = z
  .string()
  .regex(/^[A-Za-z0-9@][A-Za-z0-9@._-]{0,99}(\/[A-Za-z0-9@][A-Za-z0-9@._-]{0,99}){0,5}$/, {
    message: "must be a path in the recipe's folder such as template/compose.yaml",
  });

/** An environment variable's name, as a preview value's (`DATABASE_URL`). */
export const EnvNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, {
  message: "must be an environment variable's name such as API_KEY",
});

/** A file `renderAddon` renders, at the root of the add-on's folder (`compose.yaml`). */
export const AddonFileNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

/** A pinned Portainer CE version. */
export const PortainerVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/, {
  message: "must be a pinned version such as 2.33.1",
});

const HostStepSchema = z.strictObject({
  id: HostStepIdSchema,
  /** Plain English, e.g. "Install Docker Engine 28.x from Docker's repository". */
  title: z.string().min(1),
  state: z.enum(["in-place", "change", "blocked"]),
  /** `shared` by every OpsCrew app on the server, or `app`: the plan's app's own. */
  scope: z.enum(["shared", "app"]),
  /** Why it is blocked, or what is already there. */
  reason: z.string().optional(),
  /** Non-secret parameters the step's script uses (ports, user names, versions). */
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});
export type HostStep = z.infer<typeof HostStepSchema>;

const HostFindingSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  hint: z.string(),
});
export type HostFinding = z.infer<typeof HostFindingSchema>;

/** zod schema for a saved host plan (unknown keys are refused so the hash covers everything). */
export const HostPlanSchema = z.strictObject({
  schemaVersion: z.literal(HOST_PLAN_SCHEMA_VERSION),
  /** `join`: a first app authorizes a second app's deploy key from its join request (095). */
  purpose: z.enum(["setup", "teardown", "undo", "canary", "join"]),
  /** The app the plan is for; "" for a plan that is no one app's (an undo, a runner machine's). */
  app: z.string().max(64),
  steps: z.array(HostStepSchema),
  findings: z.array(HostFindingSchema),
  deleteData: z.boolean().optional(),
  /**
   * The other apps set up on the server when the plan was made (by name, with their deploy keys).
   * The apply refuses the plan when they changed since: the shared parts, the deploy keys and the
   * edge were planned for them.
   */
  otherApps: z.array(z.strictObject({ app: z.string(), deployKey: z.string() })).optional(),
});
export type HostPlan = z.infer<typeof HostPlanSchema>;

/** Single-line OpenSSH public key (`type base64 [comment]`); never a private key. */
const PUBLIC_KEY_RE =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^\r\n\0]{0,200})?$/;

/** One OpenSSH public key line (`type base64 [comment]`), never a private key. */
export const PublicKeyLineSchema = z
  .string()
  .regex(PUBLIC_KEY_RE, { message: "must be one OpenSSH public key line" });

/** A rendered file's text: non-empty, without NUL bytes, at most `max` bytes. */
export function textUpTo(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((text) => !text.includes("\0"), { message: "must not contain NUL bytes" });
}

/** A rendered Compose file: at most 16 KiB. */
export const ComposeTextSchema = textUpTo(MAX_COMPOSE_BYTES);

/** A Cloudflare Tunnel id (a UUID; not secret). */
export const TunnelIdSchema = z.string().regex(/^[0-9A-Fa-f-]{8,64}$/, {
  message: "must be a Cloudflare Tunnel id",
});

/** A GitHub repository's URL, `https://github.com/<owner>/<repo>`. */
export const GitHubRepositoryUrlSchema = z
  .string()
  .regex(/^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, {
    message: "must be https://github.com/<owner>/<repo>",
  });

/**
 * An https URL a self-hosted runner registers with, on a Git host whose names need no escape (a
 * GitLab project's groups included).
 */
const OTHER_REPOSITORY_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]{1,255}){2,21}$/;

/**
 * The project's repository: `https://github.com/<owner>/<repo>`, or the URL of a repository on
 * another Git host (`https://<host>/<path>`, a space in a name as `%20`: `isRepositoryAddress`).
 */
export const RepositoryUrlSchema = z
  .string()
  .max(2048)
  .refine(
    (url) =>
      /^https:\/\/github\.com(?:[/:]|$)/i.test(url)
        ? GitHubRepositoryUrlSchema.safeParse(url).success
        : isRepositoryAddress(url),
    { message: "must be https://github.com/<owner>/<repo>, or https://<host>/<path> elsewhere" },
  );

/** A GitHub repository as `<owner>/<repo>` (the check key's comment names it). */
export const RepositoryNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, {
    message: "must be a GitHub repository as <owner>/<repo>",
  });

/** A name in a project's path on GitLab: no special characters at its ends or of two kinds in a row. */
const PATH_NAME = "[A-Za-z0-9]+(?:(?:[._]|__|-+)[A-Za-z0-9]+)*";

/**
 * The repository whose change requests get previews (the preview key's comment names it): as
 * {@link RepositoryNameSchema}, or a project in groups and up to 20 subgroups, each name as GitLab
 * allows it (https://docs.gitlab.com/user/reserved_names/) and its registry can hold it.
 */
export const PreviewRepositorySchema = z
  .string()
  .max(1024)
  .refine(
    (path) =>
      RepositoryNameSchema.safeParse(path).success ||
      new RegExp(`^${PATH_NAME}(?:/${PATH_NAME}){1,21}$`).test(path),
    { message: "must be the repository's path: <owner>/<repo>, or <group>/<subgroup>/<project>" },
  );

/**
 * The two URLs name one repository: owner and repository names ignore case on every platform, and
 * so does an escape's hex.
 */
export function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * The app's GitHub Actions runner on the server (`DesiredHost.runner`): the pinned release, its
 * archive's SHA-256, and how it registers with the repository. Never a token: the registration
 * token is fetched while the plan is applied (`ApplyOptions.runnerToken`).
 */
export const DesiredRunnerSchema = z.strictObject({
  /** `opscrew-<app>-<env>`: the deploy job asks for it with `runs-on`. */
  label: z.string().regex(/^opscrew-[a-z0-9][a-z0-9-]{0,80}$/, {
    message: "must be opscrew- followed by lower-case letters, digits and dashes",
  }),
  /** `<host>-<app>-<env>`: the runner's name on GitHub. */
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, {
    message: "must be letters, digits, dots, dashes and underscores",
  }),
  repositoryUrl: GitHubRepositoryUrlSchema,
  version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/, {
    message: "must be a pinned version such as 2.338.0",
  }),
  /** The release archive's URL, from the pin (`TOOLS.githubRunner` in `@opscrew/iac-templates`). */
  url: z
    .string()
    .regex(
      /^https:\/\/github\.com\/actions\/runner\/releases\/download\/v[0-9.]+\/actions-runner-linux-(?:x64|arm64)-[0-9.]+\.tar\.gz$/,
      { message: "must be a release archive of github.com/actions/runner" },
    ),
  /** The archive's SHA-256, checked on the server before anything in it runs. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/, { message: "must be a SHA-256 in lower-case hex" }),
  /** The release archive for the server's architecture. */
  asset: z.enum(["linux-x64", "linux-arm64"]),
});
export type DesiredRunner = z.infer<typeof DesiredRunnerSchema>;

const RunnerSha256Schema = DesiredRunnerSchema.shape.sha256;
const RunnerVersionSchema = DesiredRunnerSchema.shape.version;

/**
 * The runner of a Git platform other than GitHub (`DesiredHost.runner`, step `platform-runner`):
 * the pinned release (`PLATFORM_RUNNERS` in `@opscrew/iac-templates`) and how it registers with
 * the repository. Never a token: `ApplyOptions.platformRunner` fetches it while the plan is applied.
 */
export const DesiredPlatformRunnerSchema = z.strictObject({
  /** The Git platform's id; `PLATFORM_RUNNER_KINDS` says how each one's runner is set up. */
  platform: z.enum(PLATFORM_RUNNER_IDS),
  /** `opscrew-<app>-<env>`: the only label (GitLab: tag) the runner takes jobs of. */
  label: DesiredRunnerSchema.shape.label,
  name: DesiredRunnerSchema.shape.name,
  repositoryUrl: z.string().max(2048).regex(OTHER_REPOSITORY_RE, {
    message: "must be https://<host>/<path>",
  }),
  /** Where the runner connects to: the Git host's address, `https://<host>`. */
  instanceUrl: z.string().regex(/^https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/, {
    message: "must be https://<host>",
  }),
  version: RunnerVersionSchema,
  asset: DesiredRunnerSchema.shape.asset,
  url: z
    .string()
    .regex(
      /^https:\/\/(?:gitlab-runner-downloads\.s3\.amazonaws\.com|code\.forgejo\.org\/forgejo\/runner\/releases\/download|gitea\.com\/gitea\/runner\/releases\/download)\/v[A-Za-z0-9./-]+$/,
      { message: "must be a release of the platform's official runner" },
    ),
  sha256: RunnerSha256Schema,
  /** The Node.js for the jobs' JavaScript actions, where the runner brings none. */
  node: z
    .strictObject({
      version: RunnerVersionSchema,
      url: z
        .string()
        .regex(/^https:\/\/nodejs\.org\/dist\/v[0-9.]+\/node-v[A-Za-z0-9.-]+\.tar\.xz$/, {
          message: "must be a release archive of nodejs.org",
        }),
      sha256: RunnerSha256Schema,
    })
    .optional(),
  /**
   * The ids under which the Git host lists runners of this name; absent when nobody asked it. A
   * runner on the server whose own id is not among them is registered again.
   */
  listedIds: z.array(z.number().int().positive()).optional(),
});
export type DesiredPlatformRunner = z.infer<typeof DesiredPlatformRunnerSchema>;

/** The app's runner: GitHub's (no `platform`), or another Git platform's. */
export const AnyRunnerSchema = z.discriminatedUnion("platform", [
  DesiredRunnerSchema.extend({ platform: z.undefined().optional() }),
  DesiredPlatformRunnerSchema,
]);
export type AnyRunner = z.infer<typeof AnyRunnerSchema>;

/**
 * The runner's pinned `sops` binary and local age key (`runner-sops` step, feature 116, FR-11608,
 * D5, D7). The age key is generated on the runner itself and never carried in the plan.
 */
export const DesiredRunnerSopsSchema = z.strictObject({
  version: RunnerVersionSchema,
  url: z
    .string()
    .regex(
      /^https:\/\/github\.com\/getsops\/sops\/releases\/download\/v[0-9.]+\/sops-v[0-9.]+\.linux\.(?:amd64|arm64)$/,
      { message: "must be a Linux release binary of github.com/getsops/sops" },
    ),
  sha256: RunnerSha256Schema,
  arch: z.enum(["amd64", "arm64"]),
});
export type DesiredRunnerSops = z.infer<typeof DesiredRunnerSopsSchema>;

/**
 * What names a key that everyone who reads a file holds (feature 127): its public half (33 bytes,
 * dotenvx) or the SHA-256 of its key file (git-crypt).
 */
export const RunnerKeyIdSchema = z.string().regex(/^(?:0[23])?[0-9a-f]{64}$/);

/** A tool whose files are all opened with one key that everyone who reads them holds. */
export const SharedKeyToolSchema = z.custom<SharedKeyTool>(
  (tool) => typeof tool === "string" && isSharedKeyTool(tool),
  { message: "must be a tool whose files are opened with one shared key" },
);

/**
 * What a runner opens the app's encrypted file with (`runner-sops` step): SOPS, or one of the keys of
 * `runner-keys.ts` (feature 127, D5). A plan names a `given` key and never holds it.
 */
export const DesiredRunnerKeySchema = z.union([
  DesiredRunnerSopsSchema,
  z.strictObject({ kind: z.literal("age") }),
  z.strictObject({ kind: z.literal("gpg") }),
  z.strictObject({
    kind: z.literal("given"),
    tool: SharedKeyToolSchema,
    id: RunnerKeyIdSchema,
  }),
  z.strictObject({ kind: z.literal("keep") }),
]);
export type DesiredRunnerKey = z.infer<typeof DesiredRunnerKeySchema>;

/** More SSH sources (`sshFrom`) than anyone names by hand. */
export const MAX_SSH_SOURCES = 32;

/** The algorithm of the host key a project pinned (its known_hosts holds it). */
const HostKeyTypeSchema = z.enum(["ssh-ed25519", "ssh-rsa", ...ECDSA_HOST_KEY_TYPES]);

/** An IPv4 or IPv6 address or network that may reach a runner machine's SSH (`sshFrom`). */
const SshSourceSchema = z.string().refine((text) => canonicalSshSource(text) !== null, {
  message:
    "must be an IPv4 or IPv6 address or network such as 203.0.113.7, 198.51.100.0/24 or 2001:db8::/32",
});

/**
 * A runner machine's part of the project (`planRunnerHost`): the project's repository, and the
 * runners of the environments the plan names, each by its app name (`<app>-<env>`): installed
 * with `runner`, removed without. Runners it does not name are left alone.
 */
export const DesiredRunnerHostSchema = z
  .strictObject({
    /** A runner folder whose `.opscrew-runner` names another repository is never touched. */
    repositoryUrl: RepositoryUrlSchema,
    runners: z.array(
      z.strictObject({
        app: AppNameSchema,
        runner: AnyRunnerSchema.optional(),
        sops: DesiredRunnerKeySchema.optional(),
      }),
    ),
    /**
     * The machine's hardening, off by default and each part on its own (FR-1536). A part the
     * machine has from OpsCrew and `harden` leaves out is removed. `ssh`: the own server's SSH
     * hardening (key-only logins, no root login), with its automatic undo. `firewall`: OpsCrew's
     * nftables table `inet opscrew`, which lets only `sshFrom` reach port 22 (no default: a guess
     * at this computer's address could lock the user out when it changes).
     */
    harden: z
      .strictObject({
        ssh: z.literal(true).optional(),
        firewall: z
          .strictObject({ sshFrom: z.array(SshSourceSchema).min(1).max(MAX_SSH_SOURCES) })
          .optional(),
      })
      .optional(),
    /** The pinned host key's algorithm; needed with `harden.ssh` (see `DesiredHost.hostKeyType`). */
    hostKeyType: HostKeyTypeSchema.optional(),
  })
  .refine((host) => host.harden?.ssh !== true || host.hostKeyType !== undefined, {
    message: "is needed to harden SSH",
    path: ["hostKeyType"],
  })
  .refine((host) => new Set(host.runners.map((item) => item.app)).size === host.runners.length, {
    message: "must name each app once",
    path: ["runners"],
  })
  .refine(
    (host) =>
      host.runners.every(
        (item) =>
          item.runner === undefined ||
          sameRepository(item.runner.repositoryUrl, host.repositoryUrl),
      ),
    { message: "must be the project's repository", path: ["runners"] },
  );
export type DesiredRunnerHost = z.infer<typeof DesiredRunnerHostSchema>;

/** A SHA-256 in lower-case hex. */
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, {
  message: "must be a SHA-256 in lower-case hex",
});

/**
 * The address updater of a home app with its DNS on Cloudflare (`DesiredHost.dnsUpdater`): the
 * zone, the record name (`dns.domain`), whether it is proxied, and the families it keeps (A for
 * `ipv4`, AAAA for `ipv6`). `tokenSha256`: the SHA-256 of the token supplied at apply
 * (`ApplySecrets.dnsUpdaterToken`), which the server's file must then hold; absent, the token file
 * on the server stays, and a server without one blocks the step.
 */
export const DesiredDnsUpdaterSchema = z
  .strictObject({
    zoneId: z.string().regex(/^[0-9a-f]{32}$/, { message: "must be a Cloudflare zone id" }),
    name: HostnameSchema,
    proxied: z.boolean(),
    ipv4: z.boolean(),
    ipv6: z.boolean(),
    tokenSha256: Sha256Schema.optional(),
  })
  .refine((updater) => updater.ipv4 || updater.ipv6, {
    message: "must keep an A or an AAAA record",
    path: ["ipv4"],
  });
export type DesiredDnsUpdater = z.infer<typeof DesiredDnsUpdaterSchema>;

/** The uptime Worker's report address: `https://opscrew-uptime.<account subdomain>.workers.dev/report`. */
export const UPTIME_REPORT_URL_RE =
  /^https:\/\/opscrew-uptime\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev\/report$/;

/**
 * An uptime entry's id, `<owner>/<repo>/<app>/<env>` (`acme/shop/shop/prod`), with an owner that
 * has slashes or spaces encoded (`acme.2FMy.20Project/web/shop/prod`, the Cloudflare connector's
 * `uptimeRepository`).
 */
export const UPTIME_ENTRY_RE =
  /^[A-Za-z0-9._][A-Za-z0-9._-]{0,399}\/[A-Za-z0-9._-]{1,400}\/[a-z0-9][a-z0-9-]{0,40}\/[a-z0-9][a-z0-9-]{0,40}$/;

/**
 * The longest credential name the uptime report dates, so the largest report fits the Worker's
 * body; the agents leave a longer one out.
 */
export const UPTIME_REPORT_NAME_MAX = 128;

/**
 * A credential's name in the rotation record, a copy of plan-schema's `CredentialNameSchema`: a
 * lower-case name (`deploy-key`), optionally followed by `:` and a part (`app:SECRET_KEY_BASE`,
 * `grant:laptop/cache`), of at most {@link UPTIME_REPORT_NAME_MAX} characters.
 */
const CredentialNameSchema = z
  .string()
  .max(UPTIME_REPORT_NAME_MAX, { message: `must be at most ${UPTIME_REPORT_NAME_MAX} characters` })
  .regex(/^[a-z][a-z0-9-]*(?::[A-Za-z0-9_./-]+)?$/, {
    message: "must be a credential's name such as deploy-key or app:SECRET_KEY_BASE",
  });

/**
 * One environment's uptime report from this server (`planUptimeReport`, feature 046): the
 * Worker's report address, the entry's id, the server's id in the scheduled check (never an
 * address), the drill schedule while the app has scheduled restore drills, the hostnames whose
 * certificates this server serves for the app, the check's thresholds, and, with the credentials'
 * ages on, each credential's name, date and where the date comes from (names and dates only,
 * never a value) and `maxAgeDays`. `keySha256` is the SHA-256 of the environment's report key
 * (64 hex characters), which reaches the server only at apply time
 * (`ApplySecrets.uptimeReportKey`).
 */
export const DesiredUptimeReportSchema = z.strictObject({
  url: z.string().regex(UPTIME_REPORT_URL_RE, {
    message: "must be the uptime Worker's report address on workers.dev",
  }),
  entry: z.string().regex(UPTIME_ENTRY_RE, { message: "must be <owner>/<repo>/<app>/<env>" }),
  server: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, {
    message: "must be the server's id in the scheduled check",
  }),
  drill: z.enum(["weekly", "daily"]).optional(),
  hosts: z
    .array(HostnameSchema)
    .max(40)
    .refine((hosts) => new Set(hosts).size === hosts.length, { message: "must name each once" }),
  thresholds: z
    .strictObject({
      diskWarn: z.number().int().min(1).max(100),
      diskHigh: z.number().int().min(1).max(100),
      certDays: z.number().int().min(1).max(365),
    })
    .refine((t) => t.diskWarn <= t.diskHigh, { message: "diskWarn must not exceed diskHigh" }),
  credentials: z
    .strictObject({
      maxAgeDays: z.number().int().min(1).max(3650),
      dates: z
        .array(
          z.strictObject({
            name: CredentialNameSchema,
            at: z.iso.datetime(),
            source: z.enum(["made", "rotated", "first-deploy"]),
          }),
        )
        .max(64)
        .refine((dates) => new Set(dates.map((date) => date.name)).size === dates.length, {
          message: "must name each credential once",
        }),
    })
    .optional(),
  keySha256: Sha256Schema,
});
export type DesiredUptimeReport = z.infer<typeof DesiredUptimeReportSchema>;

/** The plan's `deploy.healthTimeoutSeconds`, as plan-schema allows it. */
export const HealthTimeoutSecondsSchema = z.number().int().min(60).max(900);

/**
 * Desired one-time crash-loop rollback controller on this server (`DesiredHost.crashLoop`,
 * ADR 0042 Follow-up PR 3 and Feature 115 multi-server extension). Every bound is hashed into
 * `hostPlanHash`. Single-server inputs omit `copies` and keep identical schemas and hashes
 * (SC-11504).
 */
export const DesiredCrashLoopCopySchema = z.strictObject({
  name: ServerNameSchema,
  address: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}$/),
  sshPort: z.number().int().min(1).max(65535).default(22),
  role: z.enum(["web", "worker"]),
  hostKey: z.string().min(1).optional(),
});
export type DesiredCrashLoopCopy = z.infer<typeof DesiredCrashLoopCopySchema>;

export const DesiredCrashLoopSchema = z
  .strictObject({
    environment: z.string().regex(/^[a-z][a-z0-9-]{0,15}$/, {
      message: "must be an environment name such as prod or staging",
    }),
    server: ServerNameSchema.default("app"),
    restartThreshold: z.number().int().min(2).max(20).default(3),
    observationWindowSeconds: z.number().int().min(60).max(3600).default(300),
    previousReleaseSource: z.literal("recorded-digest").default("recorded-digest"),
    timerIntervalSec: z.number().int().min(10).max(300).default(30),
    /** The plan's `deploy.healthTimeoutSeconds`: how much longer a rollback's start may take (#617). */
    healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional(),
    /** Pinned Node image (`node:24-alpine@sha256:...`) used to run the isolated decision container. */
    nodeImage: z.string().regex(/^[a-z0-9][a-z0-9._:/-]+@sha256:[0-9a-f]{64}$/, {
      message: "must be a pinned image digest (<repo>@sha256:<64 hex>)",
    }),
    /** Kept web and worker copy servers in switch order (Feature 115; omitted on single server). */
    copies: z.array(DesiredCrashLoopCopySchema).min(1).optional(),
    /** Load balancer kind for taking a crashing copy out of load (Feature 115 D5/FR-11508). */
    loadBalancerKind: z.enum(["edge", "provider"]).optional(),
    /** SHA-256 of the copy-control public key on `app` (required when `copies` is present). */
    copyKeySha256: Sha256Schema.optional(),
    /** Drain wait seconds after removing a copy from load. */
    drainSeconds: z.number().int().min(0).max(3600).optional(),
    /** Health check interval seconds (for provider LB drain wait). */
    healthCheckIntervalSeconds: z.number().int().min(5).max(300).optional(),
    /** Health check unhealthy retry count (for provider LB drain wait). */
    healthCheckRetries: z.number().int().min(1).max(10).optional(),
    /** App health path for copy health checks. */
    healthCheckPath: z.string().startsWith("/").optional(),
    /** Primary hostname for copy health checks. */
    primaryHost: z.string().min(1).optional(),
    /** Copy app-proxy port (default 18090). */
    copyProxyPort: z.number().int().min(1).max(65535).optional(),
  })
  .superRefine((d, ctx) => {
    if (d.copies !== undefined && d.copyKeySha256 === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["copyKeySha256"],
        message: "copyKeySha256 is required when copies are present",
      });
    }
    if (d.copies === undefined && d.copyKeySha256 !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["copyKeySha256"],
        message: "copyKeySha256 is only allowed when copies are present",
      });
    }
  });
export type DesiredCrashLoop = z.infer<typeof DesiredCrashLoopSchema>;
export type DesiredCrashLoopInput = z.input<typeof DesiredCrashLoopSchema>;

/**
 * The workers the controller scales on their queue (feature 100): the approved policy, the dated
 * costs, the copy servers' addresses, and how each worker's backlog command starts in its image.
 */
export const DesiredWorkerScalingSchema = z.strictObject({
  policy: WorkerAutoscalePolicySchema,
  costs: z.strictObject({
    monthlyTotal: z.number().finite().nonnegative(),
    workers: z.record(z.string(), z.number().finite().nonnegative()),
    currency: z.enum(["EUR", "USD"]),
  }),
  costsAsOf: z.string().min(1),
  servers: z
    .array(
      z.strictObject({
        name: ServerNameSchema,
        address: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}$/),
        sshPort: z.number().int().min(1).max(65535).default(22),
        hostKey: z.string().min(1).optional(),
      }),
    )
    .min(1),
  runs: z
    .array(
      z.strictObject({
        worker: z.string().regex(/^[a-z][a-z0-9-]*$/),
        /** The worker's `stopGraceSeconds`: how long Docker waits before it kills a stopped one. */
        graceSeconds: z.number().int().min(0).max(86_400),
        /** Compose's `entrypoint` and `command`, with `$` already written `$$`. */
        entrypoint: z.array(z.string()).optional(),
        command: z.array(z.string()).min(1),
      }),
    )
    .min(1),
});
export type DesiredWorkerScaling = z.infer<typeof DesiredWorkerScalingSchema>;

/**
 * Where the plan has its workers, scaled or not: its extra servers, and per enabled worker those
 * its copies run on (`app` is every worker's). A controller that is installed or removed stops a
 * worker's copy that an earlier recipe has anywhere else, and starts none there. A server that left
 * the plan is asked too, but may be gone. Absent: the installed recipe's servers all count.
 */
export const PlanCopiesSchema = z.strictObject({
  servers: z.array(ServerNameSchema),
  workers: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.array(ServerNameSchema)),
});
export type PlanCopies = z.infer<typeof PlanCopiesSchema>;

/**
 * The servers an app's pool may have (feature 100): what the program that creates and deletes them
 * holds itself to, with the app and its environment.
 */
export const DesiredPoolSchema = PoolRecipeSchema.omit({
  schemaVersion: true,
  controller: true,
  app: true,
  environment: true,
}).extend({
  /** What makes each of them one of the app's (T10020). */
  created: z.strictObject({
    /** The app's WireGuard interface on `app`. */
    interface: z.string().regex(/^wg-opscrew\d{1,5}$/),
    /** Their first-boot file, in which `app` fills in `CREATED_BOOT_FIELDS`. */
    firstBoot: z.string().min(1),
    servers: z
      .array(
        z.strictObject({
          name: ServerNameSchema,
          address: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}$/),
          /** `app`, or a worker's name. */
          service: z.string().regex(/^[a-z][a-z0-9-]*$/),
        }),
      )
      .min(1),
    /** Public keys of theirs that are given up: `app` makes new ones (`opscrew rotate network`). */
    retiredKeys: z.array(z.string().regex(/^[A-Za-z0-9+/]{43}=$/)).optional(),
  }),
});
export type DesiredPool = z.infer<typeof DesiredPoolSchema>;

/**
 * Desired bounded autoscaling controller on the app's primary server (`DesiredHost.autoscale`,
 * ADR 0042 Follow-up PR 6). Every bound, price table and date is hashed into `hostPlanHash`.
 */
const WebAutoscaleSchema = z.strictObject({
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,15}$/, {
    message: "must be an environment name such as prod or staging",
  }),
  server: ServerNameSchema.default("app"),
  poolMode: z.enum(["kept", "on-demand"]).optional(),
  billing: z.enum(["per-copy", "kept"]).default("kept"),
  statelessCopies: z.array(ServerNameSchema).min(1),
  minCopies: z.number().int().min(1).max(50),
  /** 1 only with `poolMode: "on-demand"`: no server is then made for a web copy. */
  maxCopies: z.number().int().min(1).max(50),
  cooldownSeconds: z.number().int().min(60).max(86_400).default(300),
  triggers: z
    .array(
      z.strictObject({
        metric: z.enum(["cpu_percent", "memory_percent"]),
        scaleOutAbove: z.number().finite().positive(),
        scaleInBelow: z.number().finite().nonnegative(),
        sustainedSeconds: z.number().int().min(0).max(3600).default(60),
      }),
    )
    .min(1)
    .max(5),
  monthlyBudgetCap: z.strictObject({
    amount: z.number().finite().positive(),
    currency: z.enum(["EUR", "USD"]),
  }),
  allowScaleInRemoval: z.boolean().default(false),
  pricing: z.union([
    z.strictObject({
      billing: z.literal("kept"),
      provider: z.string().min(1),
      serverType: z.string().min(1),
      monthlyTotal: z.number().finite().nonnegative(),
      currency: z.enum(["EUR", "USD"]),
      asOf: z.string().min(1),
    }),
    z.strictObject({
      billing: z.literal("per-copy"),
      provider: z.string().min(1),
      serverType: z.string().min(1),
      unitMonthlyCost: z.number().finite().positive(),
      fixedMonthlyCost: z.number().finite().nonnegative(),
      currency: z.enum(["EUR", "USD"]),
      asOf: z.string().min(1),
    }),
  ]),
  copies: z
    .array(
      z.strictObject({
        name: ServerNameSchema,
        address: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}$/),
        sshPort: z.number().int().min(1).max(65535).default(22),
        hostKey: z.string().min(1).optional(),
      }),
    )
    .min(1),
  drainSeconds: z.number().int().min(0).max(3600).default(15),
  healthCheckPath: z.string().startsWith("/").default("/"),
  healthCheckIntervalSeconds: z.number().int().min(5).max(300).default(10),
  /** Unhealthy check retries on a provider load balancer (Feature 112, plan.md D3). */
  healthCheckRetries: z.number().int().min(1).max(10).optional(),
  /** Load balancer kind when `"provider"` (omitted for `"edge"`, SC-11203). */
  loadBalancerKind: z.enum(["edge", "provider"]).optional(),
  /** The plan's `deploy.healthTimeoutSeconds`: how long a started copy may take (#617). */
  healthTimeoutSeconds: HealthTimeoutSecondsSchema.optional(),
  primaryHost: z.string().min(1).optional(),
  copyKeySha256: Sha256Schema,
  timerIntervalSec: z.number().int().min(10).max(3600).default(60),
  nodeImage: z.string().regex(/^[a-z0-9][a-z0-9._:/-]+@sha256:[0-9a-f]{64}$/, {
    message: "must be a pinned image digest (<repo>@sha256:<64 hex>)",
  }),
  workers: DesiredWorkerScalingSchema.optional(),
  planCopies: PlanCopiesSchema.optional(),
  /** The copies' servers are created on demand (`poolMode: "on-demand"`): the pool they come from. */
  pool: DesiredPoolSchema.optional(),
});

/** The controller of an app that scales only its workers: no web copy, no edge (feature 100). */
const WorkersOnlyAutoscaleSchema = WebAutoscaleSchema.pick({
  environment: true,
  server: true,
  copyKeySha256: true,
  timerIntervalSec: true,
  nodeImage: true,
  planCopies: true,
  pool: true,
}).extend({ workers: DesiredWorkerScalingSchema });

export const DesiredAutoscaleSchema = z
  .union([WebAutoscaleSchema, WorkersOnlyAutoscaleSchema])
  .superRefine((desired, ctx) => {
    const { pool } = desired;
    if ("copies" in desired && desired.maxCopies < 2 && desired.poolMode !== "on-demand") {
      ctx.addIssue({
        code: "custom",
        path: ["maxCopies"],
        message: 'must be at least 2, or poolMode "on-demand"',
      });
    }
    if ("copies" in desired && (desired.poolMode === "on-demand") !== (pool !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["pool"],
        message: 'must be there with poolMode "on-demand", and only then',
      });
    }
    if (pool === undefined) return;
    const copies = [
      ...("copies" in desired ? desired.copies : []),
      ...(desired.workers?.servers ?? []),
    ];
    for (const { name } of copies) {
      if (pool.slots.some((slot) => slot.name === name)) continue;
      ctx.addIssue({ code: "custom", path: ["pool", "slots"], message: `must have ${name}` });
    }
  });
export type DesiredAutoscale = z.infer<typeof DesiredAutoscaleSchema>;
export type DesiredWebAutoscale = z.infer<typeof WebAutoscaleSchema>;
export type DesiredAutoscaleInput = z.input<typeof DesiredAutoscaleSchema>;

/**
 * The app's scheduled restore drills (`DesiredHost.drills`, ADR 0034): `files`, the copy's files as
 * `drillRecipe` in `@opscrew/iac-templates` renders them, by path in `.drill-recipe/` of the app's
 * folder (`compose.yaml`, `app.env`, `services/<service>/<file>` and `schedule`, which says
 * `weekly` or `daily`; never `values.env`), each within 64 KiB; and `valuesSha256`, the SHA-256 of
 * the copy's `values.env` (`.env.preview`'s values, empty for none), which reaches the server only
 * at apply (`ApplySecrets.previewValues`).
 */
export const DesiredDrillsSchema = z
  .strictObject({
    files: z.record(RecipePathSchema, textUpTo(MAX_RECIPE_FILE_BYTES)),
    valuesSha256: Sha256Schema,
    storageRoot: StorageRootSchema.optional(),
  })
  .refine((drills) => drills.files["compose.yaml"] !== undefined, {
    message: "must hold the copy's compose.yaml",
    path: ["files"],
  })
  .refine((drills) => /^(weekly|daily)\n$/.test(drills.files.schedule ?? ""), {
    message: "must hold the schedule, weekly or daily",
    path: ["files", "schedule"],
  })
  .refine((drills) => drills.files["values.env"] === undefined, {
    message: "must leave values.env out: its values are supplied at apply",
    path: ["files"],
  });
export type DesiredDrills = z.infer<typeof DesiredDrillsSchema>;

/**
 * How a home app is served (`DesiredHost.home`, its record's `home`): `ipv4` false serves it over
 * IPv6 only. The apps on one server are all at home, served alike, or none is.
 */
export const HomeModeSchema = z.strictObject({ ipv4: z.boolean() });
export type HomeMode = z.infer<typeof HomeModeSchema>;

/** More IPv4 ranges than Cloudflare has ever published. */
export const MAX_WEB_FILTER_RANGES = 100;

/** An IPv4 network (Cloudflare's ranges). */
const Ipv4NetworkSchema = z.string().refine((text) => canonicalIpv4Cidr(text) !== null, {
  message: "must be an IPv4 network such as 173.245.48.0/20",
});

/** An IPv6 network (Cloudflare's ranges). */
const Ipv6NetworkSchema = z
  .string()
  .refine((text) => text.includes(":") && canonicalSshSource(text) !== null, {
    message: "must be an IPv6 network such as 2001:db8::/32",
  });

/** One plan-declared public port rule for ufw (`<port>/<tcp|udp>`, 1..65535). */
const PublicPortRuleSchema = z
  .string()
  .regex(/^[1-9]\d{0,4}\/(?:tcp|udp)$/, {
    message: "must be <port>/tcp or <port>/udp such as 25565/tcp",
  })
  .refine(
    (text) => {
      const port = Number(text.slice(0, text.indexOf("/")));
      return Number.isInteger(port) && port >= 1 && port <= 65535;
    },
    { message: "port must be between 1 and 65535" },
  );

export const DesiredHostSchema = z
  .strictObject({
    app: AppNameSchema,
    projectId: ProjectIdSchema,
    /**
     * The project's repository: a runner folder whose `.opscrew-runner` names another is never
     * replaced or removed.
     */
    repositoryUrl: RepositoryUrlSchema,
    /** The app's hostnames; no other app on the server may hold one of them. */
    hostnames: z.array(HostnameSchema).max(50),
    /** The app's backing services (plan.yaml's `services` names: db, cache ...), kept in its record. */
    services: z.array(ServiceNameSchema).max(50),
    /** The sum of the memory limits of the app's containers, in MB, kept in its record. */
    memoryMb: z.number().int().positive().max(1_048_576),
    admin: z.strictObject({
      user: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/),
      isRoot: z.boolean(),
    }),
    deploy: z.strictObject({
      user: z.literal("deploy"),
      publicKey: z
        .string()
        .regex(PUBLIC_KEY_RE, { message: "must be one OpenSSH public key line" }),
    }),
    sshPort: z.number().int().min(1).max(65535),
    /**
     * The algorithm of the server's host key the project pinned (its known_hosts and the deploy
     * secrets hold it). An ECDSA key keeps the ECDSA host key offered, so the pinned key still
     * works; otherwise only the ED25519 and RSA host keys are.
     */
    hostKeyType: HostKeyTypeSchema,
    access: z.enum(["public", "tunnel"]),
    /**
     * `false`: the app serves no web (a bot, a worker, a game, or an extra own server that runs
     * only services placed on it, never the edge). Its setup opens no web ports (80/443) in ufw,
     * and something already listening on them is no conflict; its record says so. Absent: as
     * `access` says.
     */
    web: z.literal(false).optional(),
    /** The desired game runs under OpsCrew's native LinuxGSM service. */
    linuxGsm: z.literal(true).optional(),
    /**
     * The app is a game in Docker: the `docker` step upgrades exactly Docker 29.4.2, in which
     * SteamCMD cannot use the network (#653). Absent for every other app and a native game.
     */
    dockerGame: z.literal(true).optional(),
    /**
     * The app is a mail server (feature 103), set up by its own host plan (`planMailcow`): it needs
     * the server to itself, and ufw stays as it is, since mailcow manages the firewall's rules.
     */
    mailServer: z.literal(true).optional(),
    /**
     * Plan-declared extra public TCP/UDP ports (`app.publicPorts`, feature 067) to open in ufw
     * as `<port>/<tcp|udp>` (marked with `opscrew-public-port`). Absent: none.
     */
    publicPorts: z
      .array(PublicPortRuleSchema)
      .max(32)
      .refine((rules) => new Set(rules).size === rules.length, {
        message: "must not list the same port and protocol twice",
      })
      .optional(),
    /**
     * A native game's LinuxGSM ports (`gameServer.linuxgsm.ports`, moved by its `portOffset`, as
     * `<port>/<tcp|udp>`), public and loopback-only alike (feature 094): its claim carries them, so
     * they are checked against the first app's ports and every record's. Only with `linuxGsm`.
     */
    linuxGsmPorts: z.array(PublicPortRuleSchema).max(17).optional(),
    /**
     * Where a native game's RCON answers on every address of the server (#600): the `ufw` step
     * opens nothing for it, and blocks while a rule of the user's lets every address in there.
     */
    rconPort: PublicPortRuleSchema.optional(),
    /**
     * `false`: public SSH is closed (`network.publicSsh: false`, the `public-ssh` step): SSH answers
     * on the private network's interface only, and the `ufw` step counts that interface's rule as
     * SSH being allowed instead of adding a public one. Absent: public SSH is open.
     */
    publicSsh: z.literal(false).optional(),
    /**
     * Tunnel mode: the app's own connector's Compose file as rendered by `@opscrew/iac-templates`
     * (`renderTunnelConnectorCompose`), run as the project `<app>-tunnel` in
     * `/srv/opscrew/cloudflared/<app>`. It reads `TUNNEL_TOKEN` from `tunnel.env` beside it, which
     * the adapter writes from the token supplied at apply. `tunnelId` (not secret) is recorded next
     * to the connector: a different id means a new tunnel, so its token is written again and the
     * connector restarted. Required when `access` is `tunnel`.
     */
    tunnel: z
      .strictObject({
        compose: ComposeTextSchema.refine((text) => text.includes("tunnel.env"), {
          message: "must read the token from tunnel.env",
        }),
        tunnelId: TunnelIdSchema,
      })
      .optional(),
    /**
     * Portainer CE, when on: the pinned version and its Compose files as rendered by
     * `renderPortainerCompose` (`initial` reads the one-time `./admin_password`, `final` does not).
     */
    portainer: z
      .strictObject({
        version: PortainerVersionSchema,
        compose: z.strictObject({
          initial: ComposeTextSchema.refine((text) => text.includes("admin_password"), {
            message: "must read the one-time admin_password file",
          }),
          final: ComposeTextSchema,
        }),
      })
      .optional(),
    /**
     * Only when the site is served directly behind Cloudflare's proxy (the user's explicit choice):
     * Cloudflare's current IPv4 ranges for the `web-filter` step, which lets only them reach the web
     * ports (80 and 443) Docker publishes. Without `ipv6` the site is published on IPv4 only in this
     * mode (nothing listens on IPv6 80/443). The plan stores them sorted and without duplicates, so
     * the same ranges in any order give the same plan hash.
     */
    webFilter: z
      .strictObject({
        ipv4: z.array(Ipv4NetworkSchema).min(1).max(MAX_WEB_FILTER_RANGES),
        /**
         * Cloudflare's current IPv6 ranges, only for a home server behind the proxy without IPv4:
         * the site is published on IPv6 too, and OpsCrew's nftables table `inet opscrew-web` lets
         * only these ranges reach the web ports over IPv6. Stored like `ipv4`.
         */
        ipv6: z.array(Ipv6NetworkSchema).min(1).max(MAX_WEB_FILTER_RANGES).optional(),
      })
      .optional(),
    /**
     * Kernel settings the app's services need (`vm.max_map_count` for the search engines), each
     * a minimum: the `sysctl` step writes them to `/etc/sysctl.d/90-opscrew.conf` and applies
     * them, keeping a value the server already has that is at least as high.
     */
    sysctl: z.partialRecord(z.enum(HOST_SYSCTL_KEYS), z.string().regex(/^\d{1,10}$/)).optional(),
    /**
     * The app's deploys make a Docker network with IPv6 for the reverse proxy or the public ports,
     * and Docker then turns IPv6 forwarding on for the whole server: the `ipv6-forwarding` step
     * asks for that. Without it a deploy leaves such a network without IPv6.
     */
    ipv6Forwarding: z.literal(true).optional(),
    /**
     * The settings of the whole server the user accepted (`plan.tuning`, feature 106), by name:
     * the `sysctl` step sets them. Absent: what the app asked for before is taken back.
     */
    tuning: DesiredTuningSchema.optional(),
    /**
     * The app's GitHub Actions runner (`runner: server`), installed by the `github-runner` step in
     * `/srv/runners/<app>` and run as deploy's systemd user service, or another Git platform's
     * runner, installed there the same way by the `platform-runner` step. Absent: a runner the app
     * has there is removed.
     */
    runner: AnyRunnerSchema.optional(),
    /**
     * What the runner opens `environment.encryptedEnvFile` with (`runner-sops`, features 116 and
     * 127). Absent: any `.sops` folder for this app's runner is removed.
     */
    sops: DesiredRunnerKeySchema.optional(),
    /**
     * A home app's address updater (DNS on Cloudflare), installed by the `dns-updater` step: its
     * timer keeps the app's A/AAAA records at this server's own address. Absent: an updater the app
     * has there is removed.
     */
    dnsUpdater: DesiredDnsUpdaterSchema.optional(),
    /**
     * Scheduled restore drills (`snapshots.drills.schedule`), installed by the `drills` step: the
     * copy's files in `.drill-recipe/` of the app's folder, `values.env` beside them, and the deploy
     * user's hourly line that runs `snapshot.sh drill scheduled`. Absent: the drills the app has
     * there are removed.
     */
    drills: DesiredDrillsSchema.optional(),
    /**
     * Root-owned game-server action agent bounds manifest (`/etc/opscrew/game-agent/<app>/bounds.json`,
     * ADR 0043 D1), bound into `hostPlanHash` so changing any bound requires a fresh approval.
     */
    gameAgent: z
      .strictObject({
        boundsJson: z.string().min(2),
        boundsSha256: Sha256Schema,
        allowedActions: z.array(z.string().min(1)).min(1),
      })
      .optional(),
    /**
     * Copy-control forced command (`/usr/local/sbin/opscrew-copy-control`) and its restricted
     * `authorized_keys` line on a copy server (ADR 0042 D4/D10). Refused on shared servers.
     */
    copyControl: z
      .strictObject({
        publicKey: PublicKeyLineSchema,
        scriptVersion: z.number().int().positive().optional(),
        scriptSha256: Sha256Schema.optional(),
      })
      .optional(),
    /**
     * One-time crash-loop auto-rollback controller (`crash-loop` step, ADR 0042 Follow-up PR 3).
     * Absent: any crash-loop controller the app has on this server is removed (keeping actions.log).
     */
    crashLoop: DesiredCrashLoopSchema.optional(),
    /**
     * Bounded autoscaling controller (`autoscale` step, ADR 0042 Follow-up PR 6).
     * Absent: any autoscaling controller the app has on this server is removed (keeping actions.log
     * and starting every stopped copy).
     */
    autoscale: DesiredAutoscaleSchema.optional(),
    /**
     * The plan scales the app, and its autoscaling controller has a host plan of its own: this one
     * neither installs, changes nor removes it.
     */
    autoscaleApart: z.boolean().optional(),
    /**
     * Multi-server crash-loop rollback has a host plan of its own (after extra servers join the
     * private network): this plan neither installs, changes nor removes it (Feature 115).
     */
    crashLoopApart: z.boolean().optional(),
    /** What a removal of the controller goes by: see {@link PlanCopiesSchema}. */
    planCopies: PlanCopiesSchema.optional(),
    /** A server at home (see {@link HomeModeSchema}), kept in the app's record. */
    home: HomeModeSchema.optional(),
    /**
     * The addresses and networks that may reach SSH (a home server's: the home network), which
     * add the `ssh-firewall` step: OpsCrew's nftables table `inet opscrew`, as on a runner machine.
     */
    sshFrom: z.array(SshSourceSchema).min(1).max(MAX_SSH_SOURCES).optional(),
    /**
     * Explicit choice for password logins, needed only when some login user has a password and no
     * SSH key (turning passwords off would lock them out). `true` turns them off anyway, `false`
     * leaves the server's password setting alone. Ignored when every password user has a key.
     */
    disablePasswords: z.boolean().optional(),
    /**
     * A second app on a server OpsCrew created for `host.app`, the first app (030): the plan holds
     * only the app's own steps, run as the deploy login, its record through Docker. `webFilter`
     * then only says that the app is served behind Cloudflare's proxy: the first app's cloud
     * firewall lets only Cloudflare reach the web ports, so no web filter is planned.
     */
    shares: z
      .strictObject({
        /** The first app as its plan describes it: never written to the server. */
        host: z.strictObject({
          app: AppNameSchema,
          hostnames: z.array(HostnameSchema).max(50),
          /**
           * How the first app is served: behind Cloudflare's proxy (the cloud firewall lets only
           * Cloudflare in) or DNS only.
           */
          access: z.enum(["web-filter", "public"]),
          memoryMb: z.number().int().positive().max(1_048_576),
          /** Its public ports (`<port>/<tcp|udp>`); absent when none (feature 094). */
          publicPorts: z.array(PublicPortRuleSchema).max(128).optional(),
          /** A native first app's LinuxGSM ports, public and loopback-only (feature 094). */
          linuxGsmPorts: z.array(PublicPortRuleSchema).max(17).optional(),
          /**
           * `false`: it serves no web, so a second app may serve it alone; with no public ports
           * either, any way of serving fits beside it (feature 108).
           */
          web: z.literal(false).optional(),
        }),
      })
      .optional(),
  })
  .refine((desired) => desired.access !== "tunnel" || desired.tunnel !== undefined, {
    message: "the tunnel connector's Compose file is required in tunnel mode",
    path: ["tunnel"],
  })
  .refine((desired) => desired.linuxGsmPorts === undefined || desired.linuxGsm === true, {
    message: "LinuxGSM ports are only for a native game",
    path: ["linuxGsmPorts"],
  })
  .refine((desired) => desired.access === "public" || desired.webFilter === undefined, {
    message: "the web filter is only for a site served directly (public mode)",
    path: ["webFilter"],
  })
  .refine((desired) => desired.access === "public" || desired.dnsUpdater === undefined, {
    message: "the address updater is only for a site served directly (public mode)",
    path: ["dnsUpdater"],
  })
  .refine(
    (desired) =>
      desired.runner === undefined ||
      sameRepository(desired.runner.repositoryUrl, desired.repositoryUrl),
    { message: "must be the project's repository", path: ["runner"] },
  )
  .refine(
    (desired) =>
      desired.shares === undefined ||
      (desired.access === "public" &&
        desired.home === undefined &&
        desired.portainer === undefined),
    {
      message:
        "a second app on a server OpsCrew created is reached at its public address, with no Portainer of its own",
      path: ["shares"],
    },
  );
export type DesiredHost = z.infer<typeof DesiredHostSchema>;

/** The secrets a host plan's steps may need, each checked by name before it is sent. */
export interface ApplySecrets {
  /** The app's Cloudflare Tunnel token (`tunnel-connector`). */
  tunnelToken?: string;
  /** Portainer's first admin password (`portainer`). */
  portainerPassword?: string;
  /** Beszel's dashboard password, hub mode (`beszel`): 16 to 128 letters, digits, `-` and `_`. */
  beszelPassword?: string;
  /** Beszel's agent token (`beszel`): 48 hex digits in hub mode, the user's hub's in agent mode. */
  beszelToken?: string;
  /**
   * The Beszel hub's private Ed25519 key, an unencrypted OpenSSH private key, hub mode (`beszel`).
   * The step writes it to the hub's `data/id_ed25519`; its public half is the step's `hubKey`.
   */
  beszelHubKey?: string;
  /** The Grafana Cloud access policy token (`alloy`). */
  grafanaCloudToken?: string;
  /**
   * The server's WireGuard private key, base64 (`network`): written to its root-only key file.
   * Pass it when the server lacks it or holds another; without it the key there stays.
   */
  wireguardKey?: string;
  /**
   * Per-peer 256-bit WireGuard preshared keys by peer name (`network`): delivered strictly on
   * standard input and written to root-only `0600` files under `/etc/wireguard/<if>.psk/`.
   */
  wireguardPresharedKeys?: Record<string, string>;
  /**
   * The password of a device's database login (`grant`): 16 to 128 letters and digits. It
   * reaches the database only on standard input, inside the login's statements.
   */
  grantPassword?: string;
  /**
   * Grafana's admin password (`monitoring`): 16 to 128 letters, digits, `-` and `_`. The step
   * writes it to the stack's root-only password file, which Grafana reads through its group.
   */
  grafanaAdminPassword?: string;
  /**
   * The password of the Postgres monitoring login `opscrew_monitor` (`grant` with access
   * `monitor`, and `alloy` on Postgres's server): 16 to 128 letters and digits, so it goes into
   * the data source's URL as it is.
   */
  monitoringPostgresPassword?: string;
  /**
   * A preview environment's values (`previews`): the text of its `values.env`, one `NAME=value`
   * per line (empty for none), with exactly the names the plan lists, in that order. The step
   * writes it to `/srv/apps/<app>/values.env`, which only the deploy user can read. For `drills`:
   * the drill's copy's values (`.env.preview`'s), whose SHA-256 the step names; it writes them to
   * `/srv/apps/<app>/.drill-recipe/values.env`, which only the deploy user can read.
   */
  previewValues?: string;
  /**
   * The previews' Cloudflare Origin CA certificate and its private key, PEM (`previews`): the
   * step writes them to `/srv/edge/tls/<app>/origin.pem` (0644) and `origin.key` (0600).
   */
  previewTls?: { certificate: string; key: string };
  /**
   * Opt-in HTTP Basic Auth Caddy snippet for a preview environment (`previews` with `basicAuth:
   * true`, feature 055): written to `/srv/edge/tls/<app>/basic-auth.caddy` (0600), never in git.
   */
  previewBasicAuth?: string;
  /**
   * The address updater's Cloudflare token (`dns-updater`): 40 to 255 printable characters, no
   * whitespace. Needed when the step names its SHA-256 (`tokenSha256`); the step checks it against
   * that hash, then writes it to the app's root-only token file.
   */
  dnsUpdaterToken?: string;
  /**
   * The environment's uptime report key (`uptime-report`): 64 lower-case hex characters (32
   * random bytes). The step checks it against its `keySha256`, then writes it to the instance's
   * root-only key file.
   */
  uptimeReportKey?: string;
  /**
   * Self-hosted Gitea's secret env file (`gitea.env`, `NAME=value` lines: `GITEA__security__SECRET_KEY`,
   * `GITEA__security__INTERNAL_TOKEN`, JWT secrets, optional DB password). Sent base64-encoded on stdin.
   */
  giteaEnv?: string;
  /**
   * Self-hosted Gitea's dedicated PostgreSQL env file (`postgres.env`, `NAME=value` lines).
   * Sent base64-encoded on stdin when `database: "postgres"`.
   */
  giteaPostgresEnv?: string;
  /**
   * One-shot bootstrap env (`GITEA_ADMIN_PASSWORD=...`) passed on stdin during Gitea admin creation
   * and deleted immediately via shell trap.
   */
  giteaBootstrapEnv?: string;
  /**
   * One-shot Tailscale or Headscale pre-auth key (`tailscale-mesh`), delivered only on stdin and
   * passed via `tailscale up --auth-key=file:/run/opscrew-tailscale.key` (mode 0600, removed on exit).
   */
  tailscaleAuthKey?: string;
  /**
   * The credential of an on-demand pool (`autoscale-pool`), as `poolCredentialText` writes it:
   * delivered only on stdin and checked against the plan's `controllerTokenSha256`.
   */
  controllerToken?: string;
  /**
   * Host-scoped OpsCrew Managed DNS ACME DNS-01 token (`dnssrv-acme-tls`, #203): `dnssrv_acme_*`,
   * delivered only on stdin, verified against `tokenSha256`, and stored strictly in root-owned
   * `0600` `/etc/opscrew/dnssrv-acme.env`.
   */
  dnssrvAcmeToken?: string;
  /**
   * A DNS provider's token for the same step with a zone there (`dns`, #607): delivered only on
   * stdin, verified against `tokenSha256` and stored in the app's root-only token file.
   */
  acmeDns01Token?: string;
  /**
   * Data encryption key for `data-crypt` (feature 081, FR-8108): 32 random bytes base64 on one
   * line (44 characters ending in `=`). Delivered only on stdin to `cryptsetup … --key-file=-`,
   * never in the plan, logs or server disk.
   */
  cryptDataKey?: string;
  /**
   * mailcow's database, database root and Redis passwords and its API key (`mailcow-install`,
   * feature 103), each 20 to 128 letters and digits: its installer writes them unquoted.
   */
  mailcowDbPassword?: string;
  mailcowDbRootPassword?: string;
  mailcowRedisPassword?: string;
  mailcowApiKey?: string;
  /** The password that replaces mailcow's published admin password (`mailcow-admin`), as those. */
  mailcowAdminPassword?: string;
  /**
   * The off-server copy's settings and key (`mailcow-snapshots`), `offsite.env` as a deploy writes
   * it: lines of `NAME=value`.
   */
  mailcowOffsiteEnv?: string;
  /**
   * The Steam login of a bare-metal game whose files need one (`linuxgsm`, `steam-login`, #636):
   * written only to the game's own `secrets-<script>.cfg`, never in the plan.
   */
  steamUser?: string;
  steamPassword?: string;
  /** A Steam Guard code (`steam-login`): used once, then gone. OpsCrew keeps it nowhere. */
  steamGuardCode?: string;
  /**
   * The app's deploy secrets the step sends (`deploy-secrets`, feature 122), by their unprefixed
   * names: exactly those its plan names as new or changed (`deploySecretsToSend`).
   */
  deploySecrets?: Record<string, string>;
  /**
   * The key file, as base64, of the `given` key the plan names (`runner-sops`, feature 127).
   */
  runnerKey?: string;
}

export type SecretName = keyof ApplySecrets;

/** What registering a runner returned: `id` and `uuid` where the platform makes them up-front. */
export interface PlatformRunnerRegistration {
  token: string;
  id?: number;
  uuid?: string;
}

/** The Git platform's API calls of the `platform-runner` step (`ApplyOptions.platformRunner`). */
export interface PlatformRunnerCalls {
  /**
   * Deletes what an earlier or stopped run registered under this name (or `id`), then registers the
   * runner for this one repository and returns its secrets.
   */
  register: (runner: {
    app: string;
    name: string;
    label: string;
    id?: number;
  }) => Promise<PlatformRunnerRegistration>;
  /** Deletes the app's runner registration; one that is already gone is no error. */
  remove: (runner: { app: string; id?: number }) => Promise<void>;
}

export interface ApplyOptions {
  /** The hash the user approved; apply refuses any other plan. */
  approvedHash: string;
  /** What the user runs again once a problem is fixed (for example `opscrew provision`); errors name it. */
  command: string;
  /** Supplied at apply, never part of the plan; they reach the server only on stdin. */
  secrets?: ApplySecrets;
  /**
   * Fetches a GitHub token for the `github-runner` step: a registration token to install the
   * runner, a remove token to remove it. Called only when that step runs, never for one in place;
   * the token goes to the server on stdin only and is never part of the plan.
   */
  runnerToken?: (kind: "registration" | "remove") => Promise<string>;
  /**
   * The Git platform's side of the `platform-runner` step, called only when that step runs, never
   * for one in place. Its secrets go to the server on stdin only and are never part of the plan.
   */
  platformRunner?: PlatformRunnerCalls;
  /** Opens NEW connections (deploy user, admin login); true when both work. */
  verifyLogin: () => Promise<boolean>;
  /**
   * The image, pinned by its digest, that root steps run in when the login becomes root only
   * through Docker (the `docker` privilege; the agents pass `IMAGES.caddy.ref`). A plan with root
   * steps for such a login is refused without it.
   */
  rootImage?: string;
  /** Told how far a long step is (`pool-rehearsal`), in words for the user, while it runs. */
  onProgress?: (text: string) => void;
  /** Seconds before the server undoes an sshd/ufw change on its own (default 180). */
  deadManSeconds?: number;
  /** OpsCrew version written to the host record (default: this package's version). */
  version?: string;
  /** Clock for the host record's timestamps (default: the system clock). */
  now?: () => Date;
}

export interface ApplyResult {
  applied: HostStepId[];
  skipped: HostStepId[];
  /**
   * The apps whose GitHub Actions runner was removed from the server without GitHub unregistering
   * it (it never registered, or `config.sh remove` failed): the caller deletes those registrations
   * through GitHub's API. Absent when there are none.
   */
  stillRegistered?: string[];
  /** What a step did not do on the server, in words for the user. Absent when there is nothing. */
  notes?: string[];
  /** The scaled workers a `copy-control` step's key line no longer allows. Absent when none. */
  droppedWorkers?: string[];
  /**
   * Base64-encoded LUKS2 header backup emitted by a `data-crypt` step (feature 081, FR-8124),
   * for the caller to age-encrypt locally. Absent when no `data-crypt` step applied.
   */
  cryptHeaderBackup?: string;
  /**
   * Public age recipients (`age1…`) created or confirmed by `runner-sops` steps, keyed by app
   * name (feature 116, FR-11608). Private keys never leave the runner.
   */
  runnerAgeRecipients?: Record<string, string>;
  /**
   * Public age recipients (`age1…`) removed by `runner-sops` removal steps, keyed by app name
   * (feature 116, D5), so the caller can instruct the user to update `.sops.yaml` and rotate values.
   */
  removedRunnerAgeRecipients?: Record<string, string>;
  /** The public half of each GnuPG key a `runner-sops` step made or confirmed, by app name. */
  runnerGpgKeys?: Record<string, RunnerGpgKey>;
  /** The keys besides SOPS's that a `runner-sops` removal took off a runner, by app name. */
  removedRunnerKeys?: Record<string, RemovedRunnerKey[]>;
}
