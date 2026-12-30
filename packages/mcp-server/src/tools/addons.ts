import type { McpServer } from "@modelcontextprotocol/server";
import {
  ADDON_NAMES,
  type AddonResult,
  type AddonServices,
  type AddonStatus,
  addonDisable,
  addonEnable,
  addonStatus,
  addonStatusTexts,
  addonsAtCloud,
  addonWaitsForProvision,
  type PhaseDeps,
} from "@opscrew/agents";
import { exists, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import { CollectingReporter, type ResolvedMcpDeps } from "../deps";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { dialogHandler, REQUIRES_USER, requireDialogs } from "./elicitation";
import {
  appInput,
  appliedCloudflarePlan,
  environmentInput,
  IDEMPOTENT_WRITE,
  projectDirInput,
  requireServerTarget,
  runTool,
  skipOtherAppsCheckInput,
  type ToolCall,
  toolEnvironment,
} from "./shared";

/** Test-only collaborators for the add-on tools (production uses the real ones). */
export interface AddonToolOptions {
  services?: AddonServices;
}

type AddonKind = keyof typeof ADDON_NAMES | "monitoring" | "gitea" | "headscale";

const KINDS: [AddonKind, ...AddonKind[]] = [
  "monitoring",
  "gitea",
  "headscale",
  ...(Object.keys(ADDON_NAMES) as AddonKind[]),
];

const kindInput = {
  addon: z.enum(KINDS).describe("The add-on."),
};

/** What the model is told about the add-ons' secrets, in every result that names them. */
const SECRETS_NOTE =
  "Never read Beszel's secrets file or the Grafana Cloud token into this chat; to open Beszel's dashboard, the user runs `npx opscrew addon open beszel` in a terminal.";

/** What the model is told about Grafana's password, in every result that shows monitoring. */
const MONITORING_NOTE =
  "Never read OpsCrew's generated values file (it holds Grafana's password) into this chat; to open Grafana, the user runs `npx opscrew addon open monitoring` in a terminal.";

/** The app's plan and the phase deps of a call, for the app and environment it names. */
async function planOf(
  call: ToolCall,
  app: string | undefined,
  environment: string | undefined,
  extras: Parameters<ToolCall["phaseDeps"]>[0] = {},
): Promise<{ phase: PhaseDeps; plan: DeployPlan; terminal: string }> {
  const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
  const phase = await call.phaseDeps({ ...extras, app: appKey, environment: name });
  const plan = await readArtifact("plan", phase.paths.files.plan);
  requireServerTarget(
    plan,
    "An add-on (Beszel, Grafana Cloud or self-hosted monitoring)",
    "The user's panel shows the account's traffic and errors (cPanel's Metrics), and opscrew_status shows the release the account runs, the agent's last attempt and the certificate.",
  );
  return { phase, plan, terminal: flag };
}

/** Each add-on's state in words, then the notes on their secrets; never a secret. */
function statusText(status: AddonStatus, app: string, now: Date): string {
  return [
    ...addonStatusTexts(status, app, now),
    [SECRETS_NOTE, ...(status.monitoring === undefined ? [] : [MONITORING_NOTE])].join(" "),
  ].join("\n\n");
}

/**
 * Stops before anything changes when the add-on needs a token the user gives and neither the MCP
 * server's environment nor this computer has it: the token never passes through the chat.
 */
async function requireToken(
  phase: PhaseDeps,
  kind: keyof typeof ADDON_NAMES,
  mode: "hub" | "agent" | undefined,
  terminal: string,
): Promise<void> {
  const needed =
    kind === "grafana-cloud"
      ? { variable: "OPSCREW_GRAFANA_CLOUD_TOKEN", kept: phase.paths.files.grafanaCloudToken }
      : mode === "agent"
        ? { variable: "OPSCREW_BESZEL_TOKEN", kept: phase.paths.files.beszelSecrets }
        : undefined;
  if (needed === undefined) return;
  if ((phase.env[needed.variable] ?? "").trim() !== "" || (await exists(needed.kept))) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${ADDON_NAMES[kind]} needs ${kind === "grafana-cloud" ? "the Grafana Cloud access policy token" : "the token your Beszel hub shows for this server"}, which OpsCrew never takes through this chat, and ${needed.variable} is not set for this MCP server. Nothing was changed.`,
    {
      hint: `Ask the user to run \`npx opscrew credentials set ${needed.variable}\` in a terminal (or to set it in the MCP server's environment), then call this tool again; or to run \`npx opscrew addon enable ${kind}${terminal}\` in a terminal, which asks for the token with hidden input.`,
    },
  );
}

