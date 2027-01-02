// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { IMAGES } from "../pins";

/** Reports the HIGH and CRITICAL findings; what it finds never fails the command. */
const FLAGS = "--no-progress --severity HIGH,CRITICAL --exit-code 0";

/** The saved image, where the scan's container finds it. */
const SCANNED_FILE = "/scan/image.tar";

/**
 * Trivy over the image `$IMAGE` that this machine's Docker holds, through Docker's socket. With
 * Docker in Docker the path is the one of the daemon's own machine, where that socket is too.
 */
export const SCAN_FROM_DOCKER = `docker run --rm -v /var/run/docker.sock:/var/run/docker.sock ${IMAGES.trivy.ref} image ${FLAGS} "$IMAGE"`;

/**
 * Trivy over `$IMAGE` saved as an archive in `$SCAN_DIR`, for a Docker that mounts nothing but the
 * build's own folder. `memoryMb` is the most the scan's container takes: over it only the scan
 * ends, never the Docker service it shares its memory with.
 */
export function scanFromArchive(memoryMb: number | string): string {
  return `{ mkdir -p "$SCAN_DIR" && docker save -o "$SCAN_DIR/image.tar" "$IMAGE" && chmod -R a+rX "$SCAN_DIR" && docker run --rm --memory ${memoryMb}m -v "$SCAN_DIR:/scan:ro" ${IMAGES.trivy.ref} image ${FLAGS} --input ${SCANNED_FILE}; }`;
}

/**
 * Docker's arguments for the same scan of `image.tar` in `folder`, by the computer that built the
 * image and saved it there to send it: no shell, and no Docker socket for the scanner.
 */
export function scanArchiveArgs(folder: string): string[] {
  const mount = ["-v", `${folder}:/scan:ro`];
  const flags = FLAGS.split(" ");
  return ["run", "--rm", ...mount, IMAGES.trivy.ref, "image", ...flags, "--input", SCANNED_FILE];
}

/** Says that the image has no scan report; `mark` is the Git host's prefix for a warning. */
export function scanWarning(mark: string, couldNot: "pull the image" | "run"): string {
  return `echo "${mark}The image scan (Trivy) could not ${couldNot}, so this build has no scan report. The deploy goes on: the scan only reports."`;
}

/**
 * The report-only scan of `image` (a shell word), which this job just built: `command` is
 * {@link SCAN_FROM_DOCKER} or {@link scanFromArchive}'s. It runs after the registry logout, has no
 * token and never fails the job: a scan that can't run (Trivy's database out of reach) only warns.
 */
export function imageScanLines(image: string, command: string, mark = "Warning: "): string[] {
  return [
    [`IMAGE=${image}`, `if ! ${command}; then`, `  ${scanWarning(mark, "run")}`, "fi"].join("\n"),
  ];
}
