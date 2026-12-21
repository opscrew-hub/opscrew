/**
 * Feature 087's image-layer checks of a built Elixir / Phoenix Mix Release image (T8705):
 * inspects the image filesystem, environment, and layer history for artifacts the Dockerfile's
 * text alone cannot prove absent (`releases/COOKIE`, baked `SECRET_KEY_BASE` / `RELEASE_COOKIE`,
 * enabled Erlang distribution or exposed EPMD, and leftover build tools/compilers).
 */
import type { Finding, FindingCategory } from "@opscrew/contracts";
import type { LocalDocker } from "../deep";
import { lastLine, runLocalContainer } from "../deep/shared";
import { createFinding, sortFindings } from "../scan/finding";

const SOURCE = "opscrew-elixir-image";
const DONE = "opscrew-probe-done";
const TIMEOUT_MS = 120_000;
const MEMORY = "--memory=1g";

const SECRET_KEY_BASE_SET = /\bSECRET_KEY_BASE=(?!\s|$|""|''|\$)/;
const RELEASE_COOKIE_SET = /\bRELEASE_COOKIE=(?!\s|$|""|''|\$)/;

const isLoopback = (host: string) =>
  /^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i.test(host.trim());

const isWildcardAddress = (host: string) => /^(?:0\.0\.0\.0|::|\[::\]|\*)$/.test(host.trim());

/** Options for {@link scanElixirImage}. */
export interface ScanElixirImageOptions {
  /** True when Erlang distribution clustering was explicitly opted in (default `false`). */
  clustering?: boolean;
}

/**
 * Lists, one `<kind> <value>` line each, what the checks look for inside the built image:
 * any `COOKIE` file anywhere in the rootfs, and leftover Elixir/C build tools in the runtime stage.
 */
const LISTING = `
find / -xdev \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o -type f -name COOKIE -print 2>/dev/null | sed 's/^/cookie /'
for f in /app/releases/*/env.sh; do
  [ -f "$f" ] && grep -Eq '^[[:space:]]*(export[[:space:]]+)?RELEASE_DISTRIBUTION=["'"'"']?none["'"'"']?([[:space:]]*(#.*)?)?$' "$f" && echo "env-sh-dist-none $f"
done
for c in mix elixirc gcc g++ cc c++ clang clang++ make autoconf; do
  p=$(command -v "$c" 2>/dev/null) && echo "build-tool $p"
done
echo ${DONE}
`;

interface Hit {
  rule: string;
  category: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  /** Non-secret path or metadata location (never a secret value). */
  evidence: string;
}

function toFinding(hit: Hit): Finding {
  return createFinding({
    ruleId: `elixir-image/${hit.rule}`,
    title: hit.title,
    severity: "high",
    category: hit.category,
    evidence: hit.evidence,
    description: hit.description,
    remediation: hit.remediation,
    source: SOURCE,
    rawMatch: `${hit.rule}:${hit.evidence}`,
  });
}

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

interface ImageMetadata {
  env: string[];
  history: string[];
}