/** What a change did, in plain text: the hashes approved and the add-on's state now. */
function changeText(result: AddonResult, plan: DeployPlan, now: Date): string {
  return [
    ...(result.cloudflarePlanHash !== undefined
      ? [appliedCloudflarePlan(result.cloudflarePlanHash)]
      : []),
    ...(result.applied ? [`Applied the infrastructure plan ${result.planHash}.`] : []),
    ...(result.hostApplied
      ? [`Changed the server with the host plans ${result.hostPlanHashes.join(", ")}.`]
      : ["The server needed no change."]),
    result.files.length > 0
      ? `Wrote ${result.files.join(", ")}; ask the user to commit them with opscrew/plan.yaml.`
      : "Ask the user to commit opscrew/plan.yaml.",
    "",
    statusText(result.status, plan.app.name, now),
  ].join("\n");
}

/**
 * What turning monitoring, or any add-on on a Docker Swarm, on or off did, in plain text: its summary (what it adds, costs and keeps,
 * or what provision removes), that only the plan changed, and the `provision` the user runs.
 */
function planChangeText(
  call: ToolCall,
  result: AddonResult,
  plan: DeployPlan,
  addon: AddonKind,
  sub: "enable" | "disable",
  terminal: string,
  now: Date,
): string {
  const summary = call.reporter.messages
    .filter((message) => message.level === "info")
    .map((message) => message.message);
  return [
    ...summary,
    "",
    `Nothing changed on any server, account or repository yet. Ask the user to run \`npx opscrew provision${terminal}\` in a terminal to ${sub === "enable" ? "set it up" : `remove what ${addon} installed`}: it shows each change for their approval by its hash. Then they commit opscrew/plan.yaml.`,
    "",
    statusText(result.status, plan.app.name, now),
  ].join("\n");
}

/** The structured data of a change: its hashes, what it applied and the decisions. */
function changeData(result: AddonResult, approvals: unknown): Record<string, unknown> {
  return {
    cloudflarePlanHash: result.cloudflarePlanHash,
    planHash: result.planHash,
    hostPlanHashes: result.hostPlanHashes,
    applied: result.applied,
    hostApplied: result.hostApplied,
    files: result.files,
    approvals,
    status: result.status,
  };
}

/**
 * The add-on tools (FR-1711–FR-1713, FR-2027): `opscrew_addon_status` (read-only: whether Beszel,
 * Grafana Cloud and self-hosted monitoring are on, their containers' state and memory, how to open
 * them, and monitoring's last data, disk and retention; never a secret or a public address), and
 * `opscrew_addon_enable` / `opscrew_addon_disable`, whose every plan the user approves in a dialog
 * (the model never approves). Monitoring's enable and disable only write the plan, as the CLI's:
 * the user runs `npx opscrew provision` in a terminal to apply it. Tokens come only from the MCP
 * server's environment (`OPSCREW_BESZEL_TOKEN`, `OPSCREW_GRAFANA_CLOUD_TOKEN`) or this computer,
 * never from a tool input. Turning Beszel's hub off always keeps its history: deleting it needs the
 * app's name typed in a terminal. Opening Beszel's dashboard or Grafana is terminal-only.
 * `options` is for tests only.
 */
