/**
 * The app as a mail server (feature 103): `mailServer` names mailcow, a complete mail server with
 * containers, a web server and certificates of its own, on a server nothing else runs on. Its
 * settings, what it needs of a server, its ports, and the plan's rules for it. Three of mailcow's
 * containers can control the server, so anything else there would be within their reach.
 */
import { z } from "zod";
import { FqdnSchema, onOneServer } from "./enums";
import { mailServerEnabled } from "./mail-server-gate";
import type { PublicPort } from "./public-ports";

/** What a server needs for mailcow (its own system requirements; research 2 and 4). */
export const MAIL_SERVER_NEEDS = {
  /** The server's memory. */
  memoryMb: 6144,
  /**
   * The least memory a server sold with {@link MAIL_SERVER_NEEDS.memoryMb} may report: the kernel
   * and the firmware keep some for themselves.
   */
  reportedMemoryMb: 5632,
  swapMb: 1024,
  /** Free disk, before any mail. */
  diskGb: 20,
  /** The memory mailcow advises for about 5 to 10 users. */
  advisedMemoryMb: 8192,
  /** The systems OpsCrew sets up that mailcow supports, from `from` to `to` (none: any newer). */
  systems: {
    ubuntu: { name: "Ubuntu", from: 22.04, to: undefined },
    debian: { name: "Debian", from: 11, to: 13 },
  },
} as const;

/** Every port mailcow answers the internet on, and so the only ones a firewall opens for it. */
export const MAIL_SERVER_PORTS: readonly PublicPort[] = (
  [
    [25, "mail from other servers (SMTP)"],
    [80, "certificates (HTTP)"],
    [110, "reading mail (POP3)"],
    [143, "reading mail (IMAP)"],
    [443, "webmail and administration (HTTPS)"],
    [465, "sending mail (SMTP with TLS)"],
    [587, "sending mail (SMTP)"],
    [993, "reading mail (IMAP with TLS)"],
    [995, "reading mail (POP3 with TLS)"],
    [4190, "mail filters (ManageSieve)"],
  ] as const
).map(([port, purpose]) => ({ port, protocol: "tcp", purpose }));

/** Names under the mail domain that mail programs look up, each a record of its own. */
const CLIENT_NAMES = ["autodiscover", "autoconfig"];

/** True for a time zone as the system's database spells it, such as `Europe/Berlin`. */
function isTimeZone(name: string): boolean {
  // `Intl` also takes offsets and any letter case, which mailcow's containers don't.
  if (!/^[A-Z][A-Za-z_]*(?:\/[A-Za-z0-9_+-]+)*$/.test(name)) return false;
  try {
    const known = new Intl.DateTimeFormat("en", { timeZone: name }).resolvedOptions().timeZone;
    return known === name || known.toLowerCase() !== name.toLowerCase();
  } catch {
    return false;
  }
}

/** `mailServer`: the mail server the app is. */
export const MailServerSchema = z
  .strictObject({
    runtime: z
      .literal("mailcow", { error: 'must be "mailcow", the mail server OpsCrew sets up' })
      .describe("The mail server: mailcow, on a server of its own."),
    hostname: FqdnSchema.describe(
      "The mail server's own name, under the mail domain, such as mail.example.com: its web page, its certificate and its MX record.",
    ),
    domain: FqdnSchema.describe(
      "The first mail domain, the part after @ in its addresses, such as example.com; others are added on mailcow's own web page.",
    ),
    timezone: z
      .string()
      .refine(isTimeZone, {
        message: "must be a time zone's name, such as `Europe/Berlin` or `UTC`",
      })
      .describe("The server's time zone, such as Europe/Berlin."),
  })
  .superRefine(({ hostname, domain }, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", path: ["hostname"], message });
    if (!hostname.endsWith(`.${domain}`)) {
      issue(`must be a name under the mail domain ${domain}, such as mail.${domain}`);
    } else if (CLIENT_NAMES.some((name) => hostname === `${name}.${domain}`)) {
      issue(
        `can't be ${hostname}: mail programs look that name up to find the server; use another, such as mail.${domain}`,
      );
    }
  });
export type MailServer = z.output<typeof MailServerSchema>;

