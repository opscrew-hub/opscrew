import type { CloudProviderDefinition } from "@opscrew/contracts";
import { formatMoney, listText, taxLabel } from "@opscrew/core";
import {
  APP_SERVER,
  type CloudDeployTarget,
  cicdHost,
  type DeployPlan,
  ghcrImageFor,
  linuxGsmOf,
  releasedByUser,
  secretsOnServer,
  serviceOf,
  servicesOn,
  webProcessOf,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { appDir } from "../edge";
import { sharesWebFromCloudflare, usesCloudflare } from "../predicates";
import { cloudTarget } from "../providers";
import { releaseScriptPath } from "../release";
import { siteHosts } from "../runtime";
import { artefactsFolder } from "../runtime-dir";
import type { RenderedFile } from "../types";
import { appFlag, runbookFilePath } from "../workflow/shared";
import { orderPageBackupsText, orderPageProviders } from "./backups";
import {
  componentsSection,
  dataCell,
  edgeSection,
  objectStorageSection,
  recoverySection,
} from "./components";
import { networkSection } from "./network";
import { addonSections, checkSection } from "./observability";
import { renderOwnRunbook } from "./own";
import {
  appServerLabel,
  cell,
  cloudExtraServers,
  cloudServerLines,
  dataAccessSection,
  databaseAccess,
  databaseDump,
  deployAgain,
  deployKeyStored,
  deployRows,
  deploySecretsNamed,
  deploySections,
  driftFiles,
  externalDatabaseCell,
  opscrew,
  ownServerLines,
  type RunbookContext,
  runbookFolders,
  runbookHead,
  securityHead,
  serverCommands,
  servicesOnExtraServers,
  settingsSection,
  troubleshooting,
} from "./shared";

export { backupsOnOrderPage, orderPageBackupsText, orderPageProviders } from "./backups";
export { componentsSection, objectStorageSection, recoverySection } from "./components";
export { renderLocalRunbook } from "./localhost";
export { checkSection } from "./observability";
export {
  cell,
  deployRows,
  externalDatabaseCell,
  type RunbookContext,
  runbookHead,
} from "./shared";
export { renderSiteRunbook, type SiteRunbookContext } from "./site";

const PENDING = "_(set by `opscrew provision`)_";

function money(plan: DeployPlan, provider: CloudProviderDefinition): string {
  const { monthly } = plan.cost;
  const tax = taxLabel(monthly.currency, plan.cost.pricesIncludeVat);
  const source =
    plan.cost.source === "static"
      ? `, estimate from ${provider.name}'s price list of ${plan.cost.asOf.slice(0, 10)}`
      : "";
  // Backups only the provider's order page prices are never in the cost (Contabo's Auto Backup).
  const servers = [plan.target, ...(plan.servers ?? []).map((server) => server.target)];
  const unpriced = orderPageProviders(servers).map(
    (id) => ` ${orderPageBackupsText(id, "this cost")}`,
  );
  // The cost covers the extra servers OpsCrew created too (#431).
  const extras = cloudExtraServers(plan).map((server) => `the server \`${server.name}\``);
  const covers =
    extras.length === 0 ? "" : `, for ${appServerLabel(plan)} and ${listText(extras)} together`;
  return `${formatMoney(monthly)} per month (${tax}${source})${covers}${unpriced.join("")}`;
}

/**
 * `opscrew/RUNBOOK.md`: how this deployment works and how to operate it, in plain English, with
 * the real values from the plan. Deterministic; contains no secrets or absolute paths. The
 * server's address (`ctx.serverIpv4`/`serverIpv6`) is shown only when the domain is not behind
 * Cloudflare's proxy: a published origin address would let anyone go around Cloudflare. A server
 * the user owns gets its own runbook (see `renderOwnRunbook`). Another environment's runbook is
 * `opscrew/environments/<env>/RUNBOOK.md`, with its own folders and `--env <env>` on every command;
 * prod's is unchanged.
 */
export function renderRunbook(plan: DeployPlan, ctx: RunbookContext): RenderedFile {
  if (plan.target.provider === "own") return renderOwnRunbook(plan, plan.target, ctx);
  const target = cloudTarget(plan.target);
  const provider = cloudProvider(target.provider);
  const text = provider.texts.runbook;
  const hidden = usesCloudflare(plan) && plan.dns.proxied;
  const ip = hidden ? undefined : ctx.serverIpv4;
  const ipv6 = hidden ? undefined : ctx.serverIpv6;
  const native = linuxGsmOf(plan) !== undefined;
  const hasWeb = !native && webProcessOf(plan) !== undefined;
  const hosts = siteHosts(plan);
  const url = hasWeb
    ? hosts.length > 0
      ? `https://${hosts[0]}`
      : ip
        ? `http://${ip}`
        : PENDING
    : "";
  const { environments } = ctx;
  const folders = runbookFolders(plan, ctx.projectId);
  const projectDir = folders.home;
  const keyPath = `${projectDir}/deploy_key`;
  const status = opscrew(plan, "status", environments);
  const statusIp = opscrew(plan, "status --ip", environments);
  const provision = opscrew(plan, "provision", environments);
  const ssh = `ssh -i ${keyPath} deploy@${ip ?? `$(${statusIp})`}`;
  const inPipeline =
    cicdHost(plan.cicd.provider)?.addressInWorkflow === true && !releasedByUser(plan);
  const addresses = hidden
    ? `${inPipeline ? "hidden from visitors by" : "kept private behind"} Cloudflare: \`${status}\` shows them`
    : `${ip ?? PENDING} / ${ipv6 ?? PENDING}`;
  const repo = `${ctx.github.owner}/${ctx.github.repo}`;
  const snapshot = opscrew(plan, "snapshot", environments);
  const { providerBackups } = provider.offering;
  // Services on other servers (a native game's, 093; a Docker app's, #431): the provider's
  // backups are the app's server's, so the cell says so.
  const remote = servicesOnExtraServers(plan);
  const db = dataCell(
    plan,
    target.backups
      ? `${text.backupsOnDatabaseCell}${remote.length > 0 ? ` for ${appServerLabel(plan)}` : ""}`
      : providerBackups
        ? remote.length === 0
          ? "automated backups are off"
          : native
            ? "the game server's automated backups are off"
            : "automated backups of the app's server are off"
        : `snapshots with \`${snapshot}\``,
    externalDatabaseCell(plan),
  );
  const dns = !hasWeb
    ? "None (this app has no web process)"
    : usesCloudflare(plan)
      ? `Cloudflare, ${plan.dns.proxied ? "proxied (the server IP is hidden behind Cloudflare)" : "DNS only"}`
      : "No domain yet: the app is served over plain HTTP on the server IP";

  const lines = [
    ...runbookHead(plan, ctx, url),
    `| Server | ${cell(`${plan.app.name} — ${text.serverLabel(target.serverType, target.location)}`)} |`,
    `| IPv4 / IPv6 | ${cell(addresses)} |`,
    ...deployRows(plan, repo),
    `| Database | ${cell(db)} |`,
    `| DNS | ${cell(dns)} |`,
    `| Cost | ${cell(money(plan, provider))} |`,
    "",
    ...deploySections(plan, ctx),
    ...componentsSection(plan, environments),
    ...(hasWeb ? edgeSection(plan, false, environments) : []),
    ...objectStorageSection(plan, projectDir, environments),
    ...networkSection(plan, environments),
    "## Connect to the server",
    "",
    ...serverCommands(
      plan,
      [
        ssh,
        ...(ip === undefined
          ? [`# without a global install: ssh -i ${keyPath} deploy@$(npx ${statusIp})`]
          : []),
      ],
      keyPath,
      ctx.serverSshPorts,
    ),
    "",
    ...deployKeyStored(
      plan,
      environments,
      "Password login and root login are disabled on the server.",
    ),
    "",
    ...(ip === undefined
      ? [
          ...(hidden && inPipeline
            ? [
                `\`${plan.cicd.workflowPath}\` holds the server's IP address, so everyone who can read this repository sees it. Keep`,
                "the repository private: with the address, anyone could go around Cloudflare's proxy.",
              ]
            : []),
          ...(hidden && !inPipeline
            ? [
                "The server's IP address is not written in this repository: Cloudflare's proxy hides it, and a published",
                "address would let anyone go around Cloudflare.",
              ]
            : []),
          `\`${status}\` shows the address on the machine that ran \`${provision}\` (\`${statusIp}\` prints`,
          "only the IPv4 address, as used above).",
          "",
        ]
      : []),
    ...text.connectNote,
  ];

  const remoteDb = remote.find((r) => r.service.name === serviceOf(plan, "postgres")?.name);
  if (remoteDb !== undefined) {
    lines.push(
      ...remoteDatabaseBackups(
        plan,
        { service: remoteDb.service.name, server: remoteDb.server },
        target,
        provider,
        environments,
      ),
    );
  } else if (serviceOf(plan, "postgres")) {
    lines.push(
      "## Database backups",
      "",
      ...(target.backups
        ? [text.backupsOn]
        : providerBackups
          ? [
              `Automated server backups are **off**. Turn them on with \`${opscrew(plan, "design", environments)}\` (they cost extra; ${provider.offering.backupsPrice === "order-page" ? `check the price on ${provider.name}'s order page` : "it shows the price"}) or make your own backups:`,
            ]
          : [
              `${provider.name} has no automated server backups OpsCrew turns on; OpsCrew's own snapshots of the data take their place:`,
              `\`${snapshot}\` takes one, \`${opscrew(plan, "snapshot schedule on", environments)}\` takes them on a schedule, and`,
              `\`${opscrew(plan, "snapshot offsite on --to <provider>", environments)}\` keeps an encrypted copy of each off the server; both take`,
              `effect with the next \`${provision}\`. \`${opscrew(plan, "restore <id>", environments)}\` puts one back, and`,
              `\`${opscrew(plan, "restore <id> --from offsite --key-file <path>", environments)}\` puts one back from the off-server copy.`,
              "You can also make your own backups:",
            ]),
      "",
      ...databaseDump(plan, environments),
      ...databaseAccess(plan, serviceOf(plan, "postgres")?.name ?? "db", environments),
    );
  } else {
    lines.push(...dataAccessSection(plan, environments));
  }

  lines.push(
    ...checkSection(plan, environments),
    ...addonSections(plan, ctx),
    ...settingsSection(plan, environments, [
      ...(provider.offering.resize
        ? [
            `- **Server size, location, domain:** run \`${opscrew(plan, "design", environments)}\` and \`${provision}\`. OpsCrew shows the plan and the cost`,
          ]
        : [
            `- **Server size:** ${provider.name} can't change a ${provider.serverNoun}'s size in place. \`${opscrew(plan, "design", environments)}\` names the two ways to`,
            `  another size: a move to another provider (\`${opscrew(plan, "retarget", environments)}\`), or a new ${provider.serverNoun} with the data put back from a snapshot.`,
            `- **Location, domain:** run \`${opscrew(plan, "design", environments)}\` and \`${provision}\`. OpsCrew shows the plan and the cost`,
          ]),
      "  change and applies nothing without your approval. Destroying or replacing the server always needs a typed confirmation.",
    ]),
    ...recoverySection(plan, environments),
    ...(native ? [] : moving(plan, ctx.environments)),
    "## Check for drift",
    "",
    `Run \`${opscrew(plan, "drift", environments)}\` on the machine that ran \`${provision}\` (the state lives there). It compares three things:`,
    "",
    "- **The real infrastructure with the state:** a refresh-only plan shows anything changed outside OpsCrew, for example",
    `  a firewall rule edited in ${text.console} or a DNS record changed in Cloudflare.`,
    `- **The state with the code:** a normal plan shows changes in \`${folders.infra}/\` that have not been applied yet.`,
    ...driftFiles(plan),
    "",
    `\`${opscrew(plan, "drift", environments)}\` never changes anything and leaves no plan behind that could be applied. It exits with 0 when`,
    `everything matches and 1 when something differs (\`--json\` for scripts). To fix drift, run \`${provision}\`,`,
    "which shows the plan and applies nothing without your approval.",
    "",
    ...securityHead(plan, environments),
    "- What OpsCrew set up on the server: a `deploy` user with key-only SSH, no root login, fail2ban against brute force,",
    native
      ? `  automatic security updates, a host firewall in addition to ${text.cloudFirewall}, and a dedicated game user.`
      : `  automatic security updates, a host firewall (22/80/443) in addition to ${text.cloudFirewall}, and Docker log limits.`,
  );
  if (hidden) {
    lines.push(
      "- Web traffic reaches the server only through Cloudflare; the server's firewall accepts ports 80 and 443 only from",
      "  Cloudflare's IP ranges.",
    );
  } else if (sharesWebFromCloudflare(plan)) {
    lines.push(
      "- The server's firewall accepts ports 80 and 443 only from Cloudflare's IP ranges (`target.sharedWeb` in",
      "  plan.yaml): the websites of the other apps on this server are behind Cloudflare's proxy.",
    );
  }
  lines.push(
    "",
    ...troubleshooting(plan, environments),
    ...teardown(plan, target, repo, provider, ctx.environments),
  );
  return { path: runbookFilePath(plan), content: lines.join("\n"), kind: "doc" };
}

/**
 * "Moving to another provider": `opscrew retarget`, the maintenance window (only with a database
 * on the server), the cost of running both servers until `--finish`, and `--abort` before the DNS
 * switch.
 */
function moving(plan: DeployPlan, environments: readonly string[] | undefined): string[] {
  const confirm = "it continues once you confirm; in scripts, pass `--dns-switched`";
  const dns = usesCloudflare(plan)
    ? "switches the Cloudflare DNS records to it."
    : plan.dns.domain !== undefined
      ? `shows you the DNS records to change at your DNS provider (${confirm}).`
      : `shows you the new server's address (${confirm}).`;
  // A database on an extra server (#431) stays there: the move copies only the app's server's.
  const db = serviceOf(plan, "postgres");
  const away = servicesOnExtraServers(plan).find((r) => r.service.name === db?.name);
  const copy = db !== undefined && away === undefined ? ", copies the database" : "";
  const retarget = (options: string) => `\`${opscrew(plan, `retarget${options}`, environments)}\``;
  if (releasedByUser(plan)) {
    return [
      "## Moving to another provider",
      "",
      ...wrap(
        `${retarget("")} needs a deploy pipeline. Give the app one back first (\`opscrew env set ${plan.environment?.name ?? "prod"}${appFlag(plan)} --runner server\`, then ` +
          `\`${opscrew(plan, "provision", environments)}\`), and take it away again after the move.`,
      ),
      "",
    ];
  }
  return [
    "## Moving to another provider",
    "",
    ...wrap(
      `${retarget(" --to <provider>")} moves this app to another provider without losing its data. Run it on the ` +
        `machine that ran \`${opscrew(plan, "provision", environments)}\`, with the tokens of both providers set. OpsCrew creates a new server next ` +
        `to the current one, deploys the app there with the deploy workflow${copy} and ${dns} Every change shows its ` +
        "plan and waits for your approval; in scripts, each plan stops with its hash and " +
        `${retarget(" --approve <hash>")} continues, and \`--yes\` approves storing the GitHub deploy secrets, ` +
        `pushing and opening the pull request. If a run is interrupted, run ${retarget("")} again: it ` +
        `continues where it stopped, and \`${opscrew(plan, "status", environments)}\` shows how far the move got.`,
    ),
    "",
    ...(secretsOnServer(plan)
      ? wrap(
          `- **Move the deploy secrets back first:** ${retarget("")} refuses while they stay on the server. Take ` +
            "`secrets: server` out of the plan, then run " +
            `\`${opscrew(plan, "provision", environments)}\` until nothing is left to do.`,
          "  ",
        )
      : []),
    ...wrap(
      away !== undefined
        ? `- **The database stays on the server \`${away.server}\`:** the move leaves that server as it is and copies ` +
            `nothing of \`${away.service.name}\`; the new server joins the private network and reaches it there.`
        : db !== undefined
          ? "- **Maintenance window:** the database is copied while the app is stopped, so the app is offline for a few " +
            "minutes. OpsCrew shows the database size and the expected downtime first and asks before it stops the app " +
            "(in scripts, pass `--allow-downtime`). If the copy or the new app fails, the app starts again on the current server." +
            manualSwitchDowntime(plan, environments)
          : "- **No maintenance window:** this app keeps no database on the server, so there is nothing to copy and the " +
            "current server serves users until DNS points at the new one.",
      "  ",
    ),
    ...wrap(
      `- **Both servers cost money:** the old server keeps running until you run ${retarget(" --finish")} (its app ` +
        "is stopped after the DNS switch), and both servers are billed until then. Finish deletes the old server the " +
        `way \`${opscrew(plan, "destroy", environments)}\` would: it offers a snapshot, asks you to type the app name ` +
        `(\`--confirm ${plan.app.name}\` in scripts) and opens a pull request with the final infrastructure files.`,
      "  ",
    ),
    ...wrap(
      `- **Abort:** ${retarget(" --abort")} deletes the new server and puts the app back on the current one, but ` +
        `only before the DNS switch. After the switch, the way back is another ${retarget("")}.`,
      "  ",
    ),
    "",
  ];
}

/**
 * Without OpsCrew-managed DNS (Cloudflare with a domain) the app on the old server stays stopped
 * after the copy until the user's own switch has taken effect: say so (leading space included),
 * or nothing when OpsCrew switches DNS itself.
 */
function manualSwitchDowntime(
  plan: DeployPlan,
  environments: readonly string[] | undefined,
): string {
  if (usesCloudflare(plan)) return "";
  if (plan.dns.domain === undefined) {
    return (
      " Without a domain, the downtime lasts for the copy plus the time your users need to switch to the new " +
      "address: the app on the current server stays stopped from the copy on. In scripts, pass " +
      "`--allow-downtime --dns-switched` together only when your users can switch right after the copy."
    );
  }
  return (
    " Without OpsCrew-managed DNS, the downtime lasts for the copy plus your DNS change: the app on the current " +
    "server stays stopped until the records point to the new server and the change has reached your users, so " +
    "lower the TTL of the DNS records beforehand (for example to 60 seconds). In scripts, pass " +
    "`--allow-downtime --dns-switched` together only when the records are ready to change right after the copy; " +
    "with `--allow-downtime` alone the run stops after the copy, with the app offline, until you change them and " +
    `run \`${opscrew(plan, "retarget --dns-switched", environments)}\`.`
  );
}

/**
 * Wraps Markdown source text at `width` columns without breaking inline code spans; continuation
 * lines start with `indent`.
 */
function wrap(text: string, indent = "", width = 118): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.match(/(?:`[^`]*`|[^\s`])+/g) ?? []) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = `${indent}${word}`;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

