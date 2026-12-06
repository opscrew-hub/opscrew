/**
 * `app.publicPorts` (feature 067): extra public TCP and UDP ports an app exposes outside
 * OpsCrew's web edge (such as mail ports 25/465/587/993 or game server UDP ports), the plan
 * cross-field rules that keep them safe and conflict-free, and helper readers.
 */
import { z } from "zod";
import { APP_SERVER } from "./components";
import { isManagedCloudProvider, onOneServer, PortSchema } from "./enums";
import { targetName } from "./placement";

/** Transport protocol for a public port outside the web edge. */
export const PublicPortProtocolSchema = z.enum(["tcp", "udp"]);
export type PublicPortProtocol = z.output<typeof PublicPortProtocolSchema>;

/** Maximum number of extra public ports one app may declare. */
export const MAX_PUBLIC_PORTS = 32;

/** Standard mail ports whose declaration triggers reverse-DNS (PTR) and port-25 guidance. */
export const MAIL_PUBLIC_PORTS: ReadonlySet<number> = new Set([
  25, 110, 143, 465, 587, 993, 995, 4190,
]);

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
  })
  .superRefine((entry, ctx) => {
    if (entry.port === 22 && entry.protocol === "tcp") {
      ctx.addIssue({
        code: "custom",
        path: ["port"],
        message: "22/tcp is reserved for host SSH administration; choose a different port",
      });
    } else if (
      (entry.port === 80 && entry.protocol === "tcp") ||
      (entry.port === 443 && (entry.protocol === "tcp" || entry.protocol === "udp"))
    ) {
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

/** Returns the plan's declared public ports, or an empty array when none are declared (FR-6704). */
export function publicPortsOf(plan: {
  readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
}): readonly PublicPort[] {
  return plan.app.publicPorts ?? [];
}

/**
 * Returns every public port declared across `app.publicPorts` and enabled `companions[].publicPorts`
 * (FR-7002), feeding universally into firewall modules and SecOps checks without hardcoding providers.
 */
export function allPublicPortsOf(plan: {
  readonly app: { readonly publicPorts?: readonly PublicPort[] | undefined };
  readonly companions?:
    | readonly {
        readonly enabled: boolean;
        readonly publicPorts?: readonly PublicPort[] | undefined;
      }[]
    | undefined;
}): readonly PublicPort[] {
  const appPorts = plan.app.publicPorts ?? [];
  const companionPorts = (plan.companions ?? []).flatMap((companion) =>
    companion.enabled ? (companion.publicPorts ?? []) : [],
  );
  return [...appPorts, ...companionPorts];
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
    readonly publicPorts?: readonly PublicPort[] | undefined;
    readonly servers?: readonly string[] | undefined;
  };
  readonly target: {
    readonly provider: string;
    readonly access?: string | undefined;
    readonly home?: unknown;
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
 * Plan cross-field rules for `app.publicPorts` (FR-6702 and FR-6703).
 * Called from `DeployPlanObjectSchema`.
 */
export function checkPublicPorts(plan: PublicPortsPlanFields, ctx: z.RefinementCtx): void {
  const ports = plan.app.publicPorts;
  if (ports === undefined || ports.length === 0) return;

  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });

  // FR-6703: target restrictions (cloud server or own server with access: public and no home).
  if (!onOneServer(plan.target.provider)) {
    issue(
      ["target", "provider"],
      `is refused with ${refusedTargetName(plan.target.provider)}: public ports outside the web edge run only on a server OpsCrew creates or your own server; choose such a target, or remove app.publicPorts`,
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

  // FR-6703: recreate strategy required so old and new containers never fight for the same host port.
  if (plan.deploy.strategy !== "recreate") {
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
    issue(
      ["scaling"],
      "is refused when app.publicPorts is set: scaling and canary rollouts run multiple copies on the same host ports; remove scaling, or remove app.publicPorts",
    );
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

  for (let i = 0; i < ports.length; i += 1) {
    const entry = ports[i] as PublicPort;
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
  }
}
