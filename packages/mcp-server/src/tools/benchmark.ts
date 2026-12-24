import type { McpServer } from "@modelcontextprotocol/server";
import {
  BENCHMARK_JOBS,
  type BenchmarkOptions,
  offerBenchmark,
  type RunBenchmarkServices,
  reportText,
  resumeBenchmark,
  runBenchmark,
  shellWord,
} from "@opscrew/agents";
import { readOptionalArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import {
  dialogHandler,
  REQUIRES_USER,
  refuseUnconfirmedOwnServer,
  requireDialogs,
} from "./elicitation";
import {
  appInput,
  environmentInput,
  projectDirInput,
  runTool,
  ToolFailure,
  toolEnvironment,
  withRefusalHint,
} from "./shared";

/**
 * `opscrew_benchmark` (feature 106, T10603): `opscrew benchmark` with its approval as a dialog,
 * which shows the tests, what they use, the apps they slow down and, with `internet`, what M-Lab
 * publishes. A client without dialogs is refused before anything runs. The run belongs to the
 * server: when a client gives up on the call, the next call finds the run and its report.
 * `options` (the server's fake) is for tests only.
 */
export function registerBenchmarkTool(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: { services?: RunBenchmarkServices } = {},
): void {
  registerDialogTool(
    server,
    "opscrew_benchmark",
    {
      title: "Benchmark a server",
      description:
        "Measure what a server can do for the app on it (CPU, memory, disk, its services) after the user approves the plan in a dialog. Takes 2 to 15 minutes and slows the apps there meanwhile, so call it only when the user asks. If the call is cut off, call it again: it returns that run's report.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        serverName: z.string().trim().min(1).optional().describe("One of the app's extra servers."),
        for: z
          .array(z.enum(BENCHMARK_JOBS))
          .min(1)
          .optional()
          .describe("What the server is for, beside what runs there."),
        internet: z
          .boolean()
          .optional()
          .describe(
            "Also the internet speed; M-Lab publishes it with the server's IP address. Only when the user asks for it.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, serverName, for: jobs, internet }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_benchmark", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const terminal = `npx opscrew benchmark${serverName === undefined ? "" : ` --server-name ${shellWord(serverName)}`}${jobs === undefined ? "" : ` --for ${jobs.join(",")}`}${internet === true ? " --internet" : ""}${flag}`;
        requireDialogs(ctx, terminal);
        const dialogs = dialogHandler(deps, ctx);
        const phase = await call.phaseDeps({
          approvalHandler: dialogs,
          app: appKey,
          environment: name,
        });
        const plan = await readOptionalArtifact("plan", phase.paths.files.plan);
        if (plan !== undefined) {
          await refuseUnconfirmedOwnServer(plan, phase.paths, "benchmark --check", "Nothing ran.");
        }
        const run: BenchmarkOptions = {
          ...(serverName === undefined ? {} : { server: serverName }),
          ...(jobs === undefined ? {} : { jobs }),
          ...(internet === true ? { internet: true } : {}),
          ...(options.services === undefined ? {} : { services: options.services }),
        };
        try {
          const { report } =
            (await resumeBenchmark(phase, run)) ??
            (await runBenchmark(phase, await offerBenchmark(phase, run), run));
          const text = reportText(report, flag);
          const data = { report, approvals: dialogs.decisions };
          // As the terminal exits 1, a run cut short is an error with its report beside it.
          if (report.outcome !== "completed") {
            throw new ToolFailure("COMMAND_FAILED", text, data, {
              hint: "Tell the user why it ended early, and call opscrew_benchmark again only when they ask.",
            });
          }
          return { text, data };
        } catch (error) {
          // The agents' hint names `--approve` for a script: never offered here.
          return withRefusalHint(
            error,
            `Nothing was changed. Call opscrew_benchmark again only when the user asks, or ask them to run \`${terminal}\` in their terminal.`,
          );
        }
      }),
  );
}
