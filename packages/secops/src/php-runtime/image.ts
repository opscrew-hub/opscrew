/**
 * Feature 083's image-layer checks of a built PHP runtime image (T8304h): what the build left in
 * it that the Dockerfile's text doesn't show. Every runtime renderer's Docker smoke test runs
 * {@link scanPhpImage} on the image it built.
 */
import type { CommandResult, Finding, FindingCategory } from "@opscrew/contracts";
import type { PhpRuntime } from "@opscrew/plan-schema";
import type { LocalDocker } from "../deep";
import { lastLine, runLocalContainer } from "../deep/shared";
import { createFinding, sortFindings } from "../scan/finding";

const SOURCE = "opscrew-php-image";
const DONE = "opscrew-probe-done";
const TIMEOUT_MS = 120_000;

/**
 * Lists, one `<kind> <value>` line each, what the checks look for, then {@link DONE}: a cached
 * Laravel configuration, `auth.json` files, the `frankenphp` binary (with `getcap`'s view of it
 * when the image has `getcap`), PHP-FPM's `listen` lines and compilers. POSIX `sh`, so it runs on
 * busybox too.
 */
const LISTING = `
[ -e /app/bootstrap/cache/config.php ] && echo "baked-config /app/bootstrap/cache/config.php"
find / -xdev \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o -type f -name auth.json -print 2>/dev/null | sed 's/^/auth-json /'
if f=$(command -v frankenphp 2>/dev/null); then
  echo "frankenphp $f"
  if command -v getcap >/dev/null 2>&1; then getcap "$f" 2>/dev/null | sed 's/^/frankenphp-caps /'; fi
fi
for c in /usr/local/etc/php-fpm.conf /usr/local/etc/php-fpm.d/*.conf; do
  [ -f "$c" ] && grep -n -E '^[[:space:]]*listen[[:space:]]*=' "$c" | sed "s|^|fpm-listen $c:|"
done
for c in gcc g++ cc c++ clang clang++ make autoconf; do
  p=$(command -v "$c" 2>/dev/null) && echo "compiler $p"
done
echo ${DONE}
`;

interface Hit {
  rule: string;
  category: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  /** Where in the image: a path, or `path:line`. */
  evidence: string;
}

function toFinding(hit: Hit): Finding {
  return createFinding({
    ruleId: `php-image/${hit.rule}`,
    title: hit.title,
    severity: "high",
    category: hit.category,
    evidence: hit.evidence,
    description: hit.description,
    remediation: hit.remediation,
    source: SOURCE,
    rawMatch: hit.evidence,
  });
}

/** The listing's values by kind. */
function parseListing(stdout: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const line of stdout.split(/\r?\n/)) {
    const space = line.indexOf(" ");
    if (space === -1) continue;
    const kind = line.slice(0, space);
    found.set(kind, [...(found.get(kind) ?? []), line.slice(space + 1)]);
  }
  return found;
}

function capabilityHit(binary: string, why: string): Hit {
  return {
    rule: "frankenphp-capability",
    category: "config",
    title: "frankenphp can't start with every capability dropped",
    description: `${why}. OpsCrew runs the app's container as user 10001 with every capability dropped and no-new-privileges, where the kernel refuses to start a binary that carries a file capability, so the deploy would fail its health check.`,
    remediation: `Drop the capability in the Dockerfile's final stage: RUN setcap -r ${binary} (or copy the binary over itself), and serve on port 8080.`,
    evidence: binary,
  };
}

