import type { McpServer } from "@modelcontextprotocol/server";
import { runScanPhase } from "@opscrew/agents";
import { toPosixRelative } from "@opscrew/core";
import { renderScanSummary } from "@opscrew/secops";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { IDEMPOTENT_WRITE, projectDirInput, runTool } from "./shared";

/** Severities at or above which a finding counts as blocking in the summary. */
const BLOCKING = ["critical", "high"] as const;

/**
 * `opscrew_scan`: the free security scan. Runs every built-in scanner (plus installed external
 * ones), writes `opscrew/SECURITY_SCAN.md` and `.opscrew/scan.json`, records the `scan` phase and
 * returns the counts, the most severe findings (masked evidence) and the report path.
 */
export function registerScanTool(server: McpServer, deps: ResolvedMcpDeps): void {
  server.registerTool(
    "opscrew_scan",
    {
      title: "Security scan",
      description:
        "Scan the repository for security problems (leaked keys, exposed data access, risky settings, vulnerable dependencies); writes opscrew/SECURITY_SCAN.md and returns the counts and the worst findings, masked.",
      inputSchema: z.object({
        ...projectDirInput,
        offline: z
          .boolean()
          .optional()
          .describe("Skip the OSV dependency lookup, which sends package names."),
        top: z
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("How many findings to return (default 10)."),
      }),
      annotations: IDEMPOTENT_WRITE,
    },
    ({ projectDir, offline, top }, ctx) =>
      runTool(deps, ctx, "opscrew_scan", projectDir, async (call) => {
        const phase = await call.phaseDeps({ localState: "unused" });
        const { paths } = phase;
        const limit = top ?? 10;
        const reportPath = toPosixRelative(paths.root, paths.files.scanReportMd);
        const jsonPath = toPosixRelative(paths.root, paths.files.scanReportJson);
        const { report, warnings } = await runScanPhase(phase, {
          offline: offline ?? false,
          scanners: deps.scanners(),
        });

        const blocking = report.findings.filter((f) =>
          (BLOCKING as readonly string[]).includes(f.severity),
        ).length;
        // The summary itself says when no high or critical problems were found.
        const summary = renderScanSummary(report, { top: limit, reportPath }).trimEnd();
        const verdict =
          blocking === 0
            ? undefined
            : `${blocking} high or critical problem${blocking === 1 ? "" : "s"} need${blocking === 1 ? "s" : ""} attention before deploying.`;
        const text = [
          ...warnings.map((warning) => `Warning: ${warning}`),
          summary,
          ...(verdict ? [verdict] : []),
        ].join("\n\n");
        return {
          text,
          data: {
            warnings,
            project: report.project,
            counts: report.counts,
            totalFindings: report.findings.length,
            blockingFindings: blocking,
            findings: report.findings.slice(0, limit).map((f) => ({
              id: f.id,
              ruleId: f.ruleId,
              severity: f.severity,
              category: f.category,
              title: f.title,
              file: f.file,
              line: f.line,
              evidence: f.evidence,
              remediation: f.remediation,
            })),
            scanners: report.scanners,
            ...(report.ignored === undefined ? {} : { ignored: report.ignored }),
            reportPath,
            jsonReportPath: jsonPath,
            offline: offline ?? false,
          },
        };
      }),
  );
}
