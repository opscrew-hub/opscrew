// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  type CloudflareWorkersDeployTarget,
  type DeployPlan,
  requireWebProcess,
} from "@opscrew/plan-schema";
import { wrongTarget } from "../providers";
import type { RenderContext, RenderedFile } from "../types";
import { planFilePath } from "../workflow/shared";
import { accessArguments, accountId, WWW_VARIABLE, zoneTfvars, zoneVariables } from "./cloudflare";
import {
  APP_NAME_VARIABLE,
  besideInfraDir,
  CLOUDFLARE_PROVIDER,
  CLOUDFLARE_PROVIDER_BLOCK,
  moduleBlock,
  output,
  type RootFiles,
  rootHeader,
  type VariableSpec,
  variablesTf,
  versionsTf,
} from "./hcl";
import { ACCESS_HOLD_VARIABLES } from "./tunnel";

const GITHUB_OWNER_VARIABLE: VariableSpec = {
  name: "github_owner",
  type: "string",
  description:
    "GitHub account that owns the repository, in lower case: its GitHub Pages host is <owner>.github.io.",
};

/** The repository's owner in lower case, as DNS names and Cloudflare's records carry it. */
function githubOwner(ctx: RenderContext): string {
  return ctx.github.owner.toLowerCase();
}

/** A host of a site's root: its module call, variables, values and vendored module. */
interface SiteHost {
  /** The module's name in the root (`worker`, `dns`), which the `url` output follows. */
  name: string;
  module: string[];
  variables: VariableSpec[];
  tfvars: Record<string, unknown>;
  /** The vendored module it uses. */
  source: string;
}

/**
 * `module "worker"` (`cloudflare-workers`) for `target`: the Worker's shell and, unless `shell`,
 * one custom domain per hostname (the domain, and `www.` when on), which bring their own DNS
 * records and certificates, behind the root's `custom_domains` (`true` in its values; a move to
 * another Cloudflare account plans the root there with `-var custom_domains=false`, so the new
 * account's Worker gets them only at the switch). Needs `ctx.cloudflare.accountId`.
 */
function workerHost(
  target: CloudflareWorkersDeployTarget,
  ctx: RenderContext,
  shell: boolean,
  withAccess = false,
  noDomain = false,
): SiteHost {
  return {
    name: "worker",
    source: "cloudflare-workers",
    module: moduleBlock({
      comment: noDomain
        ? [
            "# The app on Cloudflare's hosting: a Worker with the site's files, served on its",
            "# workers.dev address (no custom domain yet). This configuration creates the Worker's",
            "# shell once; OpsCrew's deploy workflow uploads its code, files and secrets with",
            "# Wrangler, and its settings are in the Wrangler config.",
          ]
        : [
            "# The app on Cloudflare's hosting: a Worker with the site's files, and a custom domain for each",
            "# hostname. This configuration creates the Worker's shell once; OpsCrew's deploy workflow",
            "# uploads its code, files and secrets with Wrangler, and its settings are in the Wrangler config.",
            ...(shell
              ? [
                  "# During the move GitHub Pages holds the hostnames, so the Worker has no custom domains.",
                ]
              : []),
          ],
      name: "worker",
      source: "cloudflare-workers",
      args: noDomain
        ? [
            ["account_id", "var.cloudflare_account_id"],
            ["worker", "var.worker"],
            ["workers_dev", "var.workers_dev"],
            ["preview_urls", "var.preview_urls"],
            ["workers_dev_subdomain", "var.workers_dev_subdomain"],
            ["custom_domains", "false"],
          ]
        : [
            ["account_id", "var.cloudflare_account_id"],
            ["zone_id", "var.cloudflare_zone_id"],
            ["worker", "var.worker"],
            ["domain", "var.domain"],
            ["www", "var.www"],
            ["workers_dev", "var.workers_dev"],
            ["preview_urls", "var.preview_urls"],
            ["custom_domains", shell ? "false" : "var.custom_domains"],
          ],
      ...(withAccess
        ? {
            body: [
              "  # Create Access before the Worker's custom domains, and remove it only after them,",
              "  # so the site is never reachable without Cloudflare Access in front of it.",
              "  depends_on = [module.access]",
            ],
          }
        : {}),
    }),
    variables: [
      {
        name: "cloudflare_account_id",
        type: "string",
        description: "Cloudflare account id (the Worker belongs to it).",
      },
      {
        name: "worker",
        type: "string",
        description: "Name of the Worker, unique in the Cloudflare account.",
      },
      {
        name: "workers_dev",
        type: "bool",
        description: "Serve the Worker on its workers.dev address.",
      },
      {
        name: "preview_urls",
        type: "bool",
        description: "Give each version of the Worker its own preview URL.",
      },
      ...(noDomain
        ? [
            {
              name: "workers_dev_subdomain",
              type: "string",
              description:
                "Cloudflare account's workers.dev subdomain, used for the app's URL output.",
            },
          ]
        : shell
          ? []
          : [
              {
                name: "custom_domains",
                type: "bool",
                description:
                  "Give the Worker its custom domains; false while a move to another Cloudflare account prepares the Worker there.",
              },
            ]),
    ],
    tfvars: {
      cloudflare_account_id: accountId(ctx),
      worker: target.worker,
      workers_dev: target.workersDev,
      preview_urls: target.previewUrls,
      ...(noDomain
        ? { workers_dev_subdomain: ctx.cloudflare?.workersDevSubdomain ?? "" }
        : shell
          ? {}
          : { custom_domains: true }),
    },
  };
}

