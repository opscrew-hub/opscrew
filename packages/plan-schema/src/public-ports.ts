/**
 * `app.publicPorts` (feature 067): extra public TCP and UDP ports an app exposes outside
 * OpsCrew's web edge (such as mail ports 25/465/587/993 or game server UDP ports), the plan
 * cross-field rules that keep them safe and conflict-free, and helper readers.
 */
import { z } from "zod";
import { APP_SERVER } from "./components";
import { EDGE_PROVIDER_IDS } from "./edges";
import {
  type CloudProvider,
  isCloudProvider,
  isManagedCloudProvider,
  onOneServer,
  PortSchema,
} from "./enums";
import { webProcessOf } from "./health-check";
import { MAIL_SERVER_PORTS } from "./mail-server";
import { AppNameSchema } from "./names";
import { isSwarmAutoscaleOnly, targetName } from "./placement";

/** Transport protocol for a public port outside the web edge. */
export const PublicPortProtocolSchema = z.enum(["tcp", "udp"]);
export type PublicPortProtocol = z.output<typeof PublicPortProtocolSchema>;

/** How Docker Swarm publishes a public port: directly on the node (`host`) or via the routing mesh (`ingress`). */
export const PublicPortPublishModeSchema = z.enum(["host", "ingress"]);
export type PublicPortPublishMode = z.output<typeof PublicPortPublishModeSchema>;

/** Maximum number of extra public ports one app may declare. */
export const MAX_PUBLIC_PORTS = 32;

/** Standard mail ports whose declaration triggers reverse-DNS (PTR) and port-25 guidance. */
export const MAIL_PUBLIC_PORTS: ReadonlySet<number> = new Set([
  25, 110, 143, 465, 587, 993, 995, 4190,
]);

/** What a reserved port is kept for: host SSH (22/tcp) or OpsCrew's web edge (80/tcp, 443). */
function reservedFor(entry: {
  readonly port: number;
  readonly protocol: PublicPortProtocol;
}): "ssh" | "web" | undefined {
  if (entry.port === 22 && entry.protocol === "tcp") return "ssh";
  if ((entry.port === 80 && entry.protocol === "tcp") || entry.port === 443) return "web";
  return undefined;
}

/**
 * One extra public TCP or UDP port exposed on the app's server outside OpsCrew's web edge
 * (`app.publicPorts[]`, FR-6701).
 */
export const PublicPortSchema = z
  .strictObject({
    port: PortSchema.describe("Public port number on the server (1–65535)."),
    protocol: PublicPortProtocolSchema.describe('Transport protocol ("tcp" or "udp").'),
    containerPort: PortSchema.optional().describe(
      "Container port to forward to when different from the public port (defaults to port).",
    ),
    purpose: z
      .string()
      .trim()
      .min(1, { message: "must not be empty when given" })
      .max(120, { message: "must be at most 120 characters" })
      .regex(/^[^\r\n\0]+$/, { message: "must be a single line" })
      .optional()
      .describe("Short plain-text description of what the port serves (for plans and reports)."),
    publishMode: PublicPortPublishModeSchema.optional().describe(
      'Docker Swarm publish mode ("host" binds directly on dataNodeId and preserves real client source IPs; "ingress" uses Swarm\'s routing mesh). Accepted only on Swarm targets; defaults to "host" on Swarm.',
    ),
  })
  .superRefine((entry, ctx) => {
    const reserved = reservedFor(entry);
    if (reserved === "ssh") {
      ctx.addIssue({
        code: "custom",
        path: ["port"],
        message: "22/tcp is reserved for host SSH administration; choose a different port",
      });
    } else if (reserved === "web") {
      ctx.addIssue({
        code: "custom",
        path: ["port"],
        message: `${entry.port}/${entry.protocol} is reserved for OpsCrew's web edge; serve HTTP/HTTPS through app.port instead`,
      });
    }
  });
export type PublicPort = z.output<typeof PublicPortSchema>;

/**
 * Extra public TCP/UDP ports declared on `app.publicPorts` (1–32 entries, unique per
 * `(port, protocol)`). Same port number on different protocols (e.g. TCP + UDP) is allowed.
 */