function deletesCookieInCommand(command: string): boolean {
  return (
    /\brm\b[^;|&]*\bCOOKIE\b/.test(command) ||
    /\bfind\b[^;|&]*-name\s+["']?COOKIE["']?[^;|&]*(?:-delete|-exec\s+rm\b)/.test(command) ||
    /\bunlink\b[^;|&]*\bCOOKIE\b/.test(command)
  );
}

function parseEnvMap(entries: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    map.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return map;
}

function imageHits(
  found: Map<string, string[]>,
  metadata: ImageMetadata,
  options: ScanElixirImageOptions,
): Hit[] {
  const hits: Hit[] = [];
  const clustering = options.clustering === true;

  // 1. releases/COOKIE or any COOKIE file present in the final image filesystem
  for (const cookiePath of found.get("cookie") ?? []) {
    hits.push({
      rule: "cookie-in-image",
      category: "secret",
      title: "Erlang distribution COOKIE file is present in the image",
      description: `${cookiePath} exists in the built image. mix release generates a static cookie by default; shipping it inside the image lets anyone who pulls the image connect to the BEAM node if distribution is enabled.`,
      remediation:
        "Delete releases/COOKIE in the build stage right after `mix release` (`rm -f _build/prod/rel/<app>/releases/COOKIE && find _build/prod/rel -name COOKIE -delete`) and copy only the cleaned release into the runtime stage.",
      evidence: cookiePath,
    });
  }

  // 2. Single-stage image history ran `mix release` without removing COOKIE in the same layer
  if (
    metadata.history.some((line) => /\bmix\s+release\b/.test(line) && !deletesCookieInCommand(line))
  ) {
    hits.push({
      rule: "cookie-in-history",
      category: "secret",
      title: "mix release ran in an image layer without deleting releases/COOKIE in the same step",
      description:
        "An image layer in `docker history` ran `mix release` without deleting `releases/COOKIE` in the same RUN step, leaving the generated cookie readable inside that layer even if a later layer deleted it.",
      remediation:
        "Use a multi-stage Dockerfile and delete `releases/COOKIE` in the same RUN step as `mix release` before copying the release into the final runtime stage.",
      evidence: "image history",
    });
  }

  // 3. Baked SECRET_KEY_BASE or RELEASE_COOKIE in image env or history (never show values!)
  for (const [where, entries] of [
    ["image environment", metadata.env],
    ["image history", metadata.history],
  ] as const) {
    if (entries.some((entry) => SECRET_KEY_BASE_SET.test(entry))) {
      hits.push({
        rule: "baked-secret-key-base",
        category: "secret",
        title: `SECRET_KEY_BASE is kept in the ${where}`,
        description: `The ${where} contains a SECRET_KEY_BASE value, which anyone who pulls the image can read to forge Phoenix session cookies and signed tokens.`,
        remediation:
          "Remove SECRET_KEY_BASE from the Dockerfile's ARG/ENV instructions and supply it only at runtime through OpsCrew's secret store. Rotate the exposed secret.",
        evidence: where,
      });
    }
    if (entries.some((entry) => RELEASE_COOKIE_SET.test(entry))) {
      hits.push({
        rule: "baked-release-cookie",
        category: "secret",
        title: `RELEASE_COOKIE is kept in the ${where}`,
        description: `The ${where} contains a RELEASE_COOKIE value, which anyone who pulls the image can read to connect to clustered BEAM nodes.`,
        remediation:
          "Remove RELEASE_COOKIE from the Dockerfile's ARG/ENV instructions. Keep RELEASE_DISTRIBUTION=none by default or inject RELEASE_COOKIE only at runtime from OpsCrew's secret store.",
        evidence: where,
      });
    }
  }

  // 4. RELEASE_DISTRIBUTION & ERL_EPMD_ADDRESS in image Env (or releases/*/env.sh) + EXPOSE 4369 in history
  const envMap = parseEnvMap(metadata.env);
  const dist = envMap.get("RELEASE_DISTRIBUTION")?.trim().toLowerCase();
  const envShDistNone = (found.get("env-sh-dist-none") ?? []).length > 0;
  const distDisabled = dist === "none" || (dist === undefined && envShDistNone);
  if (!clustering && !distDisabled) {
    hits.push({
      rule: "erlang-distribution",
      category: "exposure",
      title:
        dist === undefined
          ? "RELEASE_DISTRIBUTION is not set to none in the image"
          : "Erlang distribution is enabled in the image without clustering opt-in",
      description:
        "Mix Releases enable Erlang distribution (`sname`) by default unless RELEASE_DISTRIBUTION=none is set (in image ENV or releases/*/env.sh). Leaving distribution enabled opens a BEAM distribution listener.",
      remediation:
        'Set ENV RELEASE_DISTRIBUTION="none" in the runtime stage (or export RELEASE_DISTRIBUTION=none in rel/env.sh.eex).',
      evidence: "image environment",
    });
  }

  const epmd = envMap.get("ERL_EPMD_ADDRESS")?.trim();
  if (
    epmd !== undefined &&
    epmd !== "" &&
    (isWildcardAddress(epmd) || (!clustering && !isLoopback(epmd)))
  ) {
    hits.push({
      rule: "epmd-exposed",
      category: "exposure",
      title: "ERL_EPMD_ADDRESS exposes EPMD beyond loopback",
      description:
        "The image environment sets ERL_EPMD_ADDRESS to a wildcard or non-loopback address, exposing EPMD outside the container.",
      remediation: 'Set ENV ERL_EPMD_ADDRESS="127.0.0.1" in the runtime stage.',
      evidence: "image environment",
    });
  }

  if (metadata.history.some((line) => /\bEXPOSE\b.*\b4369\b/.test(line))) {
    hits.push({
      rule: "epmd-exposed",
      category: "exposure",
      title: "Image exposes EPMD port 4369",
      description:
        "The image history exposes TCP port 4369 (EPMD). EPMD must never be exposed outside the container.",
      remediation: "Remove 4369 from EXPOSE in the Dockerfile.",
      evidence: "image history",
    });
  }

  // 5. Leftover build tools / compilers in the final runtime stage
  const buildTools = found.get("build-tool") ?? [];
  if (buildTools.length > 0) {
    hits.push({
      rule: "build-tools",
      category: "config",
      title: "Elixir build tools or compilers are left in the runtime image",
      description: `The final runtime stage contains ${buildTools.join(", ")}. Mix, compilers, and build toolchains belong only in the build stage of a multi-stage Mix Release Dockerfile.`,
      remediation:
        "Copy only `_build/prod/rel/<app>` from the build stage into a slim Debian runtime image (`debian:bookworm-slim`) with minimal shared libraries.",
      evidence: buildTools.join(", "),
    });
  }

  return hits;
}

/**
 * Inspects a built Elixir / Phoenix Mix Release image (`image`) for image-layer security issues:
 * `releases/COOKIE` files in the image or uncleaned `mix release` layers, baked `SECRET_KEY_BASE`
 * or `RELEASE_COOKIE` in image environment/history (named, never shown), enabled Erlang
 * distribution without opt-in clustering, exposed EPMD (`ERL_EPMD_ADDRESS` / port 4369), and
 * leftover Mix/C build tools in the runtime stage. Runs throwaway containers without network
 * access and with a 1 GB memory limit. Every finding is `high`.
 */
export async function scanElixirImage(
  docker: LocalDocker,
  image: string,
  options: ScanElixirImageOptions = {},
): Promise<Finding[]> {
  const listing = await runLocalContainer(
    docker,
    "elixir-image",
    ["--network=none", MEMORY, "--user=0", "--entrypoint=/bin/sh", image, "-c", LISTING],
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
  const metadata = await imageMetadata(docker, image);
  return sortFindings(imageHits(found, metadata, options).map(toFinding));
}

async function imageMetadata(docker: LocalDocker, image: string): Promise<ImageMetadata> {
  const read = async (what: string, args: string[]) => {
    const result = await docker.run(args, { timeoutMs: TIMEOUT_MS });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(
        `OpsCrew couldn't read the ${what} of the image ${image} (${lastLine(result)}). Build it and check that Docker runs (docker image inspect ${image}), then run the check again.`,
      );
    }
    return result.stdout;
  };
  const inspected = await read("environment", [
    "image",
    "inspect",
    "--format",
    "{{json .Config.Env}}",
    image,
  ]);
  let env: unknown;
  try {
    env = JSON.parse(inspected.trim() || "null");
  } catch {
    throw new Error(
      `OpsCrew couldn't read the environment of the image ${image}: docker image inspect didn't answer with JSON. Check that the docker command is Docker's own, then run the check again.`,
    );
  }
  const history = await read("history", [
    "history",
    "--no-trunc",
    "--format",
    "{{.CreatedBy}}",
    image,
  ]);
  return {
    env: Array.isArray(env) ? env.map(String) : [],
    history: history.split(/\r?\n/),
  };
}