/**
 * True when the site's domain is its zone's apex (A and AAAA records), false for a subdomain (a
 * CNAME). Throws when the plan does not name the zone.
 */
function onApex(plan: DeployPlan): boolean {
  const { domain, zone } = plan.dns;
  if (zone === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "GitHub Pages needs the domain's Cloudflare zone (dns.zone) in the plan: an apex domain gets A and AAAA records, a subdomain a CNAME.",
      {
        hint: `Set dns.zone in ${planFilePath(plan)} to the domain's zone on Cloudflare, for example example.com, or run \`opscrew design\` again, then run the command again.`,
      },
    );
  }
  return domain === zone;
}

/**
 * `module "dns"`, the `cloudflare-dns` module's GitHub Pages mode (`cloudflare-dns/github-pages`),
 * all DNS only. With `afterWorker` its records wait for `module "worker"`'s changes
 * (`depends_on`), so when the hostnames move to GitHub Pages the custom domains go first.
 */
function pagesHost(plan: DeployPlan, ctx: RenderContext, afterWorker: boolean): SiteHost {
  return {
    name: "dns",
    source: "cloudflare-dns/github-pages",
    module: moduleBlock({
      comment: [
        "# The site on GitHub Pages: its DNS records, all DNS only, since Cloudflare's proxy would stop",
        "# GitHub from issuing and renewing the site's certificate. GitHub's domain verification record",
        `# has a root of its own (${pagesVerificationRootDir(plan)}), so destroying this one keeps it.`,
        ...(afterWorker
          ? [
              "# The records wait for the Worker: when they take the hostnames, its custom domains go first.",
            ]
          : []),
      ],
      name: "dns",
      source: "cloudflare-dns/github-pages",
      args: [
        ["zone_id", "var.cloudflare_zone_id"],
        ["domain", "var.domain"],
        ["apex", "var.apex"],
        ["owner", "var.github_owner"],
        ["www", "var.www"],
      ],
      ...(afterWorker ? { body: ["  depends_on = [module.worker]"] } : {}),
    }),
    variables: [
      {
        name: "apex",
        type: "bool",
        description: "The domain is the zone's apex (A and AAAA records) rather than a subdomain.",
      },
      GITHUB_OWNER_VARIABLE,
    ],
    tfvars: { apex: onApex(plan), github_owner: githubOwner(ctx) },
  };
}

/**
 * A site's root from its `hosts`, the `url` output following `live` (the host that holds the
 * hostnames); `note` goes below the header.
 */
function siteRoot(
  plan: DeployPlan,
  ctx: RenderContext,
  hosts: readonly SiteHost[],
  live: SiteHost,
  note: readonly string[] = [],
  noDomain = false,
): RootFiles {
  return {
    versions: versionsTf(plan, [CLOUDFLARE_PROVIDER]),
    main: [
      rootHeader(plan),
      "",
      ...(note.length > 0 ? [...note, ""] : []),
      ...CLOUDFLARE_PROVIDER_BLOCK,
      ...hosts.flatMap((host) => host.module),
    ].join("\n"),
    variables: variablesTf(plan, [
      ...(noDomain ? [] : [...zoneVariables("domain"), WWW_VARIABLE]),
      ...hosts.flatMap((host) => host.variables),
    ]),
    outputs: [rootHeader(plan), "", ...output("url", `module.${live.name}.url`)].join("\n"),
    tfvars: Object.assign(
      noDomain ? {} : { ...zoneTfvars(plan, ctx, "domain"), www: plan.dns.www },
      ...hosts.map((host) => host.tfvars),
    ),
    modules: hosts.map((host) => host.source),
  };
}

