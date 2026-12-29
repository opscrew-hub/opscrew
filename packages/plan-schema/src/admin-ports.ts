/**
 * `adminPorts` (feature 120): pages for the admins of an app, a companion or a game, each on a TCP
 * port of its own. By default a page is open to nobody until `opscrew vpn grant <device> <name>`
 * lets one device of the app's private network reach it. With `public` (wave 2, FR-12008), a page
 * is served publicly over HTTPS on its own hostname behind either Cloudflare Access or an explicit
 * IP CIDR allowlist — never plain HTTP, never a bare IP, never open to everyone, and never HTTP
 * Basic Auth — while the page's own port stays closed to the internet (FR-12009).
 */
import { z } from "zod";
import { type CompanionService, companionsOf } from "./companions";
import { ComponentNameSchema } from "./components";
import { SHARED_HEADER_EDGE_IDS } from "./edges";
import { FqdnSchema, onOneServer, PortSchema } from "./enums";
import { type GameServerSettings, type LinuxGsmPort, linuxGsmOf } from "./game-server";
import { linuxGsmRconGame } from "./linuxgsm-rcon";
import { targetName } from "./placement";
import { allPublicPortsOf, type PublicPort, type SharedPort } from "./public-ports";

/** The most pages a plan may list. */
const MAX_ADMIN_PORTS = 16;

/** The most CIDR ranges one public admin page may allowlist. */
const MAX_ADMIN_PORT_CIDRS = 64;

/** Narrowest allowed prefix length for IPv4 CIDR entries (blocks /0–/15, including 0.0.0.0/1 + 128.0.0.0/1). */
export const MIN_ADMIN_PORT_IPV4_PREFIX = 16;

/** Narrowest allowed prefix length for IPv6 CIDR entries (blocks /0–/31). */
export const MIN_ADMIN_PORT_IPV6_PREFIX = 32;

/** Gate kind recorded on `deployment.publicAdminPages` for safe two-step transition checks (feature 120). */
export const AdminPortGateSchema = z.enum(["cloudflare-access", "allowed-cidrs"]);
export type AdminPortGate = z.output<typeof AdminPortGateSchema>;

/** Provisioned public admin page snapshot recorded in `deployment.publicAdminPages`. */
export const ProvisionedPublicAdminPageSchema = z.strictObject({
  name: ComponentNameSchema,
  hostname: FqdnSchema,
  gate: AdminPortGateSchema,
});
export type ProvisionedPublicAdminPage = z.output<typeof ProvisionedPublicAdminPageSchema>;

/**
 * Cloudflare Access gate for a public admin page (`adminPorts[].public.cloudflareAccess`):
 * one-time PIN login for the listed email addresses.
 */
export const AdminPortCloudflareAccessSchema = z.strictObject({
  allowedEmails: z
    .array(z.email())
    .min(1, { message: "must list at least one email address for Cloudflare Access" }),
});
export type AdminPortCloudflareAccess = z.output<typeof AdminPortCloudflareAccessSchema>;

/** Narrowest allowed prefix length for IPv4-mapped IPv6 (`::ffff:0:0/96`, equivalent to IPv4 /16). */
export const MIN_ADMIN_PORT_IPV4_MAPPED_PREFIX = 96 + MIN_ADMIN_PORT_IPV4_PREFIX;

