/**
 * Encrypted dotenv file setting on an environment (`environment.encryptedEnvFile`, feature 116,
 * FR-11607): names the encrypted dotenv file decrypted on the environment's own runner (`server` or
 * `host`) during deploy. Hosted runners and targets without a runner deploy job are refused so the
 * Git host never receives the decryption key or decrypted values. The setting doesn't say which
 * tool encrypted the file: OpsCrew tells that from its content (feature 127, FR-12701), and these
 * rules are the same for each (`ENCRYPTION_TOOLS` in `@opscrew/core`).
 */
import { z } from "zod";

/**
 * A repo-relative POSIX path to an encrypted dotenv file, such as `.env.production`,
 * `config/prod.env` or `.env.production.secret`. Refuses absolute paths, drive letters,
 * backslashes, whitespace, control characters, trailing slashes, `.`/`..`/empty/`-`-prefixed segments, and paths inside `.git/` or
 * `.opscrew/`.
 */
export const EncryptedEnvFileSchema = encryptedPathSchema(
  "must be a repo-relative path to an encrypted dotenv file such as `.env.production` or `config/prod.env` (no leading `/`, drive letter, backslash or whitespace)",
);

/** The path of an encrypted file from the repository's root; `message` says what it must be. */
export function encryptedPathSchema(message: string) {
  return z
    .string()
    .regex(/^(?!\/)(?![A-Za-z]:)(?!.*\\)[^\s\0\r\n]+$/, { message })
    .refine(
      (value) => {
        if (value.endsWith("/")) return false;
        const segments = value.split("/");
        return (
          segments.length > 0 &&
          segments.every(
            (segment) =>
              segment.length > 0 && segment !== "." && segment !== ".." && !segment.startsWith("-"),
          ) &&
          segments[0] !== ".git" &&
          segments[0] !== ".opscrew"
        );
      },
      {
        message:
          "must be a file path in the repository without `.`, `..`, empty or `-`-prefixed segments, and not inside `.git/` or `.opscrew/`",
      },
    );
}

/** What {@link checkDecryptsOnRunner} reads of a plan. */
export interface EncryptedEnvFileFields {
  environment?:
    | {
        runner: "github" | "server" | "local" | "host" | "none";
        previews?: unknown;
        encryptedEnvFile?: string | undefined;
      }
    | undefined;
  target: {
    provider: string;
    swarm?: boolean | undefined;
  };
  mailServer?: unknown;
}

/**
 * Cross-field rules of a setting of the environment whose files its runner decrypts during a deploy
 * (FR-11607):
 * - Needs a runner of the user's own (`server` or `host`), never a hosted runner (`github`) or
 *   this computer's `local` runner.
 * - Refused in preview environments, on mail servers, and on own Docker Swarms (which deploy from
 *   `opscrew provision` rather than a runner deploy job).
 */
export function checkDecryptsOnRunner(
  plan: EncryptedEnvFileFields,
  setting: "encryptedEnvFile" | "encryptedFiles",
  ctx: z.RefinementCtx,
): void {
  const { environment } = plan;
  if (environment === undefined) return;
  const path = ["environment", setting];
  const issue = (message: string) => ctx.addIssue({ code: "custom", path, message });
  const remove = `remove environment.${setting}`;

  if (environment.previews !== undefined) {
    issue(
      `is refused in a preview environment: previews run pull requests' code on hosted runners, never with a runner key; ${remove}`,
    );
    return;
  }
  if (plan.mailServer !== undefined) {
    issue(
      `is refused on a mail server: a mail server has no deploy workflow to decrypt it; ${remove}`,
    );
    return;
  }
  if (plan.target.provider === "own" && plan.target.swarm === true) {
    issue(
      `is refused on your own Docker Swarm: pushes only build images there and \`opscrew provision\` deploys, so no deploy job runs on a runner; ${remove}`,
    );
    return;
  }
  const { runner } = environment;
  if (runner === "none") {
    issue(
      `requires environment.runner "server" or "host", not "none" yet: a deploy job's runner decrypts these files, and with "none" no such job runs; put their values in the app's variables, or ${remove}`,
    );
  } else if (runner !== "server" && runner !== "host") {
    issue(
      runner === "local"
        ? `requires environment.runner "server" or "host", not "local": the local runner deploys to this computer's Docker and has no runner key for encrypted deploy files; set environment.runner to "server" or "host", or ${remove}`
        : `requires environment.runner "server" or "host", not "github": hosted runners belong to the Git host, which must never hold the decryption key or decrypted values; set environment.runner to "server" or "host" on a private repository, or ${remove}`,
    );
  }
}

/** {@link checkDecryptsOnRunner} for `environment.encryptedEnvFile`; nothing without it. */
export function checkEncryptedEnvFile(plan: EncryptedEnvFileFields, ctx: z.RefinementCtx): void {
  if (plan.environment?.encryptedEnvFile === undefined) return;
  checkDecryptsOnRunner(plan, "encryptedEnvFile", ctx);
}
