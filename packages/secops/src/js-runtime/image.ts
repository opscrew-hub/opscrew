/**
 * Feature 086's checks of a built JavaScript runtime image (T8606): what the build left in it that
 * the Dockerfile's text doesn't show. The runtime renderers' Docker smoke tests run
 * {@link scanJsImage} on the images they build.
 */
import type { Finding, FindingCategory } from "@opscrew/contracts";
import type { LocalDocker } from "../deep";
import { createFinding, sortFindings } from "../scan/finding";
import { type ImageMetadata, imageListing, imageMetadata } from "../scan/image-layers";

const SOURCE = "opscrew-js-image";

/**
 * Lists the package managers' settings files with a registry token written in them (not one read
 * from a variable), in the app's folder, the root user's home and the system's, and the app's
 * `.env` files (`.env.example` and the like aside). Installed packages' own files are left out.
 */
const LISTING = `
find /app /root /usr/local/etc /etc -xdev -type d \\( -name node_modules -o -name .deno-cache -o -name proc \\) -prune -o -type f \\( -name .npmrc -o -name npmrc -o -name .yarnrc.yml -o -name bunfig.toml -o -name .bunfig.toml \\) -print 2>/dev/null | while read -r file; do
  grep -qE '(_authToken|_auth|npmAuthToken|npmAuthIdent|token|password)"?[[:space:]]*[=:][[:space:]]*"?[^"$[:space:]]|://[^/@"[:space:]]*:[^$/@"[:space:]][^/@"[:space:]]*@' "$file" && echo "token-file $file"
done
find /app -xdev -type d \\( -name node_modules -o -name .deno-cache \\) -prune -o -type f \\( -name .env -o -name '.env.*' \\) ! -name '*example*' ! -name '*sample*' ! -name '*template*' -print 2>/dev/null | sed 's/^/env-file /'
`;

/** A registry token's value in an environment entry. */
const TOKEN_ENV = /^(NPM_TOKEN|NODE_AUTH_TOKEN|YARN_NPM_AUTH_TOKEN|DENO_AUTH_TOKENS)=./;
/** One a build argument recorded with a `RUN` step, or that a step's own command writes. */
const TOKEN_HISTORY =
  /\b(NPM_TOKEN|NODE_AUTH_TOKEN|YARN_NPM_AUTH_TOKEN|DENO_AUTH_TOKENS|_authToken)=["']?[^\s"'$]/;

interface Hit {
  rule: string;
  category: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  /** A path in the image, or where in its metadata; never a value. */
  evidence: string;
}

const toFinding = ({ rule, ...hit }: Hit): Finding =>
  createFinding({
    ...hit,
    ruleId: `js-image/${rule}`,
    severity: "high",
    source: SOURCE,
    rawMatch: `${rule}:${hit.evidence}`,
  });

function imageHits(found: Map<string, string[]>, { env, history }: ImageMetadata): Hit[] {
  const hits: Hit[] = [];
  const names = (entries: readonly string[], pattern: RegExp) => [
    ...new Set(entries.flatMap((entry) => pattern.exec(entry)?.[1] ?? [])),
  ];
  for (const [where, kept] of [
    ["image environment", names(env, TOKEN_ENV)],
    ["image history", names(history, TOKEN_HISTORY)],
  ] as const) {
    for (const name of kept) {
      hits.push({
        rule: "npm-token",
        category: "secret",
        title: `A package registry's token is kept in the ${where}`,
        description: `The ${where} holds a value for ${name}, which anyone who can pull the image can read.`,
        remediation: `Remove ${name} from the Dockerfile's ENV, ARG and RUN lines and mount it in the install step as a build secret (RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN …). Replace the token if the image was ever pushed.`,
        evidence: `${name} in the ${where}`,
      });
    }
  }
  for (const path of found.get("token-file") ?? []) {
    hits.push({
      rule: "npm-token",
      category: "secret",
      title: "A package registry's token is in a file of the image",
      description: `${path} holds a registry's token, and anyone who can pull the image can read it.`,
      remediation:
        "Read the token from the NPM_TOKEN variable in that file and give it to the install step as a build secret. Replace the token if the image was ever pushed.",
      evidence: path,
    });
  }
  for (const path of found.get("env-file") ?? []) {
    hits.push({
      rule: "env-file",
      category: "secret",
      title: "A .env file is in the image",
      description: `${path} is in the image, and anyone who can pull the image can read what it holds.`,
      remediation:
        "Add .env and .env.* to .dockerignore, and give the running app its values as variables. Replace every secret in it if the image was ever pushed.",
      evidence: path,
    });
  }
  const nodeEnv = env.find((entry) => entry.startsWith("NODE_ENV="));
  if (nodeEnv !== "NODE_ENV=production") {
    hits.push({
      rule: "node-env",
      category: "config",
      title: "The image doesn't run the app with NODE_ENV=production",
      description:
        "Many packages then run in development mode: slower, and with error pages that show the app's code.",
      remediation: "Set ENV NODE_ENV=production in the stage the app runs from.",
      evidence: "NODE_ENV in the image environment",
    });
  }
  return hits;
}

/**
 * The findings of the JavaScript runtime image `image` (already built), each `high`: a package
 * registry's token in its environment, history or a settings file (named, never shown), a `.env`
 * file in `/app`, and a `NODE_ENV` other than production. It runs a throwaway container of the
 * image without the network and with at most 1 GB of memory. Throws, saying what to do, when
 * Docker can't run or read the image.
 */
export async function scanJsImage(docker: LocalDocker, image: string): Promise<Finding[]> {
  const found = await imageListing(docker, image, "js-image", LISTING);
  return sortFindings(imageHits(found, await imageMetadata(docker, image)).map(toFinding));
}
