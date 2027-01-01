// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose and shell syntax, not JavaScript templates.
/**
 * The repository's encrypted files as the app reads them, decrypted (`environment.encryptedFiles`,
 * feature 127, FR-12708, FR-12709, D8): each is a read-only bind mount of one file in every
 * container of the app's image.
 *
 * On a server each version has a set of its own, `.files/<image>/` in the app's folder, where the
 * image is the one the version runs (`<name>@sha256:<digest>`). Compose names the set by the same
 * variable as the image, so whatever starts a version starts it with its own files: a deploy, a
 * canary, a rollback, and the controllers that run without the pipeline.
 */
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, type EncryptedFileMount, isAtOrInside } from "@opscrew/plan-schema";
import {
  filesFolder,
  planFilePath,
  sqliteFolder,
  storageVolumeFolders,
} from "../workflow/shared";

/** The folder of the sets, in the app's folder on a server: mode 0700. */
export const ENCRYPTED_FILES_DIR = ".files";

/** The app's image as the Compose files name it. */
export const APP_IMAGE_REF = "${APP_IMAGE:?APP_IMAGE is not set; deploy with the OpsCrew workflow}";

/** One file's bind mount, in Compose's long syntax. */
export interface EncryptedFileVolume {
  type: "bind";
  source: string;
  target: string;
  read_only: true;
  /** Docker would make a missing file a folder, and the app would start without it. */
  bind: { create_host_path: false };
}

/** The encrypted files the app reads; none without the setting. */
export function encryptedFilesOf(
  plan: Pick<DeployPlan, "environment">,
): readonly EncryptedFileMount[] {
  return plan.environment?.encryptedFiles ?? [];
}

/** A file's name in its version's set: its path in the container, which no two files share. */
export function nameInSet({ mountPath }: Pick<EncryptedFileMount, "mountPath">): string {
  return mountPath.slice(1);
}

/**
 * The mounts of {@link encryptedFilesOf} for a container of the app's image whose other mounts are
 * `others`, in Compose's short syntax.
 * @throws OpsCrewError `INVALID_INPUT` for a file at, around or inside another mount: it would hide
 * the volume's data, or Docker would leave an empty file in it.
 */
export function encryptedFileVolumes(
  plan: DeployPlan,
  others: readonly string[] = [],
): EncryptedFileVolume[] {
  const files = encryptedFilesOf(plan);
  if (files.length === 0) return [];
  const sqlite = sqliteFolder(plan);
  const kept = filesFolder(plan);
  const folders = [
    ...others.map((mount) => mount.split(":")[1] ?? ""),
    ...(sqlite === undefined ? [] : [sqlite]),
    ...(kept === undefined ? [] : [kept]),
    ...storageVolumeFolders(plan).map(({ folder }) => folder),
  ];
  return files.map((entry) => {
    const { file, mountPath } = entry;
    const volume = folders.find(
      (folder) => isAtOrInside(mountPath, folder) || isAtOrInside(folder, mountPath),
    );
    if (volume !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `environment.encryptedFiles in ${planFilePath(plan)} puts ${file} at ${mountPath} in the app's container, but ${volume} there is a mount that keeps the app's data or OpsCrew's own files.`,
        { hint: `Choose a path for ${file} outside ${volume}, and have the app read it there.` },
      );
    }
    return {
      type: "bind",
      source: `./${ENCRYPTED_FILES_DIR}/${APP_IMAGE_REF}/${nameInSet(entry)}`,
      target: mountPath,
      read_only: true,
      bind: { create_host_path: false },
    };
  });
}
