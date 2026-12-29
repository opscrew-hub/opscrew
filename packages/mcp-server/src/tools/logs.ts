import type { McpServer } from "@modelcontextprotocol/server";
import { type LogLine, type LogServices, lineText, readLogs } from "@opscrew/agents";
import { readArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { refuseUnconfirmedOwnServer } from "./elicitation";
import {
  appInput,
  environmentInput,
  projectDirInput,
  requireServerTarget,
  runTool,
  toolEnvironment,
} from "./shared";

/** The most lines `opscrew_logs` returns. */
export const MAX_LOG_LINES = 500;
/** The most bytes of lines `opscrew_logs` returns (64 KiB). */
export const MAX_LOG_BYTES = 64 * 1024;

/** Test-only collaborators for `opscrew_logs` (production connects as `opscrew logs` does). */
export interface LogsToolOptions {
  services?: LogServices;
}

/**
 * The newest of `lines` (oldest first) that fit {@link MAX_LOG_LINES} and {@link MAX_LOG_BYTES},
 * still oldest first, and whether any was left out.
 */
function bounded(lines: readonly LogLine[]): { lines: LogLine[]; truncated: boolean } {
  const kept: LogLine[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0 && kept.length < MAX_LOG_LINES; i--) {
    const line = lines[i] as LogLine;
    bytes += Buffer.byteLength(`${lineText(line)}\n`);
    if (bytes > MAX_LOG_BYTES) break;
    kept.push(line);
  }
  return { lines: kept.reverse(), truncated: kept.length < lines.length };
}

/**
 * `opscrew_logs` (FR-1715): the app's latest log lines, as `opscrew logs` reads them (read-only,
 * each masked by the redactor), at most {@link MAX_LOG_LINES} lines and {@link MAX_LOG_BYTES}
 * (`truncated: true` past either, the newest kept). It never follows. On the user's own server it
 * connects only once the server's SSH host key was confirmed in a terminal. `failed` reads the
 * lines kept of the last failed copy instead (FR-1910). `options` is for tests only.
 */
export function registerLogsTool(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: LogsToolOptions = {},
): void {
  server.registerTool(
    "opscrew_logs",
    {
      title: "OpsCrew logs",
      description: `Read the app's latest log lines where it runs (servers, Docker Swarm over SSH or Portainer, Portainer, Kubernetes pods, local, cloud or hosting), secrets masked, at most ${MAX_LOG_LINES}. Call opscrew_status first, then read the failing part with a short since; on Kubernetes, previous: true reads the previously terminated container instance; on a Docker Swarm, tasks across all nodes (the finished ones Swarm still keeps included) are read, including release and <service>-init by name; failed: true reads the lines kept of a new version that failed its checks.`,
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        service: z
          .string()
          .min(1)
          .optional()
          .describe(
            "app (default), a worker, cron job or service by name, cron, edge, or on a Docker Swarm also release and <service>-init.",
          ),
        since: z
          .string()
          .min(1)
          .optional()
          .describe("Only lines of the last 30s, 15m, 2h or 3d; prefer short."),
        tail: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`Latest lines (default 200, at most ${MAX_LOG_LINES}).`),
        failed: z
          .boolean()
          .optional()
          .describe("Lines kept of the last version that failed its checks; not with since."),
        previous: z
          .boolean()
          .optional()
          .describe(
            "Kubernetes: read logs from the previously terminated container instance (e.g. after CrashLoopBackOff).",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ projectDir, app, environment, service, since, tail, failed, previous }, ctx) =>
      runTool(deps, ctx, "opscrew_logs", projectDir, async (call) => {
        const { appKey, name } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const plan = await readArtifact("plan", phase.paths.files.plan);
        // A hosting account runs no containers: its logs are the agent's last lines.
        if (service !== undefined || failed === true) {
          requireServerTarget(
            plan,
            `opscrew_logs with ${service !== undefined ? "service" : "failed"}, which reads the app's containers on a server,`,
            "Call opscrew_logs without it: it reads the agent's last lines on the account (its deploys and their checks). The app's own errors are in the user's panel (cPanel's Errors, or the error_log file in the app's folder).",
          );
        }
        await refuseUnconfirmedOwnServer(plan, phase.paths, "logs", "Nothing was read.");
        const read = await readLogs(phase, plan, {
          ...(service === undefined ? {} : { service }),
          ...(since === undefined ? {} : { since }),
          ...(failed === true ? { failed: true } : {}),
          ...(previous === true ? { previous: true } : {}),
          // Asking for more lines than are returned only reads more.
          ...(tail === undefined ? {} : { tail: Math.min(tail, MAX_LOG_LINES) }),
          ...(options.services === undefined ? {} : { services: options.services }),
        });
        const all: LogLine[] = [];
        for await (const line of read) all.push(line);
        const kept = bounded(all);
        // A tail past the bound was cut only when the read filled it.
        const truncated =
          kept.truncated || ((tail ?? 0) > MAX_LOG_LINES && all.length >= MAX_LOG_LINES);
        const text = [
          read.first,
          ...kept.lines.map(lineText),
          ...(truncated
            ? [
                `(Only the newest ${kept.lines.length} lines are shown: at most ${MAX_LOG_LINES} lines and 64 KiB. Use a shorter since, or service, to see the part that matters.)`,
              ]
            : []),
        ].join("\n");
        return { text, data: { first: read.first, lines: kept.lines, truncated } };
      }),
  );
}
