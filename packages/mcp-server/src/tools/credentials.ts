import type { McpServer } from "@modelcontextprotocol/server";
import {
  cloudRotationLine,
  credentialInventory,
  credentialListLines,
  listedCredentials,
  managedCloudName,
  tokenExpiries,
} from "@opscrew/agents";
import { readArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { appInput, environmentInput, projectDirInput, runTool, toolEnvironment } from "./shared";

/**
 * `opscrew_credentials` (025 US9): what `opscrew rotate` lists, read-only: every credential OpsCrew
 * made for the environment by the name the command takes, how it rotates, its date and what else
 * changes, then the user's own tokens with their expiry where the provider gives it. It records
 * nothing (not even a token's first-seen date) and never rotates: rotating stays a terminal
 * command. No value is ever read into the result.
 */
export function registerCredentialsTool(server: McpServer, deps: ResolvedMcpDeps): void {
  server.registerTool(
    "opscrew_credentials",
    {
      title: "List the credentials and their age",
      description:
        "List an environment's credentials by rotate name, how each rotates and its date, then the user's tokens with their expiry; never a value. Rotating stays in the user's terminal: `npx opscrew rotate <name>`. So do the provider tokens stored on this computer: `npx opscrew credentials list`, `set <NAME>` and `remove <NAME>`. A lost or stolen device is cut off first: `npx opscrew vpn revoke` and `npx opscrew vpn remove`.",
      inputSchema: z.object({ ...projectDirInput, ...appInput, ...environmentInput }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ projectDir, app, environment }, ctx) =>
      runTool(deps, ctx, "opscrew_credentials", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const plan = await readArtifact("plan", phase.paths.files.plan);
        const credentials = listedCredentials(
          await credentialInventory(phase, plan),
          await tokenExpiries(phase, plan),
        );
        const cloud = managedCloudName(plan.target.provider);
        const where = {
          app: plan.app.name,
          environment: name,
          flag,
          opscrew: "npx opscrew",
          ...(cloud === undefined ? {} : { cloud }),
        };
        const atCloud = cloudRotationLine(plan, flag);
        return {
          text: [
            ...credentialListLines(credentials, where, phase.clock.now()),
            ...(atCloud === undefined ? [] : ["", atCloud]),
          ].join("\n"),
          data: { app: plan.app.name, environment: name, credentials },
        };
      }),
  );
}
