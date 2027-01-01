/**
 * The new side of a move onto the server OpsCrew created for another app, the first app (feature
 * 030, plan 16.): the move's app becomes a second app there. Its target is an own target that
 * names the first app (`target.shares`), and design's second-app checks run with the moving app's
 * plan before any change.
 */

import { readableRecords } from "@opscrew/connector-ssh-host";
import { listText, lowerFirst, OpsCrewError, toPosixRelative } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  CADDY_MEMORY_MB,
  caddyMemoryMb,
  EDGE_PROXIES,
  type EdgeProxy,
  edgeMemoryMb,
  edgeProxy,
} from "@opscrew/iac-templates";
import {
  type CostEstimate,
  type DeployPlan,
  isCloudTarget,
  linuxGsmOf,
  monitoringOf,
  type OwnDeployTarget,
  targetArch,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { memoryText } from "../design/components";
import {
  besidePortsText,
  distinctAmounts,
  noServerCost,
  quotedApps,
  requireSharedEdge,
  sharedAccessWarning,
  sharedPriceNote,
} from "../design/own";
import { ownServerFreeDiskGb, ownServerMemory, type ServerApp } from "../design/sizing";
import { recordSharedServerAnswers } from "../interview/own-server";
import { refusedBeforeChange } from "../previews/host";
import { readEdgeOver } from "../provision/origin-tls";
import { connectSecondApp, secondAppAdapter } from "../provision/own";
import { appMemoryMb, type OwnShares, readDeployPublicKey, type ServerAddress } from "../shared";
import { ownServerFacts } from "../shared/own-server";
import { requireReadableRecords, requireSecondAppFits } from "../shared/own-server-design";
import { extraServers, hasExtraServers } from "../shared/servers";
import { firstApp, hostDescription, servesWeb } from "../shares/first-app";
import { otherAppsMemory } from "../shares/guard";
import { firstAppFolderNeeded, hasFirstAppFolder } from "../shares/reference";
import { proxiedText, type ServingThere, servingThere } from "../shares/serving";
import { firstAppWeb, letsIn, siteServing, type WebPorts, webPorts } from "../shares/web-ports";
import { sameAddress } from "./servers";
import { RUN_COMMAND } from "./texts";
import type { RetargetServices } from "./types";

/** The command a refusal of a move beside another app says to run again. */
const AGAIN = `${RUN_COMMAND} --to own`;

/** The new side beside the first app, once checked ({@link besideFirstApp}). */
export interface BesideFirstApp {
  /** The own target that names the first app and where OpsCrew created its server. */
  target: OwnDeployTarget;
  /** Nothing: the server is the first app's, which pays for it. */
  cost: CostEstimate;
  /** The first app's server's addresses, which DNS points to after the switch. */
  address: ServerAddress;
  /** The server's free disk in GB, as inspected: the move's copy must fit there. */
  diskFreeGb: number;
  /** The summary's lines: the memory left, why there is no server cost, the shared-access warning. */
  notes: string[];
}

/**
 * The new side of a move beside the first app that `ref` names (spec FR-3021 to FR-3023), checked
 * before any change as design checks a second app (FR-3002, FR-3003), each refusal ending "Nothing
 * was changed.":
 * - a first app known only by the server's facts (feature 095): the move reads its folder;
 * - the first app as {@link firstApp} reads and refuses it (an app on a server the user owns, one
 *   not provisioned on this computer, previews, closed public SSH, a private network, another
 *   second app, a first app in the middle of a move);
 * - the server the app already runs on (`from`, the old side's address);
 * - what changes the whole server, which is the first app's: the app's private network, Portainer,
 *   Beszel and self-hosted monitoring;
 * - for a website, another proxy than the one the first app's server runs, another way of serving
 *   than the websites there (behind Cloudflare's proxy or DNS only), or Cloudflare's proxy next to
 *   an app with public ports; read from the server's records and its running proxy when the first
 *   app has no website (feature 108);
 * - a server whose firewall would keep the site's visitors away, or may (`webPorts`, feature 108):
 *   it lets only Cloudflare's addresses in, which an earlier website there needed, or nothing says
 *   whom it lets in since its last apply;
 * - a record on the server OpsCrew can't read;
 * - less free disk than the app needs for its images and updates (`ownServerFreeDiskGb`);
 * - too little memory beside the first app's limits and the other apps' records, the edge and the
 *   system (a warning below 15% free);
 * - what the second app's host plan refuses, planned dry over the server as inspected
 *   (`requireSecondAppFits`): the name, the hostnames, a name read as another app's preview, a
 *   kernel setting.
 *
 * The new side's login (`.opscrew/server.json` → `own`, with the reference) is recorded first, so
 * the server is reached as a second app's commands reach it: the first app's deploy login, its
 * deploy key read by path, and its pinned host key, copied into this app's `known_hosts`.
 */
export async function besideFirstApp(
  deps: PhaseDeps,
  input: { plan: DeployPlan; ref: OwnShares; from: ServerAddress | undefined },
  services: RetargetServices,
): Promise<BesideFirstApp> {
  const { plan, ref } = input;
  const app = plan.app.name;
  // A native game's files live in its own user's home, which a retarget doesn't carry (094).
  if (linuxGsmOf(plan) !== undefined) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${app} is a native game (gameServer.runtime: linuxgsm), and \`${RUN_COMMAND}\` doesn't move one onto another app's server.`,
      "Provision it as a second app there instead: name that app's folder in `opscrew interview`, then run `opscrew design` and `opscrew provision`.",
    );
  }
  if (!hasFirstAppFolder(ref)) {
    throw firstAppFolderNeeded(
      ref,
      `Moving ${app} beside another app`,
      `Run \`${AGAIN}\` with server.shares naming that app's repository folder on a computer that has it, or move ${app} to a server of its own (\`${RUN_COMMAND} --to <provider>\`).`,
    );
  }
  const first = await firstApp(deps, ref);
  const name = first.plan.app.name;
  if (input.from !== undefined && sameAddress(input.from, first.address)) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${app} already runs on that server, so there is nothing to move.`,
      `Run \`${AGAIN}\` with the folder of another app in server.shares, or with another server's answers.`,
    );
  }
  requireNothingServerWide(plan, name);
  // What the first app decides stops the move before the server is reached; the other apps' records
  // and the proxy that runs there are read below when it has no website.
  if (servesWeb(plan)) {
    if (servesWeb(first.plan)) requireSameEdge(deps, plan, name, edgeProxy(first.plan));
    requireSameServing(plan, servingThere(first.plan, []), name);
  }
  if (!isCloudTarget(first.plan.target)) throw new Error("firstApp returns a cloud target only.");
  const shares = { app: name, provider: first.plan.target.provider };
  const target = (arch: OwnDeployTarget["arch"]): OwnDeployTarget => ({
    provider: "own",
    mode: "vps-compose",
    arch,
    access: "public",
    edge: edgeProxy(plan),
    shares,
  });
  const serving = siteServing({ ...plan, target: target(targetArch(plan.target)) });
  const web =
    serving === undefined
      ? undefined
      : webPorts(serving, await firstAppWeb(first.paths, first.plan));
  const notice = web?.notice;
  if (web !== undefined) requireVisitorsLetIn(app, name, web);

  await recordSharedServerAnswers(deps.paths, ref, {
    ...first.login,
    hostKey: first.hostKey.fingerprint,
  });
  const own = services.own ?? {};
  const { session, facts } = await connectSecondApp(
    deps,
    { ...plan, target: target(targetArch(plan.target)) },
    {
      services: { ...own, host: secondAppAdapter(own.host) },
      phase: "retarget",
      detail: "the new side of a move",
    },
  );
  requireReadableRecords(facts, name, AGAIN);
  if (servesWeb(plan) && !servesWeb(first.plan)) {
    requireSameServing(plan, servingThere(first.plan, readableRecords(facts.apps), app), name);
    const running = (await readEdgeOver(deps, session.remote, app))?.proxy;
    if (running !== undefined) requireSameEdge(deps, plan, name, running);
  }
  const server = ownServerFacts(facts);
  const beside = target(server.arch);
  const moving: DeployPlan = { ...plan, target: beside };

  // The first app's production disk: the app's images and updates need their room there.
  const diskGb = ownServerFreeDiskGb(plan);
  if (server.diskFreeGb < diskGb) {
    const [has, needs] = distinctAmounts(server.diskFreeGb, diskGb);
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `The server of "${name}" has ${has} GB of free disk, but OpsCrew plans at least ${needs} GB of free disk for ${app}, its images and updates.`,
      `Free up space on the server of "${name}", or name the folder of another app whose server has more free disk; then run \`${AGAIN}\` again.`,
    );
  }

  // Its memory limits beside the first app's (its plan) and the other apps' (their records).
  const serverMb = server.memoryGb * 1024;
  const others: ServerApp[] = [
    {
      name,
      memoryMb: hostDescription(first.plan).memoryMb,
      tunnel: false,
      ...(servesWeb(first.plan) ? {} : { proxy: false }),
    },
    ...otherAppsMemory(facts).filter((other) => other.name !== app),
  ];
  // The websites on the server share its Caddy, which gets the larger of their limits. The first
  // website brings it, and none counts it.
  const websites = [plan, first.plan].filter(servesWeb);
  const edgeMb =
    websites.length === 0 && others.every((other) => other.proxy === false)
      ? 0
      : edgeMemoryMb(
          edgeProxy(websites[0] ?? plan),
          websites.length === 0 ? CADDY_MEMORY_MB : Math.max(...websites.map(caddyMemoryMb)),
        );
  const memory = ownServerMemory(serverMb, appMemoryMb(moving), others, edgeMb, undefined, {
    server: `The server of "${name}"`,
    hint: `Lower the memory limits in ${planFile(deps)} (app.memoryMb, and those of the workers and services), or name the folder of another app whose server has more memory free; then run \`${AGAIN}\` again.`,
  });
  if (memory?.refused !== undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", memory.refused.message, {
      hint: memory.refused.hint,
    });
  }
  if (memory?.warning !== undefined) deps.reporter.warn(memory.warning);

  // The second app's host plan, planned dry over the server as inspected: what it refuses stops
  // here, before any change.
  await requireSecondAppFits(deps, { first: first.plan, facts, session }, moving, {
    command: AGAIN,
    deployPublicKey: await readDeployPublicKey(
      deps,
      `cannot check that ${app} fits beside "${name}"`,
    ),
    cloudflare: services.cloudflare,
  });

  return {
    target: beside,
    cost: noServerCost(
      `"${name}"'s server (priced with "${name}")`,
      plan.cost.monthly.currency,
      deps.clock.now().toISOString(),
    ),
    address: first.address,
    diskFreeGb: server.diskFreeGb,
    notes: [
      memoryText(moving, serverMb, edgeMb, undefined, undefined, quotedApps(others)),
      sharedPriceNote(name),
      sharedAccessWarning(name),
      ...(notice?.kind === "past"
        ? [
            `Once ${app} runs there, everyone can also reach it past Cloudflare's proxy: the firewall of the server of "${name}" lets everyone reach ports 80 and 443. After the switch, ${lowerFirst(notice.step)}`,
          ]
        : []),
    ],
  };
}

