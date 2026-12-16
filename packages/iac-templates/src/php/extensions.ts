/**
 * Feature 083's PHP extension build, for the stage of a PHP runtime's image that the app's build
 * stages and its final stage start from: each extension at its pinned version. Those built from the
 * pinned image's own PHP source ({@link PHP_SOURCE_EXTENSIONS}) take that image's PHP release; a
 * PECL extension ({@link PECL_EXTENSIONS}) is built from its release tarball, which BuildKit checks
 * against the pinned SHA-256 before `install-php-extensions` (pinned too) builds it from that copy.
 * The modules the pinned image already loads ({@link PHP_IMAGE_EXTENSIONS}) need no build.
 */
import {
  IMAGES,
  PECL_EXTENSIONS,
  type PeclExtensionPin,
  PHP_SOURCE_EXTENSIONS,
  type PhpMinor,
  peclTarballUrl,
} from "../pins";
import { runLines } from "./dockerfile";

const INSTALLER = "/usr/local/bin/install-php-extensions";
const PECL_DIR = "/tmp/opscrew-pecl";
const SOURCE: ReadonlySet<string> = new Set(PHP_SOURCE_EXTENSIONS);
const PECL: Readonly<Record<string, PeclExtensionPin>> = PECL_EXTENSIONS;

/** The modules every pinned official PHP image loads, by their `php -m` names in lower case. */
const IMAGE_MODULES = [
  "core",
  "ctype",
  "curl",
  "date",
  "dom",
  "fileinfo",
  "filter",
  "hash",
  "iconv",
  "json",
  "libxml",
  "mbstring",
  "mysqlnd",
  "opcache",
  "openssl",
  "pcre",
  "pdo",
  "pdo_sqlite",
  "phar",
  "posix",
  "random",
  "readline",
  "reflection",
  "session",
  "simplexml",
  "sodium",
  "spl",
  "sqlite3",
  "standard",
  "tokenizer",
  "xml",
  "xmlreader",
  "xmlwriter",
  "zlib",
];

/**
 * The modules the pinned PHP images of each PHP minor already load: on Alpine both
 * `php:<minor>-fpm-alpine` (`PHP_RUNTIME_IMAGES[minor].fpmAlpine`, the php-fpm runtime's) and
 * `php:<minor>-cli-alpine` (`.cliAlpine`, the swoole runtime's), and on Debian FrankenPHP's
 * (`.frankenphp`, the frankenphp-octane runtime's), as `php -m` lists them in lower case
 * (`Zend OPcache` as `opcache`), read from each pinned digest on 2026-12-16. The php-fpm, swoole
 * and frankenphp-octane smoke tests check each list against their pinned images, so a pin that
 * drops a module fails them.
 */
export const PHP_IMAGE_EXTENSIONS: Readonly<Record<PhpMinor, ReadonlySet<string>>> = {
  "8.2": new Set(IMAGE_MODULES),
  "8.3": new Set(IMAGE_MODULES),
  "8.4": new Set(IMAGE_MODULES),
  "8.5": new Set([...IMAGE_MODULES, "lexbor", "uri"]),
};

/**
 * Why OpsCrew can't build the PHP extension `name` (as `install-php-extensions` names it) into an
 * image of PHP `minor`, in a plain sentence that says what to do; undefined when it can: the image
 * already loads it ({@link PHP_IMAGE_EXTENSIONS}), it is built from the image's PHP source
 * ({@link PHP_SOURCE_EXTENSIONS}), or its PECL pin ({@link PECL_EXTENSIONS}) covers `minor` and
 * needs no `configure` flags of its own (Swoole's and OpenSwoole's curl hooks, which only their
 * runtime's image builds).
 */
export function phpExtensionProblem(minor: PhpMinor, name: string): string | undefined {
  if (PHP_IMAGE_EXTENSIONS[minor].has(name) || SOURCE.has(name)) return undefined;
  const pin = Object.hasOwn(PECL, name) ? PECL[name] : undefined;
  if (pin === undefined) {
    return `OpsCrew has no pinned version of the PHP extension "${name}", and PHP ${minor}'s image doesn't load it, so OpsCrew can't build it into the image. Check its name (as install-php-extensions names it, such as pdo_mysql), remove it from app.build.phpExtensions, or ask for its pin on OpsCrew's issue tracker.`;
  }
  if (!pin.php.includes(minor)) {
    return `OpsCrew has no verified pin of ${name} for PHP ${minor} (only ${pin.php.join(", ")}): set app.build.phpVersion to one of those, or remove ${name}.`;
  }
  if (pin.configure !== undefined) {
    return `The PHP extension ${name} is built with its own configure flags, only in the "${name === "openswoole" ? "swoole" : name}" runtime's image: choose phpRuntime "swoole", or remove ${name}.`;
  }
  return undefined;
}

/**
 * The Dockerfile lines that build `extensions` (names as `install-php-extensions` takes them, such
 * as `pdo_mysql` or `redis`) into an image of PHP `minor`, each once; none when the image already
 * loads them all. The modules the image already loads ({@link PHP_IMAGE_EXTENSIONS}: `mbstring`,
 * `dom`, `opcache`, …) are left out. It refuses, with {@link phpExtensionProblem}'s sentence, any
 * other name with no pin, a PECL extension whose pin leaves out `minor`, and one built with its own
 * `configure` flags.
 */
export function phpExtensionLines(minor: PhpMinor, extensions: readonly string[]): string[] {
  const loaded = PHP_IMAGE_EXTENSIONS[minor];
  const names = [...new Set(extensions)].filter((name) => !loaded.has(name)).sort();
  if (names.length === 0) return [];
  const pecl: [string, PeclExtensionPin][] = [];
  const fromSource: string[] = [];
  for (const name of names) {
    const problem = phpExtensionProblem(minor, name);
    if (problem !== undefined) throw new Error(problem);
    const pin = Object.hasOwn(PECL, name) ? PECL[name] : undefined;
    if (pin === undefined) fromSource.push(name);
    else pecl.push([name, pin]);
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
  lines.push(...runLines(steps));
  return lines;
}
