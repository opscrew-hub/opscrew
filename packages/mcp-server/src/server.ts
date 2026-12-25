import { McpServer } from "@modelcontextprotocol/server";
import { movesToCloud } from "@opscrew/agents";
import { ManagedCloudProviderSchema, setCurrentOpscrewVersion } from "@opscrew/plan-schema";
import { type OpscrewMcpDeps, resolveMcpDeps } from "./deps";
import { CLOUD_IDS } from "./providers";
import { registerAddonTools } from "./tools/addons";
import { registerAdviseTool } from "./tools/advise";
import { registerAppTools } from "./tools/apps";
import { registerBenchmarkTool } from "./tools/benchmark";
import { registerBugReportTool } from "./tools/bug-report";
import { registerCredentialsTool } from "./tools/credentials";
import { registerDbTools } from "./tools/db";
import { registerDeployTools } from "./tools/deploy";
import { registerDesignTools } from "./tools/design";
import { registerDetectTool } from "./tools/detect";
import { closeDialogs, verifyDialogState } from "./tools/dialog-tool";
import { registerDomainCheckTool } from "./tools/domain";
import { registerDriftTool } from "./tools/drift";
import { registerEnvironmentTools } from "./tools/environments";
import { registerGameSettingsTool } from "./tools/game";
import { registerInitCheckTool } from "./tools/init";
import { registerInterviewTools } from "./tools/interview";
import { registerLogsTool } from "./tools/logs";
import { registerMaintenanceTool } from "./tools/maintenance";
import { registerPlacementTool } from "./tools/placement";
import { registerPluginsTool } from "./tools/plugins";
import { registerPortainerTools } from "./tools/portainer";
import { registerPreviewTools } from "./tools/previews";
import { registerRestoreTool } from "./tools/restore";
import { registerRollbackTool } from "./tools/rollback";
import { registerRunnerHostTools } from "./tools/runners";
import { registerScanTool } from "./tools/scan";
import { registerSecretsTools } from "./tools/secrets";
import { registerSnapshotsTool } from "./tools/snapshots";
import { registerStatusTool } from "./tools/status";
import { registerValuesTools } from "./tools/values";

/**
 * The order of the tools and the hard rules for the model, also for a client without the
 * opscrew-deploy skill; the tool descriptions say the rest.
 */