/** Expands an IPv6 address literal (including dotted-quad IPv4 tail) into 8 16-bit groups, or `undefined`. */
function parseIpv6Groups(address: string): number[] | undefined {
  let raw = address.toLowerCase();
  const lastColon = raw.lastIndexOf(":");
  if (lastColon !== -1 && raw.slice(lastColon + 1).includes(".")) {
    const octets = raw
      .slice(lastColon + 1)
      .split(".")
      .map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return undefined;
    }
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    raw = `${raw.slice(0, lastColon)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = raw.split("::");
  if (halves.length > 2) return undefined;
  const parsePart = (part: string): number[] | undefined => {
    if (part === "") return [];
    const groups = part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
    return groups.some((n) => n < 0) ? undefined : groups;
  };
  const head = parsePart(halves[0] ?? "");
  const tail = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

/** True when `address` is inside the IPv4-mapped IPv6 prefix `::ffff:0:0/96`. */
function isIpv4MappedIpv6(address: string): boolean {
  const groups = parseIpv6Groups(address);
  return (
    groups !== undefined &&
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  );
}

/** Plain-English reason a CIDR is too broad for an admin page allowlist, or `undefined` when narrow enough. */
function cidrTooBroadReason(cidr: string): string | undefined {
  const slash = cidr.lastIndexOf("/");
  if (slash === -1) return undefined;
  const address = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  if (!Number.isInteger(prefix)) return undefined;
  if (prefix === 0) {
    return `${cidr} opens the admin page to the whole internet; list only specific IPv4 (/${MIN_ADMIN_PORT_IPV4_PREFIX} to /32) or IPv6 (/${MIN_ADMIN_PORT_IPV6_PREFIX} to /128) CIDR ranges`;
  }
  const isV6 = address.includes(":");
  if (!isV6 && prefix < MIN_ADMIN_PORT_IPV4_PREFIX) {
    return `${cidr} is too broad for an admin page allowlist (IPv4 ranges must be /${MIN_ADMIN_PORT_IPV4_PREFIX} or more specific, up to /32); list only the specific IPv4 or IPv6 CIDR ranges that should reach it`;
  }
  if (isV6 && isIpv4MappedIpv6(address) && prefix < MIN_ADMIN_PORT_IPV4_MAPPED_PREFIX) {
    return `${cidr} is an IPv4-mapped IPv6 range broader than IPv4 /${MIN_ADMIN_PORT_IPV4_PREFIX} (::ffff:0:0/96 covers the whole IPv4 internet); use an IPv4 CIDR (/${MIN_ADMIN_PORT_IPV4_PREFIX} to /32) or an IPv4-mapped IPv6 range of /${MIN_ADMIN_PORT_IPV4_MAPPED_PREFIX} to /128`;
  }
  if (isV6 && prefix < MIN_ADMIN_PORT_IPV6_PREFIX) {
    return `${cidr} is too broad for an admin page allowlist (IPv6 ranges must be /${MIN_ADMIN_PORT_IPV6_PREFIX} or more specific, up to /128); list only the specific IPv4 or IPv6 CIDR ranges that should reach it`;
  }
  return undefined;
}

/**
 * Public HTTPS access to an admin page (`adminPorts[].public`, FR-12008):
 * requires its own HTTPS hostname and exactly one gate — either Cloudflare Access or a non-wildcard
 * IP CIDR allowlist (never plain HTTP, never bare IP, never open to everyone, never HTTP Basic Auth).
 */
export const AdminPortPublicSchema = z
  .strictObject({
    hostname: FqdnSchema.describe(
      "The page's own HTTPS hostname (such as admin.example.com); never a bare IP or plain HTTP.",
    ),
    cloudflareAccess: AdminPortCloudflareAccessSchema.optional().describe(
      "Cloudflare Access one-time PIN gate in front of the page's hostname.",
    ),
    allowedCidrs: z
      .array(z.union([z.cidrv4(), z.cidrv6()]))
      .min(1, { message: "must list at least one IPv4 or IPv6 CIDR range" })
      .max(MAX_ADMIN_PORT_CIDRS, {
        message: `supports at most ${MAX_ADMIN_PORT_CIDRS} CIDR ranges per page`,
      })
      .optional()
      .describe(
        `IPv4 (/${MIN_ADMIN_PORT_IPV4_PREFIX} to /32) or IPv6 (/${MIN_ADMIN_PORT_IPV6_PREFIX} to /128) CIDR ranges allowed to reach the page over HTTPS; broader ranges are refused.`,
      ),
  })
  .superRefine((pub, ctx) => {
    const hasAccess = pub.cloudflareAccess !== undefined;
    const hasCidrs = pub.allowedCidrs !== undefined;
    if (!hasAccess && !hasCidrs) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message:
          "must set either cloudflareAccess or allowedCidrs: a public admin page requires HTTPS on its own hostname and a gate in front, never open to everyone",
      });
    } else if (hasAccess && hasCidrs) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedCidrs"],
        message: "choose either cloudflareAccess or allowedCidrs for a public admin page, not both",
      });
    }
    if (pub.allowedCidrs !== undefined) {
      for (const [index, cidr] of pub.allowedCidrs.entries()) {
        const reason = cidrTooBroadReason(cidr);
        if (reason !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["allowedCidrs", index],
            message: reason,
          });
        }
      }
    }
  });
export type AdminPortPublic = z.output<typeof AdminPortPublicSchema>;

/** One admin page (`adminPorts[]`, FR-12001, FR-12008). */
export const AdminPortSchema = z.strictObject({
  name: ComponentNameSchema.describe(
    "The page's name, for opscrew vpn grant; no service or other page has it.",
  ),
  port: PortSchema.describe("The TCP port the page listens on, the same on the server."),
  companion: ComponentNameSchema.optional().describe(
    "The companion whose page it is; absent for the app's or the game's own.",
  ),
  public: AdminPortPublicSchema.optional().describe(
    "Serve the page publicly over HTTPS on its own hostname behind Cloudflare Access or an IP allowlist (FR-12008); absent means private network only.",
  ),
});
export type AdminPort = z.output<typeof AdminPortSchema>;

/** An admin page configured for public HTTPS access (FR-12008). */
export type PublicAdminPort = AdminPort & { readonly public: AdminPortPublic };

/** The plan's admin pages (`adminPorts`, FR-12001). */
export const AdminPortsSchema = z
  .array(AdminPortSchema)
  .min(1, { message: "must list at least one page, or leave adminPorts out" })
  .max(MAX_ADMIN_PORTS, { message: `supports at most ${MAX_ADMIN_PORTS} pages per app` })
  .describe("Pages for admins on a port of their own, closed until a device is granted.");

/** The plan's admin pages; empty when it lists none. */
export function adminPortsOf(plan: {
  readonly adminPorts?: readonly AdminPort[] | undefined;
}): readonly AdminPort[] {
  return plan.adminPorts ?? [];
}

/** The plan's public admin pages (`adminPorts[].public`, FR-12008); empty when none are public. */
export function publicAdminPortsOf(plan: {
  readonly adminPorts?: readonly AdminPort[] | undefined;
}): readonly PublicAdminPort[] {
  return adminPortsOf(plan).filter((page): page is PublicAdminPort => page.public !== undefined);
}

/** True when the plan serves at least one admin page publicly over HTTPS (FR-12008). */
export function hasPublicAdminPorts(plan: {
  readonly adminPorts?: readonly AdminPort[] | undefined;
}): boolean {
  return publicAdminPortsOf(plan).length > 0;
}

/** Public admin pages gated by Cloudflare Access (`adminPorts[].public.cloudflareAccess`). */
export function cloudflareAccessAdminPortsOf(plan: {
  readonly adminPorts?: readonly AdminPort[] | undefined;
}): readonly (PublicAdminPort & {
  readonly public: AdminPortPublic & { readonly cloudflareAccess: AdminPortCloudflareAccess };
})[] {
  return publicAdminPortsOf(plan).filter(
    (
      page,
    ): page is PublicAdminPort & {
      readonly public: AdminPortPublic & { readonly cloudflareAccess: AdminPortCloudflareAccess };
    } => page.public.cloudflareAccess !== undefined,
  );
}

/** True when `page` is a native game's own: the game listens on the host itself, not in Docker. */
export function isNativeGamePage(
  plan: { readonly gameServer?: GameServerSettings | undefined },
  page: Pick<AdminPort, "companion">,
): boolean {
  return page.companion === undefined && linuxGsmOf(plan) !== undefined;
}

/** What {@link checkAdminPorts} reads of a plan. */
interface AdminPortsPlanFields {
  readonly adminPorts?: readonly AdminPort[] | undefined;
  readonly app: {
    readonly port?: number | undefined;
    readonly publicPorts?: readonly PublicPort[] | undefined;
    readonly servers?: readonly string[] | undefined;
  };
  readonly companions?: readonly CompanionService[] | undefined;
  readonly services: readonly { readonly name: string }[];
  readonly target: {
    readonly provider: string;
    readonly access?: string | undefined;
    readonly home?: unknown;
    readonly swarm?: boolean | undefined;
    readonly sharedPorts?: readonly SharedPort[] | undefined;
  };
  readonly dns: {
    readonly provider: string;
    readonly edge?: string | undefined;
    readonly domain?: string | undefined;
    readonly zone?: string | undefined;
    readonly proxied: boolean;
  };
  readonly security: {
    readonly httpAllowedFrom?: string | undefined;
  };
  readonly environment?: { readonly previews?: unknown } | undefined;
  readonly deploy: { readonly strategy: string };
  readonly gameServer?: GameServerSettings | undefined;
  readonly gitea?:
    | {
        readonly enabled: boolean;
        readonly hostname: string;
        readonly ssh?: { readonly enabled: boolean; readonly port: number } | undefined;
      }
    | undefined;
  readonly headscale?:
    | {
        readonly enabled: boolean;
        readonly hostname: string;
      }
    | undefined;
  readonly portainer?:
    | {
        readonly enabled: boolean;
        readonly access?: string | undefined;
        readonly hostname?: string | undefined;
      }
    | undefined;
  readonly observability?:
    | {
        readonly beszel?:
          | {
              readonly access?: string | undefined;
              readonly hostname?: string | undefined;
            }
          | undefined;
      }
    | undefined;
  readonly servers?:
    | readonly {
        readonly name: string;
        readonly storage?: { readonly hostname: string } | undefined;
      }[]
    | undefined;
}

/** The ports the server keeps for SSH and the web edge. */
const RESERVED_PORTS: ReadonlySet<number> = new Set([22, 80, 443]);

/** 7 Days to Die's Telnet port in LinuxGSM's settings, before `portOffset` moves it. */
const SDTD_TELNET_PORT = 8081;

/** Multi Theft Auto's `httpport` in LinuxGSM's settings: its players download the game's files there. */
const MTA_HTTP_PORT = 22005;

/** True when `entry` of `linuxgsm.ports` is the console (RCON or Telnet) of the game `script`. */
function isConsolePort(entry: LinuxGsmPort, script: string): boolean {
  if (entry.set === "agent" || /(^|-)(rcon|telnet)(-|$)/.test(entry.name)) return true;
  if (entry.set === "derived") return false;
  const consolePointers = linuxGsmRconGame(script)?.writes.map((write) => write.port) ?? [];
  return entry.set.some(
    (target) => "pointer" in target && consolePointers.includes(target.pointer),
  );
}

/** True when `entry` of `linuxgsm.ports` writes Multi Theft Auto's `httpport`. */
function isMtaHttpPort(entry: LinuxGsmPort): boolean {
  return (
    typeof entry.set !== "string" &&
    entry.set.some((target) => "pointer" in target && /httpport/i.test(target.pointer))
  );
}

/** Why `page`'s port can't be an admin page's, or `undefined`. */
function portProblem(plan: AdminPortsPlanFields, page: AdminPort): string | undefined {
  const { port } = page;
  if (RESERVED_PORTS.has(port)) {
    return `${port} is kept for ${port === 22 ? "SSH" : "OpsCrew's web edge"}; choose the port the page itself listens on`;
  }

  // A public port: on the server, or the container's own behind another public port.
  const own =
    page.companion === undefined
      ? plan.app.publicPorts
      : companionsOf(plan).find(({ name }) => name === page.companion)?.publicPorts;
  const isPublic =
    allPublicPortsOf(plan).some((entry) => entry.protocol === "tcp" && entry.port === port) ||
    (own ?? []).some((entry) => entry.protocol === "tcp" && entry.containerPort === port);
  if (isPublic) {
    return `${port}/tcp is a public port too, open to everyone; take it out of publicPorts, or remove this page`;
  }
  const shared = (plan.target.sharedPorts ?? []).find(
    (entry) => entry.protocol === "tcp" && entry.port === port,
  );
  if (shared !== undefined) {
    return `${port}/tcp is a public port of ${shared.app}, another app on this server; move the page to another port`;
  }
  const ssh = plan.gitea?.enabled === true ? plan.gitea.ssh : undefined;
  if (ssh?.enabled === true && ssh.port === port) {
    return `${port}/tcp is the public SSH port of self-hosted Gitea (gitea.ssh.port); move the page to another port`;
  }

  const game = linuxGsmOf(plan);
  if (page.companion === undefined && game === undefined && plan.app.port === port) {
    return `${port} is app.port, where the app's visitors come in; an admin page needs a port of its own, so remove this page`;
  }

  const consoleProblem = `${port}/tcp is the game's console (RCON or Telnet), which takes commands and is no page; remove this page`;
  if (plan.gameServer?.agent?.rcon?.port === port) return consoleProblem;
  if (page.companion !== undefined || game === undefined) return undefined;

  const offset = game.portOffset ?? 0;
  const entry = game.ports?.find(
    (candidate) => candidate.protocol === "tcp" && candidate.default + offset === port,
  );
  const lists = game.ports !== undefined;
  if (
    (game.serverScript === "sdtdserver" && port - offset === SDTD_TELNET_PORT) ||
    (entry !== undefined && isConsolePort(entry, game.serverScript))
  ) {
    return consoleProblem;
  }
  if (
    game.serverScript === "mtaserver" &&
    (port - offset === MTA_HTTP_PORT || (entry !== undefined && isMtaHttpPort(entry)))
  ) {
    return `${port}/tcp is Multi Theft Auto's httpport, which its players download the game's files from; list it in app.publicPorts instead, and remove this page`;
  }
  // D7: with ports, portOffset moves the page with the game. A public one is refused above, as
  // app.publicPorts lists it too.
  if (lists && entry === undefined) {
    return `${port}/tcp is where no port in gameServer.linuxgsm.ports moves to; list the page there with protocol: tcp and public: false, and set this to where it moves`;
  }
  return undefined;
}

