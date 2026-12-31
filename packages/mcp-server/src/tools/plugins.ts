import type { McpServer } from "@modelcontextprotocol/server";
import {
  bundledManagedProvider,
  listInstalledPlugins,
  OFFICIAL_PROVIDER_PLUGINS,
} from "@opscrew/core";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { projectDirInput, runTool } from "./shared";

/**
 * `opscrew_plugins` (Feature 034, ADR 0040): read-only list of official managed-cloud provider
 * plugins (`aws`, `azure`, `gcp`) and whether each is bundled or installed.
 */
export function registerPluginsTool(server: McpServer, deps: ResolvedMcpDeps): void {
  server.registerTool(
    "opscrew_plugins",
    {
      title: "List cloud provider plugins",
      description:
        "List official managed-cloud provider plugins (AWS, Azure, GCP) and install/bundled status.",
      inputSchema: z.object({ ...projectDirInput }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectDir }, ctx) =>
      runTool(deps, ctx, "opscrew_plugins", projectDir, async (call) => {
        const phase = await call.phaseDeps({ localState: "unused" });
        const installed = await listInstalledPlugins(phase.paths.homeDir);
        const byId = new Map(installed.map((rec) => [rec.id, rec]));
        const plugins = Object.values(OFFICIAL_PROVIDER_PLUGINS).map((spec) => {
          const rec = byId.get(spec.id);
          const bundled = bundledManagedProvider(spec.id) !== undefined;
          return {
            id: spec.id,
            packageName: spec.packageName,
            version: spec.version,
            displayName: spec.displayName,
            installed: rec !== undefined,
            bundled,
            verifiedProvenance: rec?.verifiedProvenance ?? false,
            ...(spec.companionClaudePlugin === undefined
              ? {}
              : { companionClaudePlugin: spec.companionClaudePlugin }),
          };
        });
        const lines = plugins.map(
          (p) =>
            `${p.id} (${p.packageName}@${p.version}): ${p.installed ? "installed" : p.bundled ? "bundled" : `not installed — install with \`npx opscrew plugin add ${p.id}\``}`,
        );
        return {
          text: lines.join("\n"),
          data: { plugins },
        };
      }),
  );
}