/** Why a mail server gets a server of its own, as every refusal says it. */
export const MAIL_SERVER_ALONE =
  "a mail server needs a server of its own, because three of mailcow's containers can control the whole server";

/** Said wherever a plan or design names a mail server while the gate is closed. */
export const MAIL_SERVER_UNAVAILABLE =
  "isn't available in this version of OpsCrew yet: it can't set up a whole mail server";

type Switch = { enabled?: boolean | undefined } | undefined;

/** What {@link checkMailServer} reads of a plan. */
export interface MailServerPlanFields {
  mailServer?: MailServer | undefined;
  app: {
    port?: number | undefined;
    healthCheck?: { kind: string } | undefined;
    build?: unknown;
    releaseCommand?: unknown;
    publicPorts?: unknown;
    publicPortsIpv6?: unknown;
    capAdd?: unknown;
    servers?: readonly string[] | undefined;
  };
  target: {
    provider: string;
    access?: string | undefined;
    home?: unknown;
    shares?: unknown;
    swarm?: unknown;
    sharedPorts?: readonly unknown[] | undefined;
    sharedWeb?: unknown;
  };
  environment?: { runner?: string | undefined; previews?: unknown } | undefined;
  dns: {
    provider: string;
    domain?: string | undefined;
    zone?: string | undefined;
    proxied: boolean;
    www?: boolean | undefined;
    edge?: unknown;
  };
  security: {
    httpAllowedFrom?: string | undefined;
    basicAuth?: unknown;
    cloudflareAccess?: unknown;
  };
  deploy: { strategy: string };
  services: readonly unknown[];
  processes: { workers: readonly unknown[]; cron: readonly unknown[] };
  companions?: readonly unknown[] | undefined;
  storage?: unknown;
  servers?: readonly unknown[] | undefined;
  scaling?: unknown;
  network?: unknown;
  gameServer?: unknown;
  dataEncryption?: unknown;
  retarget?: unknown;
  snapshots?: { drills?: unknown } | undefined;
  portainer?: Switch;
  gitea?: Switch;
  headscale?: Switch;
  observability?:
    | { check?: Switch; beszel?: Switch; grafanaCloud?: Switch; monitoring?: Switch }
    | undefined;
}

/**
 * The plan's rules for a mail server (FR-10301, FR-10302): the release's gate, a server of its own
 * that the internet reaches, nothing of an app beside it, and DNS records that lead straight to it.
 */
