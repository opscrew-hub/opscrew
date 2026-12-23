import type { McpServer } from "@modelcontextprotocol/server";
import { publishBugReport } from "@opscrew/connector-github";
import {
  BUG_REPORT_REPO,
  BugReportDraftSchema,
  normalizeTitle,
  OpsCrewError,
  Redactor,
  registerEnvSecrets,
} from "@opscrew/core";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { projectDirInput, runTool } from "./shared";

const draftInputSchema = BugReportDraftSchema.omit({ title: true }).extend({
  title: z.string().trim().min(1).optional(),
});

const publishArgsSchema = z.object({
  account: z.string().trim().min(1, "GitHub account is required."),
  title: z.string().trim().min(1, "Bug report title is required."),
  reviewHash: z.string().trim().min(1, "reviewHash is required."),
  privateValues: z.array(z.string().min(1)).optional(),
  acknowledgedDuplicates: z.array(z.number().int().positive()).optional(),
});

/**
 * `opscrew_bug_report_publish`: public write to `opscrew-hub/opscrew` through the host app's
 * native tool-permission dialog, so the user sees the exact account, title, reviewHash, and draft
 * before allowing execution. Bound to `reviewHash` from `opscrew bug-report prepare`.
 */
export function registerBugReportTool(server: McpServer, deps: ResolvedMcpDeps): void {
  server.registerTool(
    "opscrew_bug_report_publish",
    {
      title: "Publish bug report",
      description: `Public write to ${BUG_REPORT_REPO} (bug) with prepare reviewHash.`,
      inputSchema: z.object({
        ...projectDirInput,
        account: z.string(),
        title: z.string(),
        reviewHash: z.string(),
        draft: z.object({}).passthrough(),
        privateValues: z.array(z.string()).optional(),
        acknowledgedDuplicates: z.array(z.number()).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        // A public post can't be taken back, so Codex asks before every call (060 D3).
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    (
      {
        projectDir,
        account,
        title,
        reviewHash,
        draft: rawDraft,
        privateValues,
        acknowledgedDuplicates,
      },
      ctx,
    ) =>
      runTool(deps, ctx, "opscrew_bug_report_publish", projectDir, async (call) => {
        const parsedArgs = publishArgsSchema.safeParse({
          account,
          title,
          reviewHash,
          privateValues,
          acknowledgedDuplicates,
        });
        if (!parsedArgs.success) {
          const issues = parsedArgs.error.issues
            .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
            .join("; ");
          throw new OpsCrewError(
            "INVALID_INPUT",
            `The bug report parameters are invalid (${issues}). Nothing was published.`,
            {
              hint: "Pass the exact account, title, reviewHash, and draft prepared by `opscrew bug-report prepare`.",
            },
          );
        }
        const parsedDraft = draftInputSchema.safeParse(rawDraft);
        if (!parsedDraft.success) {
          const issues = parsedDraft.error.issues
            .map((issue) => `${issue.path.join(".") || "draft"}: ${issue.message}`)
            .join("; ");
          throw new OpsCrewError(
            "INVALID_INPUT",
            `The bug report draft is invalid (${issues}). Nothing was published.`,
            {
              hint: "Pass the exact draft fields prepared by `opscrew bug-report prepare`.",
            },
          );
        }
        const draft = parsedDraft.data;
        const cleanAccount = parsedArgs.data.account;
        const cleanTitle = parsedArgs.data.title;
        const cleanReviewHash = parsedArgs.data.reviewHash;
        const cleanPrivateValues = parsedArgs.data.privateValues;
        const cleanAcknowledgedDuplicates = parsedArgs.data.acknowledgedDuplicates;
        if (
          draft.title !== undefined &&
          normalizeTitle(draft.title) !== normalizeTitle(cleanTitle)
        ) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "The top-level title does not match draft.title. Nothing was published.",
            {
              hint: "Pass the exact reviewed title from `opscrew bug-report prepare` in both title and draft.",
            },
          );
        }
        // gh reads GH_TOKEN, which the user may have stored with `opscrew credentials set`.
        const env = await deps.callEnv(call.reporter);
        const redactor = new Redactor();
        registerEnvSecrets(redactor, env);
        const result = await publishBugReport(
          {
            draft: { ...draft, title: cleanTitle },
            account: cleanAccount,
            approveHash: cleanReviewHash,
            ...(cleanAcknowledgedDuplicates === undefined
              ? {}
              : { acknowledgedDuplicates: cleanAcknowledgedDuplicates }),
            redactOptions: {
              ...(cleanPrivateValues === undefined ? {} : { privateValues: cleanPrivateValues }),
              redactor,
            },
          },
          {
            runner: deps.runner,
            env,
            cwd: call.projectDir,
          },
        );
        if (result.outcome === "published") {
          return {
            text: `Published as @${result.account}: ${result.url}`,
            data: { ...result },
          };
        }
        if (result.outcome === "manual-form-fallback") {
          return {
            text: `${result.reason}\nForm URL: ${result.formUrl}`,
            data: { ...result },
          };
        }
        if (result.outcome === "duplicate-found") {
          throw new OpsCrewError("APPROVAL_REFUSED", result.reason, {
            hint: "Share the existing issue link with the user instead of filing a duplicate. Only pass those exact issue number(s) in acknowledgedDuplicates if the user explicitly confirms this is a separate bug.",
          });
        }
        throw new OpsCrewError("APPROVAL_REFUSED", result.reason, {
          hint: "Keep the draft unposted, resolve the mismatch or re-run `opscrew bug-report prepare` for a fresh reviewHash, and ask the user to approve again.",
        });
      }),
  );
}