/** The Worker of a move between site hosts: the plan's target, else the move's old side. */
function movingWorker(plan: DeployPlan): CloudflareWorkersDeployTarget {
  if (plan.target.provider === "cloudflare-workers") return plan.target;
  const from = plan.retarget?.from.target;
  if (from?.provider === "cloudflare-workers") return from;
  throw wrongTarget("A site move's root renders a Worker only when one side of the move is one.");
}

/**
 * The root module of a site:
 * - On Cloudflare's hosting, `module "worker"` (`cloudflare-workers`) creates the Worker's shell
 *   and one custom domain per hostname (the domain, and `www.` when on), which bring their own DNS
 *   records and certificates. The deploy workflow owns the Worker's code, files, secrets and
 *   settings; this root never changes them. Needs `ctx.cloudflare.accountId`.
 * - On GitHub Pages, only `module "dns"`, the `cloudflare-dns` module's GitHub Pages mode
 *   (`cloudflare-dns/github-pages`), all DNS only. GitHub's domain verification record has a root
 *   of its own ({@link renderPagesVerification}), so destroying this one keeps it.
 * - While a site moves between the two (`ctx.siteMove`), in one root and state: the Worker (the
 *   plan's or the old side's) as a shell without custom domains, beside GitHub Pages' records,
 *   which wait for the Worker's changes, so a plan moving the hostnames to GitHub Pages deletes the
 *   custom domains first. The `url` output follows the records, which hold the hostnames then.
 *
 * `undefined` for a plan on another target.
 */
/**
 * `module "access"` (`cloudflare-access`) for a Cloudflare-hosted Worker with
 * `security.cloudflareAccess` (feature 055): puts a one-time PIN Access policy and self-hosted
 * application in front of the Worker's custom domains (`domain`, and `www.<domain>` when on).
 */
function workerAccessHost(plan: DeployPlan, ctx: RenderContext): SiteHost {
  const access = plan.security.cloudflareAccess;
  const pin = ctx.cloudflare?.oneTimePinIdentityProviderId;
  if (pin === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cloudflare Access for this environment needs the account's one-time PIN login method, and OpsCrew does not know its id yet.",
      {
        hint: "Run `opscrew provision` again: it sets up the Cloudflare Zero Trust organization and one-time PIN login before rendering the infrastructure.",
      },
    );
  }
  const rawHealth = requireWebProcess(plan, "Cloudflare Access").healthPath;
  const healthPath = rawHealth.startsWith("/") && rawHealth !== "/" ? rawHealth : undefined;
  return {
    name: "access",
    source: "cloudflare-access",
    module: moduleBlock({
      comment: [
        "# Cloudflare Access in front of the Worker's custom domains (security.cloudflareAccess).",
      ],
      name: "access",
      source: "cloudflare-access",
      args: accessArguments([
        ["app_hostnames", 'var.www ? [var.domain, "www.${var.domain}"] : [var.domain]'],
        ["app_allowed_emails", "var.app_allowed_emails"],
        ...(healthPath === undefined
          ? []
          : ([["app_health_path", "var.app_health_path"]] as [string, string][])),
        ["one_time_pin_identity_provider_id", "var.one_time_pin_identity_provider_id"],
      ]),
    }),
    variables: [
      APP_NAME_VARIABLE,
      {
        name: "app_allowed_emails",
        type: "list(string)",
        description: "Email addresses Cloudflare Access lets through to the site.",
      },
      ...(healthPath === undefined
        ? []
        : [
            {
              name: "app_health_path",
              type: "string",
              description:
                "Exact health-check path bypassed in Cloudflare Access for uptime checks.",
            },
          ]),
      {
        name: "one_time_pin_identity_provider_id",
        type: "string",
        description: "Id of the account's one-time PIN login method for Cloudflare Access.",
      },
      ACCESS_HOLD_VARIABLES[0] as VariableSpec,
    ],
    tfvars: {
      app_name: plan.app.name,
      app_allowed_emails: access?.allowedEmails ?? [],
      ...(healthPath === undefined ? {} : { app_health_path: healthPath }),
      one_time_pin_identity_provider_id: pin,
      access_applications: true,
    },
  };
}