export const PublicPortsSchema = z
  .array(PublicPortSchema)
  .min(1, { message: "must list at least one public port, or leave publicPorts out" })
  .max(MAX_PUBLIC_PORTS, {
    message: `supports at most ${MAX_PUBLIC_PORTS} public ports per app`,
  })
  .superRefine((ports, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < ports.length; i += 1) {
      const entry = ports[i] as PublicPort;
      const key = `${entry.protocol}:${entry.port}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "port"],
          message: `duplicate public port ${entry.port}/${entry.protocol}; list each port/protocol pair once`,
        });
      } else {
        seen.add(key);
      }
    }
  })
  .describe(
    "Extra public TCP/UDP ports exposed on the server outside the web edge (such as mail or game ports).",
  );

/**
 * `app.publicPortsIpv6`: the app's and its companions' public ports are on a Docker network with
 * IPv6 too, so visitors over IPv6 keep their own address. The user's to turn on, since a port the
 * app listens on over IPv4 only then doesn't answer over IPv6. Only `true` is written.
 */
export const PublicPortsIpv6Schema = z
  .literal(true)
  .describe(
    "Visitors over IPv6 reach app.publicPorts and companions[].publicPorts with their own address. The app must listen on :: too, or those ports stop answering over IPv6. Leave it out to keep IPv4 only inside Docker.",
  );

/** Returns the plan's declared public ports, or an empty array when none are declared (FR-6704). */
export function publicPortsOf(plan: {
  readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
}): readonly PublicPort[] {
  return plan.app.publicPorts ?? [];
}

/**
 * Returns every public port declared across `app.publicPorts` and enabled `companions[].publicPorts`
 * (FR-7002), or for a mail server its own ({@link MAIL_SERVER_PORTS}, FR-10307), feeding universally into firewall modules and SecOps checks without hardcoding providers.
 */
export function allPublicPortsOf(plan: {
  readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
  readonly companions?:
    | readonly {
        readonly enabled: boolean;
        readonly publicPorts?: readonly PublicPort[] | undefined;
      }[]
    | undefined;
  readonly mailServer?: unknown;
}): readonly PublicPort[] {
  if (plan.mailServer !== undefined) return MAIL_SERVER_PORTS;
  const appPorts = plan.app.publicPorts ?? [];
  const companionPorts = (plan.companions ?? []).flatMap((companion) =>
    companion.enabled ? (companion.publicPorts ?? []) : [],
  );
  return [...appPorts, ...companionPorts];
}

/**
 * The ports of {@link allPublicPortsOf} that a server's firewall needs a rule of its own for: a mail
 * server's web ports (80 and 443) are open as every app's are, by the web rules.
 */
export function firewallPortsOf(
  plan: Parameters<typeof allPublicPortsOf>[0],
): readonly PublicPort[] {
  const ports = allPublicPortsOf(plan);
  return plan.mailServer === undefined
    ? ports
    : ports.filter(({ port }) => port !== 80 && port !== 443);
}

/** The most ports `target.sharedPorts` may list (spec FR-9406). */
export const MAX_SHARED_PORTS = 128;

/**
 * A public port of another app on this server (`target.sharedPorts[]`, spec FR-9406): the app's
 * name, the port and its protocol.
 */
export const SharedPortSchema = z
  .strictObject({
    /** The app on this server the port is for (its plan's `app.name`). */
    app: AppNameSchema,
    port: PortSchema,
    protocol: PublicPortProtocolSchema,
  })
  .superRefine((entry, ctx) => {
    const reserved = reservedFor(entry);
    if (reserved === undefined) return;
    ctx.addIssue({
      code: "custom",
      path: ["port"],
      message: `${entry.port}/${entry.protocol} is reserved for ${reserved === "ssh" ? "host SSH administration" : "OpsCrew's web edge"}, which the server opens on its own; remove this entry`,
    });
  });
export type SharedPort = z.output<typeof SharedPortSchema>;

/**
 * The public ports of the other apps on a server OpsCrew created (`target.sharedPorts`, spec
 * FR-9406): at most 128, each port and protocol once. Written by the first app's design from the
 * second apps' records; read by the server's cloud firewall and its own.
 */
export const SharedPortsSchema = z
  .array(SharedPortSchema)
  .max(MAX_SHARED_PORTS, {
    message: `may list at most ${MAX_SHARED_PORTS} ports; the server's firewalls open no more for the other apps`,
  })
  .superRefine((ports, ctx) => {
    const seen = new Set<string>();
    for (const [index, entry] of ports.entries()) {
      const key = `${entry.port}/${entry.protocol}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "port"],
          message: `repeats ${key}; list each port and protocol once, as two apps can't share a port`,
        });
      }
      seen.add(key);
    }
  });

