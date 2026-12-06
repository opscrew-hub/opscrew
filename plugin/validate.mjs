#!/usr/bin/env node
// Checks the OpsCrew plugin for Claude Code, Codex and Google Antigravity, and the repository's
// marketplace file for each: the required fields of each format, a name and a description for
// every skill (within Antigravity's 24,000-byte UTF-8 body budget), and the MCP server pinned to
// the plugin's version (FR-111, FR-3209). Exit code 1 on any error when invoked as a script.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultPluginDir = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(defaultPluginDir, "..");

export const ANTIGRAVITY_SKILL_BODY_MAX_BYTES = 24_000;
export const ANTIGRAVITY_DESCRIPTION_MIN_CHARS = 80;
export const ANTIGRAVITY_DESCRIPTION_MAX_CHARS = 160;
export const REQUIRED_DEPLOY_REFERENCES = [
  "references/targets-and-providers.md",
  "references/provisioning-plans.md",
  "references/day2-and-operations.md",
  "references/bug-reporting.md",
];
/** Patterns limiting a flow to one of the apps that load the shared skills (060 SC-6002). */
const APP_GATES = [
  /\bonly in (google )?(antigravity|claude code|codex)\b/i,
  /\bnot running in (google )?(antigravity|claude code|codex)\b/i,
];

/**
 * Validates the OpsCrew plugin checkout at `repoRoot`. Returns a list of error strings (empty when
 * valid), plus the number of skills and Claude MCP servers discovered.
 */
