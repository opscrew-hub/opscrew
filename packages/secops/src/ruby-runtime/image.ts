/**
 * Feature 085's checks of a built Ruby runtime image (T8506): what the build left in it that the
 * Dockerfile's text doesn't show. The runtime renderers' Docker smoke tests run
 * {@link scanRubyImage} on the images they build.
 */
import type { Finding, FindingCategory } from "@opscrew/contracts";
import type { LocalDocker } from "../deep";
import { createFinding, sortFindings } from "../scan/finding";
import { type ImageMetadata, imageListing, imageMetadata } from "../scan/image-layers";

const SOURCE = "opscrew-ruby-image";

/** Lists Rails' key files under `/app` (the installed gems' own test keys aside) and compilers. */
const LISTING = `
find /app -xdev -type d \\( -name node_modules -o -name vendor \\) -prune -o -type f \\( -name master.key -o -path '*/config/credentials/*.key' \\) -print 2>/dev/null | sed 's/^/key-file /'
for c in gcc g++ cc c++ clang clang++ make; do
  p=$(command -v "$c" 2>/dev/null) && echo "compiler $p"
done
`;

/** A key's value in an environment entry, and one a build argument recorded with a `RUN` step. */
const KEY_ENV = /^(RAILS_MASTER_KEY|SECRET_KEY_BASE)=./;
const KEY_ARGUMENT = /\|\d+ (?:.* )?(RAILS_MASTER_KEY|SECRET_KEY_BASE)=\S/;
/** `RAILS_MASTER_KEY` written in a step's own command. */
const KEY_COMMAND = /\b(RAILS_MASTER_KEY)=["']?[^\s"'$]/;

interface Hit {
  rule: string;
  category: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  /** A path in the image, or where in its metadata; never a value. */
  evidence: string;
}

function toFinding(hit: Hit): Finding {
  return createFinding({
    ruleId: `ruby-image/${hit.rule}`,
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

function imageHits(found: Map<string, string[]>, { env, history }: ImageMetadata): Hit[] {
  const hits: Hit[] = [];
  const kept = (entries: readonly string[], ...patterns: RegExp[]) => [
    ...new Set(
      entries.flatMap((entry) => patterns.flatMap((pattern) => pattern.exec(entry)?.[1] ?? [])),
    ),
  ];
  for (const [where, names] of [
    ["image environment", kept(env, KEY_ENV)],
    ["image history", kept(history, KEY_ARGUMENT, KEY_COMMAND)],
  ] as const) {
    for (const name of names) {
      hits.push({
        rule: "baked-key",
        category: "secret",
        title: `${name} is kept in the ${where}`,
        description: `The ${where} holds a ${name} value, which anyone who can pull the image can read.`,
        remediation: `Remove ${name} from the Dockerfile and give it only to the running app, as a secret variable. Compile the assets with SECRET_KEY_BASE_DUMMY=1 on that RUN line. Replace the key if the image was ever pushed.`,
        evidence: `${name} in the ${where}`,
      });
    }
  }
  for (const path of found.get("key-file") ?? []) {
    hits.push({
      rule: "key-file",
      category: "secret",
      title: "A Rails key file is in the image",
      description: `${path} is in the image. It decrypts the app's credentials, and anyone who can pull the image can read it.`,
      remediation:
        "Add *.key and **/*.key to .dockerignore, and give the running app RAILS_MASTER_KEY as a secret variable. Replace the key if the image was ever pushed.",
      evidence: path,
    });
  }
  const environment = env.find((entry) => /^(?:RAILS|RACK)_ENV=(?:development|test)$/.test(entry));
  if (environment !== undefined) {
    hits.push({
      rule: "rails-env",
      category: "config",
      title: "The image runs the app in a development environment",
      description: `The image sets ${environment}. Development pages show the app's source and settings to anyone who causes an error.`,
      remediation: "Set RAILS_ENV=production and RACK_ENV=production in the Dockerfile.",
      evidence: environment,
    });
  }
  const compilers = found.get("compiler") ?? [];
  if (compilers.length > 0) {
    hits.push({
      rule: "compilers",
      category: "config",
      title: "Compilers are left in the image",
      description: `The image has ${compilers.join(", ")}. Compilers are needed only to build the gems; in the image that runs, they let an attacker who gets in build their own tools.`,
      remediation:
        "Install the gems in a separate build stage and copy /usr/local/bundle and the app from it into a slim final stage.",
      evidence: compilers.join(", "),
    });
  }
  return hits;
}

/**
 * The findings of the Ruby runtime image `image` (already built), each `high`: a Rails key
 * (`RAILS_MASTER_KEY`, `SECRET_KEY_BASE`) in its environment or history (named, never shown), a
 * key file in `/app` (`config/master.key`), a development or test environment, and compilers. It
 * runs a throwaway container of the image without the network and with at most 1 GB of memory.
 * Throws, saying what to do, when Docker can't run or read the image.
 */
export async function scanRubyImage(docker: LocalDocker, image: string): Promise<Finding[]> {
  const found = await imageListing(docker, image, "ruby-image", LISTING);
  return sortFindings(imageHits(found, await imageMetadata(docker, image)).map(toFinding));
}