/**
 * Which addresses may reach the web ports (80 and 443) of a server whose first app has no website,
 * while other apps' websites run there (`target.sharedWeb`, spec 108 FR-10804): `cloudflare` when
 * those are behind Cloudflare's proxy. Absent: every address. Written by the first app's design
 * from the other apps' records.
 */
export const SharedWebSchema = z.enum(["cloudflare"]);
export type SharedWeb = z.output<typeof SharedWebSchema>;

/**
 * Whom ports 80 and 443 of a server are open to: everyone (`any`), or only the addresses of the
 * edge provider named (`deployment.webPortsOpenTo`, spec 108).
 */
export const WebPortsOpenToSchema = z.enum(["any", ...EDGE_PROVIDER_IDS]);
export type WebPortsOpenTo = z.output<typeof WebPortsOpenToSchema>;

/**
 * `target.sharedWeb` is only for an app without a website: one that serves the web decides with its
 * own `dns.proxied` (spec 108 D1). A native game serves none, whatever `app.port` says. Called from
 * `DeployPlanObjectSchema`; a mail server refuses it in `checkMailServer`.
 */
export function checkSharedWeb(
  plan: {
    readonly app: { readonly port?: number | undefined };
    readonly gameServer?: { readonly runtime?: string | undefined } | undefined;
    readonly target: { readonly provider: string; readonly sharedWeb?: SharedWeb | undefined };
  },
  ctx: z.RefinementCtx,
): void {
  if (plan.target.sharedWeb === undefined || webProcessOf(plan) === undefined) return;
  if (plan.gameServer?.runtime === "linuxgsm") return;
  ctx.addIssue({
    code: "custom",
    path: ["target", "sharedWeb"],
    message:
      "is only for an app without a website: this app serves the web, so its own dns.proxied decides which addresses reach ports 80 and 443; remove target.sharedWeb",
  });
}

/** What {@link serverPublicPortsOf} and {@link checkSharedPorts} read of a plan. */
interface ServerPortsPlanFields {
  readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
  readonly companions?:
    | readonly {
        readonly enabled: boolean;
        readonly publicPorts?: readonly PublicPort[] | undefined;
      }[]
    | undefined;
  readonly target: {
    readonly provider: string;
    readonly sharedPorts?: readonly SharedPort[] | undefined;
  };
  readonly mailServer?: unknown;
}

/**
 * Every public port the server's firewalls open (spec FR-9407): {@link firewallPortsOf}, then
 * `target.sharedPorts`, the other apps' ports on a server OpsCrew created.
 */
export function serverPublicPortsOf(plan: ServerPortsPlanFields): readonly PublicPort[] {
  const shared = (plan.target.sharedPorts ?? []).map(({ port, protocol }) => ({ port, protocol }));
  return [...firewallPortsOf(plan), ...shared];
}

/**
 * True for a server OpsCrew creates at a cloud provider, whose firewall it renders from
 * {@link serverPublicPortsOf}: the provider's cloud firewall, or the server's own where the
 * provider has none. A `target.sharedPorts` that misses another app's port closes it there.
 */
export function rendersServerFirewall<T extends { provider: string }>(
  target: T,
): target is Extract<T, { provider: CloudProvider }> {
  return isCloudProvider(target.provider);
}

/**
 * `target.sharedPorts` never lists one of the plan's own public ports (spec FR-9406). Called from
 * `DeployPlanObjectSchema`.
 */
export function checkSharedPorts(plan: ServerPortsPlanFields, ctx: z.RefinementCtx): void {
  const own = allPublicPortsOf(plan);
  for (const [index, entry] of (plan.target.sharedPorts ?? []).entries()) {
    if (!own.some((port) => port.port === entry.port && port.protocol === entry.protocol)) {
      continue;
    }
    ctx.addIssue({
      code: "custom",
      path: ["target", "sharedPorts", index],
      message: `is ${entry.port}/${entry.protocol}, this app's own public port too, and two apps can't share a port; move ${entry.app} or this app to another port, then remove this entry`,
    });
  }
}

/**
 * True when the plan declares any standard TCP mail port (25, 110, 143, 465, 587, 993, 995, 4190)
 * on `app.publicPorts` or any enabled companion's `publicPorts`. Counts TCP only, matching
 * SMTP/POP3/IMAP/ManageSieve.
 */