/**
 * Stops when the firewall of the server of `first` keeps the visitors of `app` away (`web`), as it
 * lets only an edge provider's addresses in that isn't in front of it, or when nothing says whom it
 * lets in: the move would take a running site offline.
 */
function requireVisitorsLetIn(app: string, first: string, { applied, notice }: WebPorts): void {
  if (notice === undefined || notice.kind === "past") return;
  const firewall = `the firewall of the server of "${first}"`;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    applied === undefined
      ? `OpsCrew doesn't know whom ${firewall} lets reach ports 80 and 443, so it can't tell whether ${app}'s visitors could reach it there.`
      : `${app}'s visitors couldn't reach it there: ${firewall} lets ${letsIn(applied)} reach ports 80 and 443, and ${app} isn't behind ${edgeProvider(applied).displayName}'s proxy.`,
    `${notice.step} Then run \`${AGAIN}\` again.`,
  );
}

/** The app's plan file, relative to the repository (`opscrew/plan.yaml` for its first app). */
function planFile(deps: Pick<PhaseDeps, "paths">): string {
  return toPosixRelative(deps.paths.root, deps.paths.files.plan);
}

/** The add-ons that work on the whole server, and how each is turned off. */
const SERVER_WIDE_ADDONS: readonly {
  label: string;
  off: string;
  on: (plan: DeployPlan) => boolean;
}[] = [
  {
    label: "Portainer",
    off: "`opscrew portainer disable`",
    on: (plan) => plan.portainer?.enabled === true,
  },
  {
    label: "Beszel",
    off: "`opscrew addon disable beszel`",
    on: (plan) => plan.observability?.beszel?.enabled === true,
  },
  {
    label: "self-hosted monitoring",
    off: "`opscrew addon disable monitoring`",
    on: (plan) => monitoringOf(plan) !== undefined,
  },
];

