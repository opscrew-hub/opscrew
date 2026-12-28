/**
 * `adminPorts` (feature 120): pages for the admins of an app, a companion or a game, each on a TCP
 * port of its own. A page is open to nobody until `opscrew vpn grant <device> <name>` lets one
 * device of the app's private network reach it.
 */
import { z } from "zod";
import { type CompanionService, companionsOf } from "./companions";
import { ComponentNameSchema } from "./components";
import { onOneServer, PortSchema } from "./enums";
import { type GameServerSettings, type LinuxGsmPort, linuxGsmOf } from "./game-server";
import { linuxGsmRconGame } from "./linuxgsm-rcon";
import { targetName } from "./placement";
import { allPublicPortsOf, type PublicPort, type SharedPort } from "./public-ports";

/** The most pages a plan may list. */
const MAX_ADMIN_PORTS = 16;

/** One admin page (`adminPorts[]`, FR-12001). */
export const AdminPortSchema = z.strictObject({
  name: ComponentNameSchema.describe(
    "The page's name, for opscrew vpn grant; no service or other page has it.",
  ),
  port: PortSchema.describe("The TCP port the page listens on, the same on the server."),
  companion: ComponentNameSchema.optional().describe(
    "The companion whose page it is; absent for the app's or the game's own.",
  ),
});
export type AdminPort = z.output<typeof AdminPortSchema>;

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
    readonly swarm?: boolean | undefined;
    readonly sharedPorts?: readonly SharedPort[] | undefined;
  };
  readonly deploy: { readonly strategy: string };
  readonly gameServer?: GameServerSettings | undefined;
  readonly gitea?:
    | {
        readonly enabled: boolean;
        readonly ssh?: { readonly enabled: boolean; readonly port: number } | undefined;
      }
    | undefined;
}

/** The ports the server keeps for SSH and the web edge. */
const RESERVED_PORTS: ReadonlySet<number> = new Set([22, 80, 443]);

/** 7 Days to Die's Telnet port in LinuxGSM's settings, for a game whose plan lists no ports. */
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
    entry !== undefined
      ? isConsolePort(entry, game.serverScript)
      : !lists && game.serverScript === "sdtdserver" && port === SDTD_TELNET_PORT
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
  for (const [index, page] of pages.entries()) {
    const at = (field: string) => ["adminPorts", index, field];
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