export function hasMailPublicPorts(plan: {
  readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
  readonly companions?:
    | readonly {
        readonly enabled: boolean;
        readonly publicPorts?: readonly PublicPort[] | undefined;
      }[]
    | undefined;
}): boolean {
  return allPublicPortsOf(plan).some(
    (entry) => entry.protocol === "tcp" && MAIL_PUBLIC_PORTS.has(entry.port),
  );
}

/** Formats one public port entry concisely for logs, tables, and summaries (e.g. `25/tcp` or `25->2525/tcp`). */
export function formatPublicPort(
  entry: Pick<PublicPort, "port" | "protocol" | "containerPort">,
): string {
  const mapping =
    entry.containerPort !== undefined && entry.containerPort !== entry.port
      ? `${entry.port}->${entry.containerPort}`
      : `${entry.port}`;
  return `${mapping}/${entry.protocol}`;
}

function refusedTargetName(provider: string): string {
  if (isManagedCloudProvider(provider)) return "a managed cloud target";
  return targetName(provider);
}

/** What {@link checkPublicPorts} reads of a plan. */
export interface PublicPortsPlanFields {
  readonly app: {
    readonly port?: number | undefined;
    readonly publicPorts?: readonly PublicPort[] | undefined;
    readonly publicPortsIpv6?: true | undefined;
    readonly servers?: readonly string[] | undefined;
  };
  readonly companions?: Parameters<typeof allPublicPortsOf>[0]["companions"];
  readonly gameServer?: { readonly runtime?: string | undefined } | undefined;
  readonly target: {
    readonly provider: string;
    readonly access?: string | undefined;
    readonly home?: unknown;
    readonly swarm?: true | undefined;
    readonly web?: { readonly mode: string; readonly port?: number | undefined } | undefined;
  };
  readonly deploy: {
    readonly strategy: string;
  };
  readonly scaling?: unknown;
  readonly environment?: { readonly previews?: unknown } | undefined;
  readonly network?:
    | {
        readonly members?: readonly { readonly name: string; readonly port: number }[] | undefined;
      }
    | undefined;
  readonly gitea?:
    | {
        readonly enabled: boolean;
        readonly ssh?: { readonly enabled: boolean; readonly port: number } | undefined;
      }
    | undefined;
}

/**
 * The TCP port a Portainer Swarm publishes for the user's own reverse proxy (`target.web.port`),
 * which no public port may take. An app without a web process publishes none.
 */
export function swarmProxyPortOf(
  plan: Pick<PublicPortsPlanFields, "app" | "target">,
): number | undefined {
  const { provider, swarm, web } = plan.target;
  if (provider !== "portainer" || swarm !== true || webProcessOf(plan) === undefined) {
    return undefined;
  }
  return web?.mode === "proxy" ? web.port : undefined;
}

/**
 * Plan cross-field rules for `app.publicPorts` (FR-6702 and FR-6703).
 * Called from `DeployPlanObjectSchema`.
 */