export function siteRootModule(plan: DeployPlan, ctx: RenderContext): RootFiles | undefined {
  const { target } = plan;
  if (ctx.siteMove === true) {
    const records = pagesHost(plan, ctx, true);
    return siteRoot(plan, ctx, [workerHost(movingWorker(plan), ctx, true), records], records, [
      "# A move to another site host is in progress: `opscrew retarget` manages these files until the",
      "# move is finished (`opscrew retarget --finish`) or aborted (`opscrew retarget --abort`).",
    ]);
  }
  if (target.provider === "cloudflare-workers") {
    const noDomain = plan.dns.provider === "none";
    const withAccess = !noDomain && plan.security.cloudflareAccess !== undefined;
    const worker = workerHost(target, ctx, false, withAccess, noDomain);
    const hosts = withAccess ? [worker, workerAccessHost(plan, ctx)] : [worker];
    return siteRoot(plan, ctx, hosts, worker, [], noDomain);
  }
  if (target.provider === "github-pages") {
    const records = pagesHost(plan, ctx, false);
    return siteRoot(plan, ctx, [records], records);
  }
  return undefined;
}

/**
 * The folder of GitHub's domain verification record's root, beside `plan.infra.dir`:
 * `opscrew/infra/github-pages-verification` for the repository's first app,
 * `opscrew/infra/github-pages-verification-<key>` for a further app, whose state is its own.
 * GitHub Pages has one site per repository, so an app has one such root for its environments.
 */
export function pagesVerificationRootDir(plan: Pick<DeployPlan, "app" | "infra">): string {
  const key = plan.app.key;
  return besideInfraDir(plan, `github-pages-verification${key === undefined ? "" : `-${key}`}`);
}

/**
 * The name of GitHub's domain verification record for `domain`, `_github-pages-challenge-<owner>.<domain>`
 * with the owner in lower case, as GitHub's settings page names it.
 */
export function verificationRecordName(owner: string, domain: string): string {
  return `_github-pages-challenge-${owner.toLowerCase()}.${domain}`;
}

/**
 * The root of GitHub's domain verification record for a site on GitHub Pages
 * ({@link pagesVerificationRootDir}): one DNS-only TXT record `_github-pages-challenge-<owner>.<domain>`
 * holding `verification`, the value GitHub's verification page shows (not a secret: it is public in
 * DNS). Kept in a root of its own, so destroying the site's root keeps the domain verified; only an
 * explicit request destroys it. Deterministic; contains no secrets.
 */
export function renderPagesVerification(
  plan: DeployPlan,
  ctx: RenderContext,
  verification: string,
): RenderedFile[] {
  if (!ctx.cloudflare?.zoneId) {
    throw new Error("A Cloudflare zone id is required to render DNS for this plan.");
  }
  const dir = pagesVerificationRootDir(plan);
  const main = [
    rootHeader(plan),
    "",
    ...CLOUDFLARE_PROVIDER_BLOCK,
    "# GitHub's domain verification record for the site's domain, quoted as Cloudflare takes TXT",
    "# content. It has a root of its own, so destroying the site keeps the domain verified for the",
    "# GitHub account.",
    'resource "cloudflare_dns_record" "verification" {',
    "  zone_id = var.cloudflare_zone_id",
    '  name    = "_github-pages-challenge-${var.github_owner}.${var.domain}"',
    '  type    = "TXT"',
    '  content = "\\"${var.verification}\\""',
    "  ttl     = 1",
    "  proxied = false",
    '  comment = "Managed by OpsCrew"',
    "}",
    "",
  ];
  const variables = variablesTf(plan, [
    ...zoneVariables("domain"),
    GITHUB_OWNER_VARIABLE,
    {
      name: "verification",
      type: "string",
      description:
        "The value of GitHub's verification record, from the GitHub account's Pages settings (public in DNS, not a secret).",
    },
  ]);
  const values = {
    ...zoneTfvars(plan, ctx, "domain"),
    github_owner: githubOwner(ctx),
    verification,
  };
  return [
    { path: `${dir}/versions.tf`, content: versionsTf(plan, [CLOUDFLARE_PROVIDER]), kind: "infra" },
    { path: `${dir}/main.tf`, content: main.join("\n"), kind: "infra" },
    { path: `${dir}/variables.tf`, content: variables, kind: "infra" },
    {
      path: `${dir}/terraform.tfvars.json`,
      content: `${JSON.stringify(values, null, 2)}\n`,
      kind: "infra",
    },
  ];
}