export function checkMailServer(plan: MailServerPlanFields, ctx: z.RefinementCtx): void {
  const { mailServer: mail, app, target, dns } = plan;
  if (mail === undefined) return;
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: "custom", path: path.split("."), message });
  if (!mailServerEnabled()) {
    issue(
      "mailServer",
      `${MAIL_SERVER_UNAVAILABLE}; remove mailServer, or update OpsCrew once a release supports it`,
    );
    return;
  }

  // The server: one OpsCrew creates or the user owns, for the mail server alone.
  if (!onOneServer(target.provider)) {
    issue(
      "target.provider",
      `can't be "${target.provider}": ${MAIL_SERVER_ALONE}; choose a server OpsCrew creates or your own server`,
    );
    return;
  }
  const alone = (path: string, present: boolean, fix: string) => {
    if (present) issue(path, `can't go with mailServer: ${MAIL_SERVER_ALONE}; ${fix}`);
  };
  const on = (part: Switch) => part?.enabled === true;
  alone("target.shares", target.shares !== undefined, "choose a server no other app runs on");
  alone("target.sharedPorts", (target.sharedPorts ?? []).length > 0, "move the other apps away");
  alone("target.sharedWeb", target.sharedWeb !== undefined, "move the other apps away");
  alone("target.swarm", target.swarm !== undefined, "choose a server outside a Docker Swarm");
  alone(
    "environment.runner",
    (plan.environment?.runner ?? "github") !== "github",
    'the mail server has no deploy workflow, so set environment.runner to "github"',
  );
  alone(
    "environment.previews",
    plan.environment?.previews !== undefined,
    "remove environment.previews",
  );
  for (const [path, addon] of [
    ["portainer", plan.portainer],
    ["gitea", plan.gitea],
    ["headscale", plan.headscale],
    ["observability.beszel", plan.observability?.beszel],
    ["observability.grafanaCloud", plan.observability?.grafanaCloud],
    ["observability.monitoring", plan.observability?.monitoring],
  ] as const) {
    alone(`${path}.enabled`, on(addon), `set ${path}.enabled to false`);
  }
  if (target.access === "tunnel") {
    issue(
      "target.access",
      'must be "public" for a mail server: other mail servers connect to it directly, which a Cloudflare Tunnel can\'t carry',
    );
  }
  if (target.home !== undefined) {
    issue(
      "target.home",
      "can't go with mailServer: a mail server needs a fixed public address with reverse DNS; choose a server outside your home",
    );
  }

  // The app: mailcow's own installer runs it, so nothing is built, deployed or run beside it.
  if (app.healthCheck?.kind !== "process") {
    issue(
      app.port === undefined ? "app.healthCheck" : "app.port",
      "can't be set for a mail server, which has its own web server: remove app.port and app.healthPath, and set app.healthCheck to { kind: process }",
    );
  }
  const unused = (path: string, present: boolean) => {
    if (present) {
      issue(
        path,
        "can't go with mailServer: mailcow brings everything it runs, and OpsCrew neither builds nor runs anything beside it; remove it",
      );
    }
  };
  unused("app.build", app.build !== undefined);
  unused("app.releaseCommand", app.releaseCommand !== undefined);
  unused("app.publicPorts", app.publicPorts !== undefined);
  unused("app.publicPortsIpv6", app.publicPortsIpv6 !== undefined);
  unused("app.capAdd", app.capAdd !== undefined);
  unused("app.servers", (app.servers ?? []).length > 0);
  unused("services", plan.services.length > 0);
  unused("processes.workers", plan.processes.workers.length > 0);
  unused("processes.cron", plan.processes.cron.length > 0);
  unused("companions", (plan.companions ?? []).length > 0);
  unused("storage", plan.storage !== undefined);
  unused("servers", (plan.servers ?? []).length > 0);
  unused("scaling", plan.scaling !== undefined);
  unused("network", plan.network !== undefined);
  unused("gameServer", plan.gameServer !== undefined);
  unused("security.basicAuth", plan.security.basicAuth !== undefined);
  unused("security.cloudflareAccess", plan.security.cloudflareAccess !== undefined);
  const unsupported = (path: string, present: boolean, what: string) => {
    if (present) issue(path, `can't go with mailServer: OpsCrew can't ${what} yet; remove it`);
  };
  unsupported("dataEncryption", plan.dataEncryption !== undefined, "encrypt a mail server's data");
  unsupported("retarget", plan.retarget !== undefined, "move a mail server to another server");
  unsupported(
    "snapshots.drills",
    plan.snapshots?.drills !== undefined,
    "run a restore drill of a mail server",
  );
  unsupported(
    "observability.check.enabled",
    on(plan.observability?.check),
    "check a mail server on a schedule",
  );
  if (plan.deploy.strategy !== "recreate") {
    issue("deploy.strategy", 'must be "recreate" for a mail server, which runs once');
  }

  // DNS: the mail server's own name, never behind a proxy, in the zone of its mail domain.
  if (dns.proxied || dns.edge !== undefined) {
    issue(
      dns.proxied ? "dns.proxied" : "dns.edge",
      "can't be set for a mail server: a web proxy carries no mail; set dns.proxied to false and remove dns.edge",
    );
  }
  if (dns.domain !== undefined && dns.domain !== mail.hostname) {
    issue("dns.domain", `must be the mail server's own name, ${mail.hostname}`);
  }
  if (dns.www === true) issue("dns.www", "must be false for a mail server");
  const { zone } = dns;
  if (zone !== undefined && mail.domain !== zone && !mail.domain.endsWith(`.${zone}`)) {
    issue(
      "dns.zone",
      `must hold the mail domain ${mail.domain}, whose MX, SPF and DMARC records go there`,
    );
  }
  if (plan.security.httpAllowedFrom === "edge") {
    issue(
      "security.httpAllowedFrom",
      'must be "any" for a mail server: its certificates need port 80 open to everyone',
    );
  }
}