/**
 * "Database backups" of an app whose PostgreSQL runs on an extra server (a native game's, 093; a
 * Docker app's, #431): OpsCrew's snapshots on that server, that server's own provider backups when
 * on, the app's server's provider backups as that server's, and the manual dump on that server.
 */
function remoteDatabaseBackups(
  plan: DeployPlan,
  db: { service: string; server: string },
  target: CloudDeployTarget,
  provider: CloudProviderDefinition,
  environments: readonly string[] | undefined,
): string[] {
  const server = plan.servers?.find((s) => s.name === db.server)?.target;
  const serverBackups =
    server !== undefined && server.provider !== "own" && "backups" in server && server.backups
      ? cloudProvider(server.provider).name
      : undefined;
  return [
    "## Database backups",
    "",
    `The database \`${db.service}\` runs on the server \`${db.server}\`. \`${opscrew(plan, "snapshot", environments)}\` takes a snapshot of its data there,`,
    `\`${opscrew(plan, "snapshot schedule on", environments)}\` takes them on a schedule, and \`${opscrew(plan, "snapshot offsite on --to <provider>", environments)}\` keeps an encrypted copy of each`,
    `off the server; \`${opscrew(plan, "restore <id>", environments)}\` puts one back.`,
    ...(serverBackups === undefined
      ? []
      : [`${serverBackups}'s automated backups of the server \`${db.server}\` are on as well.`]),
    ...(target.backups
      ? [`For ${appServerLabel(plan)}: ${provider.texts.runbook.backupsOn}`]
      : provider.offering.providerBackups
        ? [
            linuxGsmOf(plan) === undefined
              ? "Automated backups of the app's server are off."
              : "The game server's automated backups are off.",
          ]
        : []),
    "",
    `You can also dump the database by hand on the server \`${db.server}\`, in \`${appDir(plan)}\`:`,
    "",
    ...databaseDump(plan, environments),
    ...databaseAccess(plan, db.service, environments),
  ];
}