/**
 * Stops before any change when the app has what changes the whole server, which is the first
 * app's (`first`): a private network (its other servers or its devices' VPN), Portainer, Beszel
 * or self-hosted monitoring. A second app's host plan holds only its own parts.
 */
function requireNothingServerWide(plan: DeployPlan, first: string): void {
  const app = plan.app.name;
  const network =
    plan.network === undefined
      ? []
      : [
          hasExtraServers(plan)
            ? `runs services on other servers (${listText(extraServers(plan))})`
            : "has a private network for your devices",
        ];
  const addons = SERVER_WIDE_ADDONS.filter((addon) => addon.on(plan));
  if (network.length === 0 && addons.length === 0) return;
  const what = [
    ...network,
    ...(addons.length === 0 ? [] : [`runs ${listText(addons.map((addon) => addon.label))}`]),
  ];
  const one = network.length + addons.length === 1;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${app} ${listText(what)}, which ${one ? "changes" : "change"} the whole server, and the server of "${first}" is that app's: an app beside it changes only its own parts there.`,
    network.length > 0
      ? `Move ${app} to a server of its own instead (\`${RUN_COMMAND} --to <provider>\`).`
      : `Turn ${addons.length === 1 ? "it" : "them"} off first (${listText(addons.map((addon) => addon.off))}), then run \`${AGAIN}\` again; or move ${app} to a server of its own (\`${RUN_COMMAND} --to <provider>\`).`,
  );
}