export async function validatePlugin(repoRoot = defaultRepoRoot) {
  const pluginDir = join(repoRoot, "plugin");
  const errors = [];

  function readJson(file) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
      return undefined;
    }
  }

  // plugin.json
  const manifest = readJson(join(pluginDir, ".claude-plugin", "plugin.json"));
  if (
    manifest &&
    (typeof manifest.name !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name))
  ) {
    errors.push("plugin.json: `name` must be kebab-case");
  }

  // .mcp.json
  const mcp = readJson(join(pluginDir, ".mcp.json"));
  const servers = mcp?.mcpServers;
  if (
    mcp &&
    (typeof servers !== "object" || servers === null || Object.keys(servers).length === 0)
  ) {
    errors.push(".mcp.json: `mcpServers` must define at least one server");
  }
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (typeof server.command !== "string" && typeof server.url !== "string") {
      errors.push(`.mcp.json: server ${name} needs a \`command\` (stdio) or \`url\``);
    }
  }

  // The MCP server runs the OpsCrew CLI that Claude Code installs from the plugin's lockfile when it
  // installs the plugin, at the plugin's version (FR-111: no floating `@latest`). Claude Code installs
  // only exact registry versions, and only when package.json and the lockfile list the same packages.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code's variable, not a template.
  const launcher = "${CLAUDE_PLUGIN_ROOT}/node_modules/opscrew/dist/opscrew.js";
  if (mcp && !JSON.stringify(mcp).includes(launcher)) {
    errors.push(`.mcp.json: must run ${launcher}, the CLI installed from the plugin's lockfile`);
  }
  const pkg = readJson(join(pluginDir, "package.json"));
  const lock = readJson(join(pluginDir, "package-lock.json"));
  const version = manifest?.version;
  if (pkg && JSON.stringify(pkg.dependencies) !== JSON.stringify({ opscrew: version })) {
    errors.push(`package.json: must depend on exactly opscrew ${version}, the plugin's version`);
  }
  if (lock) {
    const fix = "run `npm install --package-lock-only --ignore-scripts` in plugin/";
    if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) {
      errors.push(`package-lock.json: lockfileVersion must be 2 or 3; ${fix}`);
    }
    if (JSON.stringify(lock.packages?.[""]?.dependencies) !== JSON.stringify(pkg?.dependencies)) {
      errors.push(`package-lock.json: lists other dependencies than package.json; ${fix}`);
    }
    if (lock.packages?.["node_modules/opscrew"]?.version !== version) {
      errors.push(`package-lock.json: must lock opscrew ${version}; ${fix}`);
    }
    for (const [entryPath, entry] of Object.entries(lock.packages ?? {})) {
      if (entryPath === "") continue;
      if (!entry.resolved?.startsWith("https://registry.npmjs.org/") || !entry.integrity) {
        errors.push(
          `package-lock.json: ${entryPath} must come from registry.npmjs.org with its integrity`,
        );
      }
    }
  }

  // skills/<name>/SKILL.md, among them the three FR-111 names, each within Antigravity's 24,000-byte
  // UTF-8 body budget with every bundled relative reference file present on disk.
  const skillsDir = join(pluginDir, "skills");
  const skills = existsSync(skillsDir)
    ? readdirSync(skillsDir).filter((d) => statSync(join(skillsDir, d)).isDirectory())
    : [];
  for (const required of ["opscrew-deploy", "opscrew-scan", "opscrew-adapt"]) {
    if (!skills.includes(required)) errors.push(`skills/${required}: missing (FR-111)`);
  }
  for (const skill of skills) {
    const skillRoot = join(skillsDir, skill);
    const file = join(skillRoot, "SKILL.md");
    if (!existsSync(file)) {
      errors.push(`skills/${skill}: missing SKILL.md`);
      continue;
    }
    const raw = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(raw);
    if (!frontmatter) {
      errors.push(`skills/${skill}/SKILL.md: missing YAML frontmatter`);
      continue;
    }
    const field = (key) => new RegExp(`^${key}:\\s*(.*)$`, "m").exec(frontmatter[1])?.[1].trim();
    if (field("name") !== skill) {
      errors.push(`skills/${skill}/SKILL.md: \`name\` must equal the directory name`);
    }
    if (!field("description")) errors.push(`skills/${skill}/SKILL.md: missing \`description\``);

    const body = raw.slice(frontmatter[0].length);
    const bodyBytes = Buffer.byteLength(body, "utf8");
    if (bodyBytes > ANTIGRAVITY_SKILL_BODY_MAX_BYTES) {
      errors.push(
        `skills/${skill}/SKILL.md: body is ${bodyBytes} UTF-8 bytes (max ${ANTIGRAVITY_SKILL_BODY_MAX_BYTES} for Antigravity)`,
      );
    }

    const referenced = new Set(
      [...body.matchAll(/\b(references\/[A-Za-z0-9._/-]+\.md)\b/g)].map((m) => m[1]),
    );
    if (skill === "opscrew-deploy") {
      for (const reqRef of REQUIRED_DEPLOY_REFERENCES) {
        if (!referenced.has(reqRef)) {
          errors.push(`skills/${skill}/SKILL.md: must reference bundled file \`${reqRef}\``);
        }
        referenced.add(reqRef);
      }
      for (const marker of ["opscrew_verify", "opscrew_secure", "opscrew rollback"]) {
        if (!body.includes(marker)) {
          errors.push(`skills/${skill}/SKILL.md: missing core guidance for \`${marker}\``);
        }
      }
    }
    // Every app loads the same skills, so no skill file limits a flow to one of them (060 SC-6002).
    const mdFiles = readdirSync(skillRoot, { recursive: true }).filter((f) => f.endsWith(".md"));
    for (const rel of mdFiles) {
      const text = readFileSync(join(skillRoot, rel), "utf8").replace(/\s+/g, " ");
      if (APP_GATES.some((pattern) => pattern.test(text))) {
        errors.push(
          `skills/${skill}/${rel.replace(/\\/g, "/")}: limits a flow to one app; every app loads this skill`,
        );
      }
    }
    for (const rel of referenced) {
      if (rel.split("/").includes("..")) {
        errors.push(`skills/${skill}/SKILL.md: unsafe reference path \`${rel}\``);
        continue;
      }
      const target = join(skillRoot, ...rel.split("/"));
      if (!existsSync(target) || !statSync(target).isFile() || statSync(target).size === 0) {
        errors.push(`skills/${skill}/${rel}: referenced file is missing or empty`);
      }
    }
  }

  // .claude-plugin/marketplace.json at the repository root
  const marketplace = readJson(join(repoRoot, ".claude-plugin", "marketplace.json"));
  if (marketplace) {
    if (typeof marketplace.name !== "string" || marketplace.name === "") {
      errors.push("marketplace.json: missing `name`");
    }
    if (typeof marketplace.owner?.name !== "string") {
      errors.push("marketplace.json: missing owner.name");
    }
    const entries = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
    if (entries.length === 0)
      errors.push("marketplace.json: `plugins` must list at least one plugin");
    for (const entry of entries) {
      if (typeof entry.name !== "string" || entry.source === undefined) {
        errors.push("marketplace.json: every plugin needs `name` and `source`");
      } else if (typeof entry.source === "string" && !entry.source.startsWith("./")) {
        errors.push(`marketplace.json: relative source for ${entry.name} must start with ./`);
      } else if (
        typeof entry.source === "string" &&
        !existsSync(join(repoRoot, entry.source, ".claude-plugin", "plugin.json"))
      ) {
        errors.push(`marketplace.json: source ${entry.source} has no .claude-plugin/plugin.json`);
      }
    }
  }

  // .codex-plugin/plugin.json, Codex's manifest (research R7 and R9): the same skills, and the server
  // inline as `npx -y opscrew@<version> mcp`, since Codex installs no npm package for a plugin.
  // Its paths must start with ./ and stay inside the plugin's folder.
  const codex = readJson(join(pluginDir, ".codex-plugin", "plugin.json"));
  const codexServer = codex?.mcpServers?.opscrew;
  if (codex) {
    if (codex.name !== manifest?.name || codex.version !== version) {
      errors.push(
        ".codex-plugin/plugin.json: `name` and `version` must equal the Claude manifest's",
      );
    }
    if (codex.skills !== "./skills/") {
      errors.push('.codex-plugin/plugin.json: `skills` must be "./skills/", the folder both read');
    }
    const args = ["-y", `opscrew@${version}`, "mcp"];
    if (
      codexServer?.command !== "npx" ||
      JSON.stringify(codexServer.args) !== JSON.stringify(args)
    ) {
      errors.push(`.codex-plugin/plugin.json: mcpServers.opscrew must run npx ${args.join(" ")}`);
    }
    // Tokens reach the server from the user's environment, by name only: `env` holds no value.
    if (
      JSON.stringify(codexServer?.env) !== JSON.stringify({ OPSCREW_MCP_CLIENT: "codex" }) ||
      !Array.isArray(codexServer?.env_vars) ||
      !codexServer.env_vars.every((name) => /^[A-Z][A-Z0-9_]*$/.test(name))
    ) {
      errors.push(
        ".codex-plugin/plugin.json: mcpServers.opscrew must name its tokens in `env_vars` and set only OPSCREW_MCP_CLIENT in `env`",
      );
    }
  }

  // .agents/plugins/marketplace.json, Codex's marketplace file, which Codex reads before Claude's
  // (research R9). A local source starts with ./, holds no .., and resolves from the repository's
  // root. Codex refuses the whole file on a policy value it doesn't know.
  const codexMarketplace = readJson(join(repoRoot, ".agents", "plugins", "marketplace.json"));
  if (codexMarketplace) {
    const where = ".agents/plugins/marketplace.json";
    if (codexMarketplace.name !== marketplace?.name) {
      errors.push(`${where}: \`name\` must equal .claude-plugin/marketplace.json's`);
    }
    const entries = Array.isArray(codexMarketplace.plugins) ? codexMarketplace.plugins : [];
    if (entries.length === 0) errors.push(`${where}: \`plugins\` must list at least one plugin`);
    for (const entry of entries) {
      const entryPath = entry.source?.source === "local" ? entry.source.path : undefined;
      if (
        typeof entryPath !== "string" ||
        !entryPath.startsWith("./") ||
        entryPath.split(/[\\/]/).includes("..") ||
        !existsSync(join(repoRoot, entryPath, ".codex-plugin", "plugin.json"))
      ) {
        errors.push(
          `${where}: ${entry.name} needs a local source "./<folder>" with a .codex-plugin/plugin.json`,
        );
      }
      if (entry.name !== codex?.name || entry.version !== version) {
        errors.push(`${where}: ${entry.name} must be the plugin ${codex?.name} at ${version}`);
      }
      const { installation = "AVAILABLE", authentication = "ON_INSTALL" } = entry.policy ?? {};
      if (
        !["NOT_AVAILABLE", "AVAILABLE", "INSTALLED_BY_DEFAULT"].includes(installation) ||
        !["ON_INSTALL", "ON_USE"].includes(authentication)
      ) {
        errors.push(`${where}: ${entry.name} has a policy Codex doesn't know`);
      }
    }
  }

  // .antigravity-plugin/plugin.json and mcp_config.json, Google Antigravity's manifest and MCP
  // server config (051): the same shared skills folder, strict schema fields, a bundled logo asset,
  // a concise 80–160-character description, and the pinned `npx -y opscrew@<version> mcp` server
  // with a 30-minute timeout and no secrets.
  const antigravity = readJson(join(pluginDir, ".antigravity-plugin", "plugin.json"));
  if (antigravity) {
    const where = ".antigravity-plugin/plugin.json";
    const allowed = [
      "$schema",
      "name",
      "displayName",
      "description",
      "version",
      "disabled",
      "logo",
      "suggestedPrompts",
      "skills",
      "author",
      "homepage",
      "repository",
      "license",
      "keywords",
      "extensions",
    ];
    for (const key of Object.keys(antigravity)) {
      if (!allowed.includes(key)) {
        errors.push(`${where}: Antigravity schema rejects unknown field \`${key}\``);
      }
    }
    if (antigravity.name !== manifest?.name || antigravity.version !== version) {
      errors.push(`${where}: \`name\` and \`version\` must equal the Claude manifest's`);
    }
    const desc = typeof antigravity.description === "string" ? antigravity.description.trim() : "";
    if (
      desc.length < ANTIGRAVITY_DESCRIPTION_MIN_CHARS ||
      desc.length > ANTIGRAVITY_DESCRIPTION_MAX_CHARS
    ) {
      errors.push(
        `${where}: \`description\` must be ${ANTIGRAVITY_DESCRIPTION_MIN_CHARS}–${ANTIGRAVITY_DESCRIPTION_MAX_CHARS} characters (got ${desc.length})`,
      );
    }
    if (antigravity.skills !== "./skills/") {
      errors.push(`${where}: \`skills\` must be "./skills/", the shared skills folder`);
    }
    if (
      typeof antigravity.logo !== "string" ||
      antigravity.logo.startsWith("/") ||
      /^[a-z]+:\/\//i.test(antigravity.logo) ||
      antigravity.logo.split(/[\\/]/).includes("..") ||
      !/\.(png|svg|jpe?g|webp)$/i.test(antigravity.logo) ||
      !existsSync(join(pluginDir, antigravity.logo))
    ) {
      errors.push(
        `${where}: \`logo\` must be a relative path to an existing bundled image inside plugin/`,
      );
    }
    if (
      !Array.isArray(antigravity.suggestedPrompts) ||
      antigravity.suggestedPrompts.length === 0 ||
      antigravity.suggestedPrompts.length > 3 ||
      !antigravity.suggestedPrompts.every((p) => typeof p === "string" && p.trim().length > 0)
    ) {
      errors.push(`${where}: \`suggestedPrompts\` must contain 1 to 3 non-empty starter prompts`);
    }
  }

  const antigravityMcp = readJson(join(pluginDir, "mcp_config.json"));
  if (antigravityMcp) {
    const where = "mcp_config.json";
    const agyServers = Object.keys(antigravityMcp.mcpServers ?? {});
    const agyServer = antigravityMcp.mcpServers?.opscrew;
    const args = ["-y", `opscrew@${version}`, "mcp"];
    if (
      JSON.stringify(agyServers) !== JSON.stringify(["opscrew"]) ||
      agyServer?.command !== "npx" ||
      JSON.stringify(agyServer?.args) !== JSON.stringify(args)
    ) {
      errors.push(`${where}: only mcpServers.opscrew, running npx ${args.join(" ")}`);
    }
    if (
      typeof agyServer?.timeoutSeconds !== "number" ||
      !Number.isInteger(agyServer.timeoutSeconds) ||
      agyServer.timeoutSeconds < 300
    ) {
      errors.push(`${where}: mcpServers.opscrew.timeoutSeconds must be an integer >= 300`);
    }
    if (agyServer && "env" in agyServer && Object.keys(agyServer.env ?? {}).length > 0) {
      errors.push(
        `${where}: mcpServers.opscrew must not hardcode env values (tokens come from env)`,
      );
    }
    if (agyServer && "variables" in agyServer) {
      errors.push(
        `${where}: mcpServers.opscrew must not declare mandatory \`variables\` (read-only tools need no tokens)`,
      );
    }
  }

  // mcpb/manifest.json, Claude Desktop Extension (.mcpb, manifest_version 0.3, feature 065):
  // pinned to the plugin's version, launches bundled server/opscrew.js with node, marks every
  // token user_config entry sensitive: true and required: false, and mirrors every skill as a prompt.
  const mcpb = readJson(join(pluginDir, "mcpb", "manifest.json"));
  if (mcpb) {
    const where = "mcpb/manifest.json";
    if (mcpb.manifest_version !== "0.3") {
      errors.push(`${where}: \`manifest_version\` must be "0.3"`);
    }
    if (mcpb.name !== manifest?.name || mcpb.version !== version) {
      errors.push(`${where}: \`name\` and \`version\` must equal the Claude manifest's`);
    }
    if (typeof mcpb.description !== "string" || mcpb.description.trim() === "") {
      errors.push(`${where}: missing \`description\``);
    }
    if (typeof mcpb.author?.name !== "string" || mcpb.author.name.trim() === "") {
      errors.push(`${where}: missing \`author.name\``);
    }
    const mcpbServer = mcpb.server;
    const mcpCfg = mcpbServer?.mcp_config;
    // biome-ignore lint/suspicious/noTemplateCurlyInString: MCPB runtime variable, not a JS template.
    const expectedEntryArg = "${__dirname}/server/opscrew.js";
    if (
      mcpbServer?.type !== "node" ||
      mcpbServer?.entry_point !== "server/opscrew.js" ||
      mcpCfg?.command !== "node" ||
      JSON.stringify(mcpCfg?.args) !== JSON.stringify([expectedEntryArg, "mcp"])
    ) {
      errors.push(`${where}: \`server\` must be type "node" running node ${expectedEntryArg} mcp`);
    }
    if (mcpCfg?.env?.OPSCREW_MCP_CLIENT !== "claude-desktop") {
      errors.push(`${where}: server.mcp_config.env.OPSCREW_MCP_CLIENT must be "claude-desktop"`);
    }
    if (JSON.stringify(mcpb).includes("@latest")) {
      errors.push(`${where}: must not reference floating \`@latest\``);
    }
    const userConfig = mcpb.user_config ?? {};
    const referencedConfigKeys = new Set();
    for (const [key, field] of Object.entries(userConfig)) {
      if (field?.required === true) {
        errors.push(
          `${where}: user_config.${key} must have required: false (read-only tools need no tokens)`,
        );
      }
      if (key === "opscrew_app_env_file") {
        if (field?.type !== "file" || field?.sensitive !== false) {
          errors.push(
            `${where}: user_config.opscrew_app_env_file is a file path and must set type: "file" and sensitive: false`,
          );
        }
      } else if (field?.sensitive !== true) {
        errors.push(`${where}: user_config.${key} holds a credential and must set sensitive: true`);
      }
    }
    for (const [envName, envVal] of Object.entries(mcpCfg?.env ?? {})) {
      if (envName === "OPSCREW_MCP_CLIENT") continue;
      if (typeof envVal !== "string" || !/^\$\{user_config\.[a-z0-9_]+\}$/.test(envVal)) {
        errors.push(
          `${where}: server.mcp_config.env.${envName} must reference \${user_config.<key>}, never a literal`,
        );
      } else {
        const refKey = envVal.slice("${user_config.".length, -1);
        referencedConfigKeys.add(refKey);
        if (!(refKey in userConfig)) {
          errors.push(
            `${where}: server.mcp_config.env.${envName} references undeclared user_config.${refKey}`,
          );
        }
      }
    }
    for (const key of Object.keys(userConfig)) {
      if (!referencedConfigKeys.has(key)) {
        errors.push(`${where}: user_config.${key} is not wired into server.mcp_config.env`);
      }
    }
    const promptNames = new Set(
      (Array.isArray(mcpb.prompts) ? mcpb.prompts : [])
        .filter(
          (p) =>
            typeof p?.name === "string" &&
            typeof p?.description === "string" &&
            p.description.trim() !== "" &&
            typeof p?.text === "string" &&
            p.text.trim() !== "",
        )
        .map((p) => p.name),
    );
    for (const skill of skills) {
      if (!promptNames.has(skill)) {
        errors.push(`${where}: \`prompts\` is missing a prompt entry for skill \`${skill}\``);
      }
    }
  }

  return {
    errors,
    skillsCount: skills.length,
    serversCount: Object.keys(servers ?? {}).length,
  };
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  const { errors, skillsCount, serversCount } = await validatePlugin();
  if (errors.length > 0) {
    for (const error of errors) console.error(`error: ${error}`);
    process.exit(1);
  }
  console.log(
    `OpsCrew plugin OK for Claude Code, Claude Desktop (.mcpb), Codex and Antigravity: ${skillsCount} skills, ${serversCount} MCP server(s).`,
  );
}