const INSTRUCTIONS = [
  "OpsCrew's deterministic tools deploy an app from its repository to the user's cloud, server or Portainer. They never call a model or print secrets; opscrew_status names the next step.",
  "Planning: opscrew_scan → opscrew_detect → opscrew_interview_questions → opscrew_save_requirements → opscrew_design_options → opscrew_select_design.",
  "Deploy, only after the app is adapted and merged: opscrew_render → opscrew_plan → show the user the plan, its cost and policy results → opscrew_apply → the user merges the pull request → opscrew_verify and opscrew_secure.",
  "Shared inputs: projectDir is the repository root's absolute path (default: the server's working directory). app is a further app's key (opscrew_app_list; . is the first app) and environment one from opscrew_env_list; leave each out while there is only one (the first app, prod), and with several name the one the user means.",
  "Hard rules:",
  "- A tool that changes something asks the user in a dialog and refuses when the client cannot show dialogs. Pass opscrew_apply every hash opscrew_plan returned, under the same names, with the same choices.",
  "- Inputs that are the user's choice (passwordLogins, publicImage, replaceTokens, harden, sshFrom, noHarden, skipOtherAppsCheck, onConflict, allowOldSecrets, digest, version, deep, url): only when the user says so; ask, never guess.",
  "- Never read a key file the user names (an age key, an SSH private key), and never pass a token as a tool input.",
  "- Only the user approves a change, each plan in its own OpsCrew dialog: never approve or claim approval yourself. The user also confirms the SSH host key of their server or runner machine and the certificate fingerprint of their Portainer in a dialog: never confirm one for them or pass one yourself.",
  "- Never ask the user to paste tokens, passwords, passphrases, private keys or .env values into the chat. Tokens and API keys come only from the environment or the user's terminal, where `npx opscrew credentials set <NAME>` stores one for the next call (the user's Portainer: PORTAINER_API_KEY); a server the user has is reached with a key file or the SSH agent, never a password. Never read Portainer's password file into the chat. Use opscrew_values_list/set only for declared plain values (`secret: false`); secrets stay in `npx opscrew values set`.",
  '- The address of a server the user has and of their Portainer stays on their computer: results say "your server" and "your Portainer"; never write the address into a file.',
  "- Never run tofu, terraform, hcloud, doctl, cntb, ssh or curl against Portainer yourself.",
  `- Terminal-only on purpose (give the user the command): moving the app elsewhere, \`npx opscrew retarget --to <${[...CLOUD_IDS, "own", "portainer", ...ManagedCloudProviderSchema.options.filter(movesToCloud)].join("|")}>\` (with \`--server-lost app\` when its server is gone for good), or to another Cloudflare account, \`npx opscrew cloudflare move --to <account>\` (during one, pass on the commands the tools name to continue, switch, finish or abort); moving a game runtime, \`npx opscrew game migrate\` (\`--finish\`, \`--abort\`); buying a domain, \`npx opscrew domain buy <domain> [--registrar <id>]\` (it shows the price, the user types the domain; scripts need --confirm and --max-price); connecting their domain, \`npx opscrew domain connect <domain>\`; applying an advise proposal, \`npx opscrew advise --apply <id>\`; removing the app, \`npx opscrew destroy\` (deleting its data needs \`--delete-data\` and the app's name typed by the user; \`--undo-host\` also reverses OpsCrew's changes to their server); copying a standby again, \`npx opscrew db replica rebuild\`; rotating a credential, \`npx opscrew rotate <name>\` (the recovery key also by opscrew_secrets_rotate).`,
  "- OpsCrew never asks for contact details: registrars use the account's contact.",
  "- OpsCrew never changes the host of the user's Portainer, its other stacks or Portainer's settings; it backs up only the app's data, by snapshots: a server the user has or a Portainer host is the user's to back up.",
].join("\n");

/**
 * Creates the OpsCrew MCP server with the planning tools and the deploy tools registered. The
 * server is not connected; pass it a transport (`StdioServerTransport` in production,
 * `InMemoryTransport` in tests). Every tool takes an optional absolute `projectDir` (default
 * `deps.cwd`), returns text plus `structuredContent`, redacts all output and maps errors to
 * `isError: true` results with a plain-English message and next step.
 */
export function createOpscrewMcpServer(deps: OpscrewMcpDeps): McpServer {
  setCurrentOpscrewVersion(deps.version);
  const resolved = resolveMcpDeps(deps);
  const server: McpServer = new McpServer(
    { name: "opscrew", title: "OpsCrew", version: deps.version },
    {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      requestState: { verify: (token) => verifyDialogState(server, token) },
    },
  );
  server.server.onclose = () => closeDialogs(server);
  registerScanTool(server, resolved);
  registerDetectTool(server, resolved);
  registerInterviewTools(server, resolved);
  registerDesignTools(server, resolved);
  registerPlacementTool(server, resolved);
  registerStatusTool(server, resolved);
  registerAdviseTool(server, resolved);
  registerLogsTool(server, resolved);
  registerGameSettingsTool(server, resolved);
  registerPreviewTools(server, resolved);
  registerSnapshotsTool(server, resolved);
  registerRestoreTool(server, resolved);
  registerBenchmarkTool(server, resolved);
  registerDbTools(server, resolved);
  registerDeployTools(server, resolved);
  registerDriftTool(server, resolved);
  registerInitCheckTool(server, resolved);
  registerDomainCheckTool(server, resolved);
  registerPortainerTools(server, resolved);
  registerAddonTools(server, resolved);
  registerSecretsTools(server, resolved);
  registerValuesTools(server, resolved);
  registerCredentialsTool(server, resolved);
  registerEnvironmentTools(server, resolved);
  registerRollbackTool(server, resolved);
  registerMaintenanceTool(server, resolved);
  registerAppTools(server, resolved);
  registerRunnerHostTools(server, resolved);
  registerPluginsTool(server, resolved);
  registerBugReportTool(server, resolved);
  return server;
}