/**
 * Stops before any change when the app's proxy (`target.edge`) is not the one (`theirs`) the first
 * app's (`first`) server runs for every app on it: design's check, with the move's next step.
 */
function requireSameEdge(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  first: string,
  theirs: EdgeProxy,
): void {
  const mine = EDGE_PROXIES[edgeProxy(plan)].label;
  requireSharedEdge(
    plan,
    first,
    theirs,
    { planFile: planFile(deps), flags: "" },
    `Switch ${plan.app.name} to ${EDGE_PROXIES[theirs].label} first (target.edge: ${theirs} in ${planFile(deps)}, then \`opscrew provision\`), or name the folder of an app whose server runs ${mine}; then run \`${AGAIN}\` again.`,
  );
}

/**
 * Stops before any change when the app's website is served otherwise than what decides it on the
 * first app's (`first`) server (`there`): behind a proxy (the cloud firewall then may let only
 * that provider in) or with DNS only, which an app with public ports needs too. Every website on
 * the server is served the same way, and a move keeps how the app is served.
 */
function requireSameServing(
  plan: DeployPlan,
  there: ServingThere | undefined,
  first: string,
): void {
  if (there === undefined || plan.dns.proxied === there.proxied) return;
  const app = plan.app.name;
  const its = there.app === first ? "its" : "the";
  const theirs = there.proxied
    ? proxiedText(there, `${its} server`)
    : there.why === "ports"
      ? besidePortsText(there.app)
      : `"${there.app}" is served with DNS only, so ${its} server answers everyone on ports 80 and 443`;
  const mine = plan.dns.proxied ? "behind Cloudflare's proxy" : "with DNS only";
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${theirs}, and ${app} is served ${mine}: the apps on one server are served the same way, and a move keeps how the app is served.`,
    `Name the folder of an app served ${mine} in server.shares, or move ${app} to a server of its own (\`${RUN_COMMAND} --to <provider>\`).`,
  );
}