/**
 * "Tear it down"'s snapshot lines (#431): each cloud extra server's ({@link cloudServerLines}),
 * then the app's server's as destroy's `serverSnapshots` decides: a snapshot first where data is on
 * it (an enabled service not in `mode: cache`, the app's SQLite database or kept folder) or, where
 * the provider's snapshots outlive the server, its backups are on; else none, and why. With extra
 * servers (`split`) the line names the app's server.
 */
function snapshotLines(
  plan: DeployPlan,
  backups: boolean,
  provider: CloudProviderDefinition,
  split: boolean,
  environments?: readonly string[],
): string[] {
  const text = provider.texts.runbook;
  const [snapshotLead = "", ...snapshotRest] = text.snapshotFirst;
  const native = linuxGsmOf(plan) !== undefined;
  const services = servicesOn(plan, APP_SERVER);
  const keepsData =
    services.some((service) => !("mode" in service.options && service.options.mode === "cache")) ||
    plan.storage?.sqlite !== undefined ||
    plan.storage?.files !== undefined;
  const backupsKept = backups && provider.offering.serverSnapshotsOutliveServer;
  const reason = split
    ? backupsKept
      ? text.snapshotReason
      : native
        ? "supporting services keep data on it"
        : "the app keeps data on it"
    : services.some((service) => service.kind === "postgres")
      ? `the database lives on the ${provider.serverNoun}`
      : backupsKept
        ? text.snapshotReason
        : `the app keeps data on the ${provider.serverNoun}`;
  return [
    ...cloudServerLines(plan, environments),
    ...ownServerLines(plan, environments),
    ...(backupsKept || keepsData
      ? [
          `- **Snapshot first${split ? ` (${appServerLabel(plan)})` : ""}:** because ${reason}, ${snapshotLead}`,
          ...snapshotRest,
        ]
      : native
        ? ["- OpsCrew does not take an automatic snapshot of this game before deleting the server."]
        : text.noSnapshot),
  ];
}