/** The findings of a listing (and frankenphp's start, when the image has it) for `runtime`. */
function imageHits(
  found: Map<string, string[]>,
  start: { binary: string; result: CommandResult } | undefined,
  runtime: PhpRuntime,
): Hit[] {
  const hits: Hit[] = [];
  for (const path of found.get("baked-config") ?? []) {
    hits.push({
      rule: "baked-config",
      category: "secret",
      title: "The image holds a cached Laravel configuration",
      description: `${path} is in the image: config:cache (or optimize) ran during the build, which writes the build's environment values, secrets included, into the image and makes the app ignore the environment it gets when it starts.`,
      remediation:
        "Don't run php artisan config:cache or optimize in the Dockerfile, and keep bootstrap/cache/config.php out of the image (add it to .dockerignore); OpsCrew's entrypoint caches the configuration in /tmp/laravel when the container starts.",
      evidence: path,
    });
  }
  for (const path of found.get("auth-json") ?? []) {
    if (/\/(?:vendor|node_modules)\//.test(path)) continue;
    hits.push({
      rule: "auth-json",
      category: "secret",
      title: "A Composer auth.json is left in the image",
      description: `${path} is in the image. A Composer auth.json holds the credentials of private package registries, which anyone who pulls the image can then read.`,
      remediation:
        "Give Composer its credentials only during the install, as a BuildKit secret (RUN --mount=type=secret,id=composer_auth,env=COMPOSER_AUTH composer install …), never with COPY, and add auth.json to .dockerignore.",
      evidence: path,
    });
  }
  const binary = start?.binary;
  if (binary !== undefined) {
    const caps = (found.get("frankenphp-caps") ?? []).find((line) => /cap_/i.test(line));
    if (caps !== undefined) {
      hits.push(capabilityHit(binary, `getcap shows ${caps.trim()}`));
    } else if (start !== undefined && start.result.exitCode !== 0) {
      hits.push(
        capabilityHit(
          binary,
          `frankenphp version failed as user 10001 with every capability dropped (${lastLine(start.result)})`,
        ),
      );
    }
  }
  for (const entry of found.get("fpm-listen") ?? []) {
    const match = /^(.+?):(\d+):\s*listen\s*=\s*(.*?)\s*$/.exec(entry);
    if (match === null) continue;
    const [, file, line, value] = match as unknown as [string, string, string, string];
    if (value.replace(/^["']|["']$/g, "").startsWith("/")) continue;
    const zzDocker = file.endsWith("/zz-docker.conf");
    hits.push({
      rule: "fpm-tcp-listen",
      category: "exposure",
      title: "PHP-FPM listens on a TCP port",
      description: `${file} line ${line} sets listen = ${value}${zzDocker ? ", the php image's own zz-docker.conf, which survived the build" : ""}. PHP-FPM then takes requests over the network, where anything that reaches the port can run the app's PHP files, instead of only from nginx through its socket.`,
      remediation: zzDocker
        ? "Delete /usr/local/etc/php-fpm.d/zz-docker.conf in the Dockerfile (RUN rm /usr/local/etc/php-fpm.d/zz-docker.conf), so the pool listens only on /tmp/php-fpm.sock."
        : `Set listen = /tmp/php-fpm.sock in ${file}.`,
      evidence: `${file}:${line}`,
    });
  }
  const compilers = found.get("compiler") ?? [];
  if (runtime === "swoole" && compilers.length > 0) {
    hits.push({
      rule: "compilers",
      category: "config",
      title: "Compilers are left in the Swoole image",
      description: `The image's final stage has ${compilers.join(", ")}. The compilers Swoole's extension is built with belong in a build stage; in the image that runs, they let an attacker who gets in build their own tools.`,
      remediation:
        "Compile the extension in a separate build stage and copy only its .so file and ini into the final stage, with just the shared libraries it needs.",
      evidence: compilers.join(", "),
    });
  }
  return hits;
}

/**
 * The image-layer findings of the PHP runtime image `image` (already built), for `runtime`: a
 * cached Laravel configuration (`/app/bootstrap/cache/config.php`), Composer `auth.json` files
 * outside `vendor/` and `node_modules/`, a file capability on `frankenphp` (by `getcap`, and by
 * starting it as uid 10001 with every capability dropped), PHP-FPM pools listening on TCP (the php
 * image's `zz-docker.conf` `listen = 9000`), and, for `swoole`, compilers in the final stage. It
 * runs throwaway containers of the image without the network; every finding is `high`. Throws,
 * saying what to do, when Docker can't run the image.
 */
export async function scanPhpImage(
  docker: LocalDocker,
  image: string,
  runtime: PhpRuntime,
): Promise<Finding[]> {
  const listing = await runLocalContainer(
    docker,
    "php-image",
    ["--network=none", "--user=0", "--entrypoint=/bin/sh", image, "-c", LISTING],
    TIMEOUT_MS,
  );
  if (listing.exitCode !== 0 || listing.timedOut) {
    throw new Error(
      `OpsCrew couldn't look inside the image ${image} (${lastLine(listing)}). Build it and check that Docker runs (docker image inspect ${image}), then run the check again.`,
    );
  }
  if (!listing.stdout.split(/\r?\n/).includes(DONE)) {
    throw new Error(
      `OpsCrew's look inside the image ${image} stopped before it finished (${lastLine(listing)}); the image needs /bin/sh. Run the check again, and if it stops again, run the image's shell by hand to see why.`,
    );
  }
  const found = parseListing(listing.stdout);
  const binary = found.get("frankenphp")?.[0];
  const start =
    binary === undefined
      ? undefined
      : {
          binary,
          result: await runLocalContainer(
            docker,
            "php-image",
            [
              "--network=none",
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--user=10001:10001",
              `--entrypoint=${binary}`,
              image,
              "version",
            ],
            TIMEOUT_MS,
          ),
        };
  return sortFindings(imageHits(found, start, runtime).map(toFinding));
}
