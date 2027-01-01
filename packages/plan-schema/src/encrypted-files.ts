/**
 * Encrypted files of the repository that the app reads as files (`environment.encryptedFiles`,
 * feature 127, FR-12707): each with its path in the repository and its path in the app's container.
 * The environment's own runner decrypts them during a deploy, under the same rules as
 * `environment.encryptedEnvFile`, and the app's containers get each one read-only. Like there, the
 * setting doesn't say which tool encrypted a file.
 *
 * What is mounted elsewhere in the container, and what the image has at a path, isn't known here:
 * the renderer refuses a path at a volume, and the deploy one that hides the app's own file.
 */
import { z } from "zod";
import {
  checkDecryptsOnRunner,
  type EncryptedEnvFileFields,
  encryptedPathSchema,
} from "./encrypted-env";

/** The most files one environment lists: a deploy opens each. */
export const MAX_ENCRYPTED_FILES = 20;

/** Folders of the container that belong to the kernel, to Docker or to OpsCrew. */
const SYSTEM_PATHS = ["/proc", "/sys", "/dev", "/run/opscrew", "/.opscrew"];
/** Files that Docker writes in each container. */
const DOCKER_FILES = ["/etc/hosts", "/etc/hostname", "/etc/resolv.conf", "/.dockerenv"];

/** True when `path` is `folder` or is in it. */
export function isAtOrInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder === "/" ? folder : `${folder}/`);
}

const MountPathSchema = z
  .string()
  .max(200)
  .regex(/^(?:\/[A-Za-z0-9._@+-]+)+$/, {
    message:
      "must be the file's absolute path in the container such as `/app/config/service.json`, of letters, digits and `._@+-`, without a trailing slash",
  })
  .refine((path) => path.split("/").every((part) => part !== "." && part !== ".."), {
    message: "must be a path without `.` and `..` parts",
  })
  .refine(
    (path) => !DOCKER_FILES.includes(path) && !SYSTEM_PATHS.some((own) => isAtOrInside(path, own)),
    {
      message:
        "is a path that belongs to the container's system, to Docker or to OpsCrew; choose one in the app's folder, such as `/app/config/service.json`",
    },
  );

/** One encrypted file of the repository and where the app's containers have it, decrypted. */
export const EncryptedFileMountSchema = z.strictObject({
  /** From the repository's root. */
  file: encryptedPathSchema(
    "must be a repo-relative path to an encrypted file such as `config/service.enc.json` (no leading `/`, drive letter, backslash or whitespace)",
  ),
  /** The file itself in the container, not a folder for it. */
  mountPath: MountPathSchema,
});
export type EncryptedFileMount = z.infer<typeof EncryptedFileMountSchema>;

export const EncryptedFilesSchema = z
  .array(EncryptedFileMountSchema)
  .min(1, { message: "must name at least one file, or leave encryptedFiles out" })
  .max(MAX_ENCRYPTED_FILES, { message: `supports at most ${MAX_ENCRYPTED_FILES} files` });

/** What {@link checkEncryptedFiles} reads of a plan. */
export interface EncryptedFilesFields extends EncryptedEnvFileFields {
  environment?:
    | (NonNullable<EncryptedEnvFileFields["environment"]> & {
        encryptedFiles?: readonly EncryptedFileMount[] | undefined;
      })
    | undefined;
  /** A LinuxGSM game that runs on the server itself, with no container of the app. */
  native: boolean;
}

/** The cross-field rules of `environment.encryptedFiles`; nothing without it. */
export function checkEncryptedFiles(plan: EncryptedFilesFields, ctx: z.RefinementCtx): void {
  const files = plan.environment?.encryptedFiles;
  if (files === undefined) return;
  checkDecryptsOnRunner(plan, "encryptedFiles", ctx);
  const path = ["environment", "encryptedFiles"];
  if (plan.native) {
    ctx.addIssue({
      code: "custom",
      path,
      message:
        "needs the app in a container, and this game runs on the server itself: put the game's settings in its own configuration, and remove environment.encryptedFiles",
    });
  }
  for (const [at, { file, mountPath }] of files.entries()) {
    const issue = (field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [...path, at, field], message });
    if (file === plan.environment?.encryptedEnvFile) {
      issue(
        "file",
        `is environment.encryptedEnvFile too: the app already gets ${file}'s values as environment variables; take it out of one of the two`,
      );
    }
    const other = files.find(
      (earlier, place) =>
        place < at &&
        (isAtOrInside(mountPath, earlier.mountPath) || isAtOrInside(earlier.mountPath, mountPath)),
    );
    if (other !== undefined) {
      issue(
        "mountPath",
        other.mountPath === mountPath
          ? `is also the path of ${other.file}: give each file its own`
          : `and the path of ${other.file} (${other.mountPath}) are inside one another, and a file holds no other file; give each its own`,
      );
    }
  }
}