export function registerAddonTools(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: AddonToolOptions = {},
): void {
  const services = options.services === undefined ? {} : { services: options.services };

  server.registerTool(
    "opscrew_addon_status",
    {
      title: "Add-on status",
      description:
        "Show active add-ons (Beszel, Grafana Cloud, monitoring, Gitea, Headscale), container state/memory, and how to open them. Read-only; no secrets.",
      inputSchema: z.object({ ...projectDirInput, ...appInput, ...environmentInput }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ projectDir, app, environment }, ctx) =>
      runTool(deps, ctx, "opscrew_addon_status", projectDir, async (call) => {
        const { phase, plan } = await planOf(call, app, environment);
        const status = await addonStatus(
          { ...phase, reporter: new CollectingReporter(deps.redactor.redact) },
          plan,
          services,
        );
        return {
          text:
            (await addonsAtCloud(phase, plan)) ??
            statusText(status, plan.app.name, phase.clock.now()),
          data: { ...status },
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_addon_enable",
    {
      title: "Turn an add-on on",
      description:
        "Enable Beszel, Grafana Cloud, monitoring, Gitea, or Headscale. Tokens come from the server's env or `npx opscrew credentials set`. USER approves plans in a dialog; monitoring, and on a Docker Swarm every add-on, only writes the plan for `npx opscrew provision`.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        ...kindInput,
        mode: z.enum(["hub", "agent"]).optional().describe("Beszel: hub or agent."),
        access: z.enum(["local", "subdomain"]).optional().describe("Beszel: local or subdomain."),
        hostname: z.string().optional().describe("Subdomain hostname/label."),
        allowEmails: z.array(z.string()).optional().describe("Access allowlist emails."),
        hubUrl: z.string().optional().describe("Beszel hub URL."),
        hubKey: z.string().optional().describe("Beszel hub public key."),
        metricsUrl: z.string().optional().describe("Grafana Prometheus URL."),
        metricsUser: z.string().optional().describe("Grafana Prometheus user."),
        logsUrl: z.string().optional().describe("Grafana Loki URL."),
        logsUser: z.string().optional().describe("Grafana Loki user."),
        logSampling: z.number().int().optional().describe("Grafana log % (default 100)."),
        on: z.enum(["app", "server"]).optional().describe("Monitoring: server or app (4 GB+)."),
        newServer: z.boolean().optional().describe("Monitoring: dedicated server."),
        metricsDays: z.number().int().optional().describe("Metrics retention days (15)."),
        logsDays: z.number().int().optional().describe("Logs retention days (7)."),
        adminEmail: z.string().optional().describe("Gitea admin email."),
        database: z.enum(["sqlite", "postgres"]).optional().describe("Gitea DB."),
        webhookPath: z.string().optional().describe("Gitea webhook path."),
        headscaleVersion: z.string().optional().describe("Headscale version."),
        baseDomain: z.string().optional().describe("Headscale base domain."),
        adminUsers: z.array(z.string()).optional().describe("Headscale admins."),
        ...skipOtherAppsCheckInput,
      }),
      annotations: IDEMPOTENT_WRITE,
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, addon, ...request }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_addon_enable", projectDir, async (call) => {
        const given = Object.fromEntries(
          Object.entries(request).filter(([, value]) => value !== undefined),
        );
        const written = await planOf(call, app, environment);
        if (addonWaitsForProvision(written.plan, addon)) {
          // Only the plan is written, as the CLI's: there is nothing to approve here.
          const { phase, plan, terminal } = written;
          if (addon === "beszel" || addon === "grafana-cloud") {
            await requireToken(phase, addon, request.mode, terminal);
          }
          const result = await addonEnable(phase, plan, addon, { ...given, ...services });
          const now = phase.clock.now();
          return {
            text: planChangeText(call, result, plan, addon, "enable", terminal, now),
            data: changeData(result, []),
          };
        }
        requireDialogs(ctx, `npx opscrew addon enable ${addon}`);
        const handler = dialogHandler(deps, ctx);
        const { phase, plan, terminal } = await planOf(call, app, environment, {
          approvalHandler: handler,
        });
        if (addon === "beszel" || addon === "grafana-cloud") {
          await requireToken(phase, addon, request.mode, terminal);
        }
        const result = await addonEnable(phase, plan, addon, { ...given, ...services });
        return {
          text: changeText(result, plan, phase.clock.now()),
          data: changeData(result, handler.decisions),
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_addon_disable",
    {
      title: "Turn an add-on off",
      description:
        "Remove an add-on from the app's server after the USER approves each plan in a dialog. Deleting Beszel's history is terminal-only (`npx opscrew addon disable beszel`). Monitoring, and on a Docker Swarm every add-on, only leaves the plan; `npx opscrew provision` then removes it.",
      inputSchema: z.object({ ...projectDirInput, ...appInput, ...environmentInput, ...kindInput }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, addon }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_addon_disable", projectDir, async (call) => {
        const written = await planOf(call, app, environment);
        if (addonWaitsForProvision(written.plan, addon)) {
          const { phase, plan, terminal } = written;
          const result = await addonDisable(phase, plan, addon, services);
          const now = phase.clock.now();
          return {
            text: planChangeText(call, result, plan, addon, "disable", terminal, now),
            data: changeData(result, []),
          };
        }
        requireDialogs(ctx, `npx opscrew addon disable ${addon}`);
        const handler = dialogHandler(deps, ctx);
        const { phase, plan, terminal } = await planOf(call, app, environment, {
          approvalHandler: handler,
        });
        // Beszel's hub, self-hosted Gitea, and Headscale keep their data here; deleting data is terminal-only.
        const keepData =
          addon === "gitea" ||
          addon === "headscale" ||
          (addon === "beszel" && plan.observability?.beszel?.mode !== "agent");
        const result = await addonDisable(phase, plan, addon, {
          ...(keepData ? { keepData: true } : {}),
          ...services,
        });
        const kept = keepData
          ? [
              "",
              addon === "gitea"
                ? `Self-hosted Gitea data volumes stay on the server. Deleting them needs the app's name typed by the user: ask them to run \`npx opscrew addon disable gitea --delete-data${terminal}\` in a terminal.`
                : addon === "headscale"
                  ? `Self-hosted Headscale's data volume stays on the server. Deleting it needs Headscale's hostname typed by the user: ask them to run \`npx opscrew addon disable headscale --delete-data${terminal}\` in a terminal.`
                  : `Beszel's history stays on the server. Deleting it needs the app's name typed by the user: ask them to run \`npx opscrew addon disable beszel${terminal}\` in a terminal.`,
            ]
          : [];
        return {
          text: [changeText(result, plan, phase.clock.now()), ...kept].join("\n"),
          data: { ...changeData(result, handler.decisions), keptHistory: keepData },
        };
      }),
  );
}
