/**
 * Feature 083's PHP extension build, for the stage of a PHP runtime's image that the app's build
 * stages and its final stage start from: each extension at its pinned version. Those built from the
 * pinned image's own PHP source ({@link PHP_SOURCE_EXTENSIONS}) take that image's PHP release; a
 * PECL extension ({@link PECL_EXTENSIONS}) is built from its release tarball, which BuildKit checks
 * against the pinned SHA-256 before `install-php-extensions` (pinned too) builds it from that copy.
 */
import {
  IMAGES,
  PECL_EXTENSIONS,
  type PeclExtensionPin,
  PHP_SOURCE_EXTENSIONS,
  type PhpMinor,
  peclTarballUrl,
} from "../pins";

const INSTALLER = "/usr/local/bin/install-php-extensions";
const PECL_DIR = "/tmp/opscrew-pecl";
const SOURCE: ReadonlySet<string> = new Set(PHP_SOURCE_EXTENSIONS);
const PECL: Readonly<Record<string, PeclExtensionPin>> = PECL_EXTENSIONS;

/**
 * The Dockerfile lines that build `extensions` (names as `install-php-extensions` takes them, such
 * as `pdo_mysql` or `redis`) into an image of PHP `minor`, each once; none for no extensions. It
 * refuses a name with no pin, a PECL extension whose pin leaves out `minor`, and one built with its
 * own `configure` flags (Swoole's and OpenSwoole's curl hooks), which only its runtime's image
 * builds. The extensions the official PHP image already has (`mbstring`, `curl`, …) have no pin
 * here: leave them out.
 */
export function phpExtensionLines(minor: PhpMinor, extensions: readonly string[]): string[] {
  const names = [...new Set(extensions)].sort();
  if (names.length === 0) return [];
  const pecl: [string, PeclExtensionPin][] = [];
  const fromSource: string[] = [];
  for (const name of names) {
    const pin = Object.hasOwn(PECL, name) ? PECL[name] : undefined;
    if (pin === undefined) {
      if (!SOURCE.has(name)) {
        throw new Error(
          `OpsCrew has no pinned version of the PHP extension "${name}", so it can't build it into the image. Remove it from app.build.phpExtensions, or ask for its pin on OpsCrew's issue tracker.`,
        );
      }
      fromSource.push(name);
    } else if (!pin.php.includes(minor)) {
      throw new Error(
        `OpsCrew has no verified pin of ${name} for PHP ${minor} (only ${pin.php.join(", ")}): set app.build.phpVersion to one of those, or remove ${name}.`,
      );
    } else if (pin.configure !== undefined) {
      throw new Error(
        `The PHP extension ${name} is built with its own configure flags, only in the "${name === "openswoole" ? "swoole" : name}" runtime's image: choose phpRuntime "swoole", or remove ${name}.`,
      );
    } else {
      pecl.push([name, pin]);
    }
  }
  const lines = [
    `COPY --from=${IMAGES.phpExtensionInstaller.ref} /usr/bin/install-php-extensions ${INSTALLER}`,
  ];
  const steps: string[] = [];
  const builds = [...fromSource];
  for (const [name, { version, sha256 }] of pecl) {
    const tarball = `${PECL_DIR}/${name}.tgz`;
    const dir = `${PECL_DIR}/${name}`;
    lines.push(`ADD --checksum=sha256:${sha256} ${peclTarballUrl(name, version)} ${tarball}`);
    // The tarball holds package.xml beside the <name>-<version> folder of sources; the installer
    // builds a folder that holds both.
    steps.push(
      `mkdir ${dir}`,
      `tar -xzf ${tarball} -C ${dir}`,
      `mv ${dir}/package.xml ${dir}/${name}-${version}/`,
    );
    builds.push(`${dir}/${name}-${version}`);
  }
  steps.push(
    `install-php-extensions ${builds.join(" ")}`,
    pecl.length === 0 ? `rm -f ${INSTALLER}` : `rm -rf ${PECL_DIR} ${INSTALLER}`,
  );
  lines.push(
    ...steps.map(
      (step, i) => `${i === 0 ? "RUN " : "    && "}${step}${i < steps.length - 1 ? " \\" : ""}`,
    ),
  );
  return lines;
}