/** "Tear it down": what `opscrew destroy` deletes, the snapshot offer and what remains. */
function teardown(
  plan: DeployPlan,
  { backups }: CloudDeployTarget,
  repo: string,
  provider: CloudProviderDefinition,
  environments: readonly string[] | undefined,
): string[] {
  const name = plan.app.name;
  const text = provider.texts.runbook;
  const noun = provider.serverNoun;
  const deletes = usesCloudflare(plan)
    ? `${text.deletes(name)}, and the Cloudflare DNS records and rules OpsCrew created`
    : text.deletes(name);
  const split = (plan.servers ?? []).length > 0;
  const extras = cloudExtraServers(plan).length;
  return [
    "## Tear it down",
    "",
    `Run \`${opscrew(plan, "destroy", environments)}\` on the machine that ran \`${opscrew(plan, "provision", environments)}\`. It deletes`,
    `${deletes}.`,
    `It first lists everything it will delete and the data at risk, then asks you to type the ${noun} name`,
    `(\`${name}\`) before anything is deleted. In scripts, pass \`--confirm ${name}\`.`,
    ...(extras === 0
      ? []
      : [
          extras === 1
            ? "It also deletes the extra server OpsCrew created for this app, after you type its own name (below)."
            : "It also deletes the extra servers OpsCrew created for this app, each after you type its own name (below).",
        ]),
    "",
    ...text.deleteProtectionNote,
    ...snapshotLines(plan, backups, provider, split, environments),
    ...(linuxGsmOf(plan) !== undefined
      ? [
          `- **Game data at risk.** Copy \`/srv/gamesrv/${name}\` off the server before deleting it. Deleting the server removes the game and its saves.`,
          `- **What remains.** The files in this repository (\`${artefactsFolder(plan, "prod")}/\` and \`${plan.cicd.workflowPath}\`) stay in Git.`,
        ]
      : text.whatRemains(
          ghcrImageFor(repo, plan.app.key),
          artefactsFolder(plan, "prod"),
          releasedByUser(plan) ? releaseScriptPath(plan) : plan.cicd.workflowPath,
          backups,
        )),
    ...(releasedByUser(plan)
      ? [
          "- **The registry** has only images of a pipeline from before: your own releases were on the server alone.",
        ]
      : []),
    ...(plan.storage?.objectStorage === undefined
      ? []
      : [
          `- **The bucket \`${plan.storage.objectStorage.bucket}\`** stays with the app's files, and is billed, unless you add \`--delete-data\`.`,
        ]),
    `- **What is removed besides the infrastructure:** the ${deploySecretsNamed(plan)}${releasedByUser(plan) ? "" : ", so the workflow can no longer deploy"},`,
    `  and ${text.hostKey} on this machine. \`${runbookFolders(plan, undefined).artefacts}/plan.yaml\` records that the deployment was destroyed.`,
    "",
    ...deployAgain(plan, environments),
  ];
}