export function checkPublicPorts(plan: PublicPortsPlanFields, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  const ports = plan.app.publicPorts;
  const onSwarm = plan.target.swarm === true;
  if (plan.app.publicPortsIpv6 === true && onSwarm) {
    issue(
      ["app", "publicPortsIpv6"],
      "does nothing here: a Docker Swarm (target.swarm) publishes ports through its own networks; remove it",
    );
  } else if (plan.app.publicPortsIpv6 === true) {
    const native = plan.gameServer?.runtime === "linuxgsm";
    const { companions } = plan;
    if (allPublicPortsOf({ app: native ? {} : plan.app, companions }).length === 0) {
      issue(
        ["app", "publicPortsIpv6"],
        native
          ? "does nothing here: the game runs on the server itself, not in Docker, and sees every player's own address; remove it"
          : "needs a port in app.publicPorts or companions[].publicPorts; add one, or remove it",
      );
    }
  }
  if (ports === undefined || ports.length === 0) return;

  if (!onSwarm) {
    for (let i = 0; i < ports.length; i += 1) {
      const entry = ports[i] as PublicPort;
      if (entry.publishMode !== undefined) {
        issue(
          ["app", "publicPorts", i, "publishMode"],
          "is only for a Docker Swarm (target.swarm): choose host or ingress only on a Swarm target, or remove publishMode",
        );
      }
    }
  }

  // FR-6703 / FR-11321: target restrictions (cloud server, own server with access: public and no home, or Swarm).
  if (!onOneServer(plan.target.provider) && !onSwarm) {
    issue(
      ["target", "provider"],
      `is refused with ${refusedTargetName(plan.target.provider)}: public ports outside the web edge run only on a server OpsCrew creates, your own server, or a Docker Swarm; choose such a target, or remove app.publicPorts`,
    );
  } else if (plan.target.provider === "own") {
    if (plan.target.access !== "public") {
      issue(
        ["target", "access"],
        'must be "public" when app.publicPorts is set: a tunnel forwards only HTTP/HTTPS, not raw TCP/UDP ports; set target.access to "public", or remove app.publicPorts',
      );
    }
    if (plan.target.home !== undefined) {
      issue(
        ["target", "home"],
        "is refused when app.publicPorts is set: home hosting publishes only the web address; remove target.home, or remove app.publicPorts",
      );
    }
  }

  // FR-6703: recreate strategy required on standalone servers so old and new containers never fight
  // for the same host port. On Swarm, mode: host services enforce order: stop-first per service,
  // while mode: ingress services support rolling start-first updates and multiple replicas.
  if (!onSwarm && plan.deploy.strategy !== "recreate") {
    issue(
      ["deploy", "strategy"],
      'must be "recreate" when app.publicPorts is set: two copies of the app cannot bind the same host port at once during a rolling deploy; set deploy.strategy to "recreate", or remove app.publicPorts',
    );
  }

  // FR-6703: incompatible with multi-copy web servers, scaling/canary, and PR previews.
  if (plan.app.servers !== undefined && plan.app.servers.length > 0) {
    issue(
      ["app", "servers"],
      "is refused when app.publicPorts is set: public host ports run on a single server; remove app.servers, or remove app.publicPorts",
    );
  }
  if (plan.scaling !== undefined) {
    // On Swarm, scaling.swarmAutoscale checks mode: host ports itself (mode: ingress is allowed).
    if (!isSwarmAutoscaleOnly(plan)) {
      issue(
        ["scaling"],
        "is refused when app.publicPorts is set: scaling and canary rollouts run multiple copies on the same host ports; remove scaling, or remove app.publicPorts",
      );
    }
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      ["environment", "previews"],
      "is refused when app.publicPorts is set: preview environments share one server and cannot bind the same host ports per pull request; remove environment.previews, or remove app.publicPorts",
    );
  }

  // FR-6702: WireGuard UDP port collision on the app server (only the `app` member is checked
  // because public ports run solely on the app's server).
  const wgPort = plan.network?.members?.find((member) => member.name === APP_SERVER)?.port;
  // FR-6702: self-hosted Gitea SSH TCP port collision when enabled.
  const giteaSshPort =
    plan.gitea?.enabled === true && plan.gitea.ssh?.enabled === true
      ? plan.gitea.ssh.port
      : undefined;
  const portainerProxyPort = swarmProxyPortOf(plan);

  for (let i = 0; i < ports.length; i += 1) {
    const entry = ports[i] as PublicPort;
    if (onSwarm && plan.gameServer !== undefined && entry.publishMode === "ingress") {
      issue(
        ["app", "publicPorts", i, "publishMode"],
        'cannot be "ingress" for a game server (gameServer): game traffic needs real client source IPs and UDP session affinity on dataNodeId; set publishMode to "host" or remove publishMode',
      );
    }
    if (wgPort !== undefined && entry.protocol === "udp" && entry.port === wgPort) {
      issue(
        ["app", "publicPorts", i, "port"],
        `${entry.port}/udp is already used by this app's WireGuard private network; choose a different UDP port`,
      );
    }
    if (giteaSshPort !== undefined && entry.protocol === "tcp" && entry.port === giteaSshPort) {
      issue(
        ["app", "publicPorts", i, "port"],
        `${entry.port}/tcp is already used by self-hosted Gitea SSH (gitea.ssh.port); choose a different TCP port`,
      );
    }
    if (
      portainerProxyPort !== undefined &&
      entry.protocol === "tcp" &&
      entry.port === portainerProxyPort
    ) {
      issue(
        ["app", "publicPorts", i, "port"],
        `${entry.port}/tcp is already used by Portainer's reverse-proxy port (target.web.port); choose a different TCP port or change target.web.port`,
      );
    }
  }
}