/**
 * The plan's rules for `adminPorts` (FR-12006, D2, D4, D7). Called from `DeployPlanObjectSchema`;
 * `checkPlacement` holds a page's grants.
 */
export function checkAdminPorts(plan: AdminPortsPlanFields, ctx: z.RefinementCtx): void {
  const pages = adminPortsOf(plan);
  if (pages.length === 0) return;
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });

  const swarm = plan.target.swarm === true;
  if (swarm || !onOneServer(plan.target.provider)) {
    issue(
      ["adminPorts"],
      `can't go with ${swarm ? "a Docker Swarm" : targetName(plan.target.provider)}: an admin page opens over the private network of a server OpsCrew creates or your own server; choose such a target, or remove adminPorts`,
    );
    return;
  }

  const services = new Set(plan.services.map(({ name }) => name));
  const names = new Set<string>();
  const ports = new Map<number, string>();
  const publicHosts = new Map<string, string>();
  let httpAllowedFromReported = false;
  const usesServerTunnel = plan.target.provider === "own" && plan.target.access === "tunnel";
  const otherHostnames: { field: string; hostname: string }[] = [
    ...(plan.gitea?.enabled === true
      ? [{ field: "gitea.hostname", hostname: plan.gitea.hostname }]
      : []),
    ...(plan.headscale?.enabled === true
      ? [{ field: "headscale.hostname", hostname: plan.headscale.hostname }]
      : []),
    ...(plan.portainer?.enabled === true &&
    plan.portainer.access === "subdomain" &&
    plan.portainer.hostname !== undefined
      ? [{ field: "portainer.hostname", hostname: plan.portainer.hostname }]
      : []),
    ...(plan.observability?.beszel?.access === "subdomain" &&
    plan.observability.beszel.hostname !== undefined
      ? [
          {
            field: "observability.beszel.hostname",
            hostname: plan.observability.beszel.hostname,
          },
        ]
      : []),
    ...(plan.servers ?? []).flatMap((server) =>
      server.storage === undefined
        ? []
        : [{ field: `servers.${server.name}.storage.hostname`, hostname: server.storage.hostname }],
    ),
  ];

  for (const [index, page] of pages.entries()) {
    const at = (field: string, ...rest: string[]) => ["adminPorts", index, field, ...rest];
    if (services.has(page.name)) {
      issue(at("name"), `"${page.name}" is the name of a service; give the page another name`);
    } else if (names.has(page.name)) {
      issue(at("name"), `"${page.name}" is the name of another page; give each its own`);
    }
    names.add(page.name);

    const companion = companionsOf(plan).find(({ name }) => name === page.companion);
    if (page.companion !== undefined && companion === undefined) {
      issue(
        at("companion"),
        `names no enabled companion of the plan: "${page.companion}"; name one in companions, or leave companion out for the app's own page`,
      );
      continue;
    }

    const other = ports.get(page.port);
    const problem =
      other === undefined
        ? portProblem(plan, page)
        : `${page.port}/tcp is already the port of the page ${other}; two pages can't share a port on the server`;
    if (problem !== undefined) issue(at("port"), problem);
    ports.set(page.port, page.name);

    const pub = page.public;
    if (pub !== undefined) {
      if (plan.environment?.previews !== undefined) {
        issue(
          at("public"),
          "is refused in a preview environment: a public admin page runs on a persistent server; remove public",
        );
      }
      if (plan.target.provider === "own" && plan.target.home !== undefined) {
        issue(
          at("public"),
          "cannot be used in home mode (target.home): the home address updater keeps only the app's domain, not an admin page's hostname; use target.access \"tunnel\" with cloudflareAccess, or remove public",
        );
      }
      if (usesServerTunnel && linuxGsmOf(plan) !== undefined) {
        issue(
          at("public"),
          'cannot be used on a bare-metal LinuxGSM game server in Cloudflare Tunnel mode (target.access "tunnel"): native games run on a server with a public address, not through a Cloudflare Tunnel; set target.access to "public" or remove public',
        );
      } else if (usesServerTunnel && plan.dns.domain === undefined) {
        issue(
          at("public"),
          'cannot be used in Cloudflare Tunnel mode (target.access "tunnel") without dns.domain: a tunnel needs a web domain for its routes and SSH hostname; set target.access to "public" or remove public',
        );
      }
      const { dns } = plan;
      if (dns.provider !== "cloudflare" && dns.provider !== "none") {
        issue(
          at("public"),
          `is not supported with dns.provider "${dns.provider}" yet: OpsCrew currently creates public admin page DNS records only on Cloudflare (dns.provider "cloudflare") or with your own DNS (dns.provider "none"); switch dns.provider or remove public`,
        );
      }
      if (dns.domain === undefined && dns.zone === undefined) {
        issue(
          at("public"),
          "requires a domain (dns.domain or dns.zone): an admin page cannot be public without a domain for HTTPS; set a domain or remove public",
        );
      }
      if (FqdnSchema.safeParse(pub.hostname).success) {
        if (
          dns.domain !== undefined &&
          (pub.hostname === dns.domain || pub.hostname === `www.${dns.domain}`)
        ) {
          issue(
            at("public", "hostname"),
            `must differ from the app's domain (${dns.domain}) and its www. alias`,
          );
        }
        const takenBy = publicHosts.get(pub.hostname);
        if (takenBy !== undefined) {
          issue(
            at("public", "hostname"),
            `is already used by the admin page ${takenBy}; give each public admin page its own hostname`,
          );
        }
        publicHosts.set(pub.hostname, page.name);
        for (const clash of otherHostnames) {
          if (pub.hostname === clash.hostname) {
            issue(at("public", "hostname"), `must differ from ${clash.field} (${clash.hostname})`);
          }
        }
        if (dns.provider === "cloudflare" && dns.zone !== undefined) {
          if (pub.hostname !== dns.zone && !pub.hostname.endsWith(`.${dns.zone}`)) {
            issue(
              at("public", "hostname"),
              `must be inside ${dns.zone}, the app's Cloudflare zone`,
            );
          } else if (pub.cloudflareAccess !== undefined || dns.proxied) {
            const labels = pub.hostname.endsWith(`.${dns.zone}`)
              ? pub.hostname.slice(0, -(dns.zone.length + 1)).split(".")
              : [];
            if (labels.length >= 2) {
              issue(
                at("public", "hostname"),
                `must be one level below ${dns.zone}: Cloudflare's free certificate covers only ${dns.zone} and *.${dns.zone}, so ${pub.hostname} would fail HTTPS at Cloudflare's edge; use a name such as ${labels.join("-")}.${dns.zone}`,
              );
            }
          }
        }
      }
      if (pub.cloudflareAccess !== undefined) {
        const proxiedOnCloudflare =
          dns.provider === "cloudflare" &&
          dns.edge === undefined &&
          (dns.proxied || usesServerTunnel);
        if (!proxiedOnCloudflare) {
          issue(
            at("public", "cloudflareAccess"),
            'requires a domain served through Cloudflare\'s proxy or tunnel (dns.provider "cloudflare" with dns.proxied true and no dns.edge); enable Cloudflare proxying or use allowedCidrs instead',
          );
        } else if (
          !usesServerTunnel &&
          plan.security.httpAllowedFrom === "any" &&
          !httpAllowedFromReported
        ) {
          httpAllowedFromReported = true;
          issue(
            ["security", "httpAllowedFrom"],
            'must be "edge" (or use a Cloudflare Tunnel) when a public admin page uses cloudflareAccess: "any" allows direct requests to the server IP that bypass Cloudflare Access',
          );
        }
      }
      if (pub.allowedCidrs !== undefined) {
        if (usesServerTunnel) {
          issue(
            at("public", "allowedCidrs"),
            'cannot be used in Cloudflare Tunnel mode (target.access "tunnel"): traffic reaches the proxy on loopback from the tunnel connector; use cloudflareAccess instead',
          );
        } else {
          const activeDynamicEdge =
            dns.edge !== undefined
              ? (SHARED_HEADER_EDGE_IDS as readonly string[]).includes(dns.edge)
              : dns.proxied && (SHARED_HEADER_EDGE_IDS as readonly string[]).includes(dns.provider);
          if (activeDynamicEdge) {
            issue(
              at("public", "allowedCidrs"),
              `cannot be used behind ${dns.edge ?? dns.provider}'s dynamic-IP proxy: use direct DNS (dns.proxied false) or Cloudflare (with cloudflareAccess or allowedCidrs)`,
            );
          }
        }
      }
    }
  }

  // D4: a page of the app's own container holds its port on the server.
  if (pages.every(({ companion }) => companion !== undefined)) return;
  if (plan.deploy.strategy !== "recreate") {
    issue(
      ["deploy", "strategy"],
      'must be "recreate" when adminPorts lists a page of the app itself: two copies of the app can\'t hold the same port at once during a rolling deploy; set deploy.strategy to "recreate", or remove the page',
    );
  }
  if ((plan.app.servers ?? []).length > 0) {
    issue(
      ["app", "servers"],
      "is refused when adminPorts lists a page of the app itself: the page is on one server only; remove app.servers, or remove the page",
    );
  }
}
