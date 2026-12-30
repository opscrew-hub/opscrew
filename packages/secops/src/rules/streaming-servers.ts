/**
 * Radio streaming servers a Dockerfile builds `FROM`, or a plan runs as a companion:
 * - SHOUTcast on an ARM64 server. Its documentation lists Linux for 32-bit and 64-bit PCs, and its
 *   only ARM build is a 32-bit one for the Raspberry Pi (`docs/Getting_Started.html`, section 2.1,
 *   in https://download.nullsoft.com/shoutcast/tools/sc_serv2_linux_x64-latest.tar.gz, and the
 *   builds beside it).
 * - Icecast 2.4.x, whose support ends on 2026-12-31
 *   (https://icecast.org/news/end-of-support-2_4_4/). Icecast-KH, another project whose versions
 *   also start with 2.4.0 (`2.4.0-kh22`), isn't meant.
 */
import type { Finding, ScanContext } from "@opscrew/contracts";
import {
  companionImageRef,
  companionsOf,
  type DeployPlan,
  parseArtifact,
  targetArch,
} from "@opscrew/plan-schema";
import { createFinding, type FindingInput } from "../scan/finding";

/** Every environment's plan of every app of the repository. */
const PLAN_FILE = /^opscrew\/(?:apps\/[^/]+\/)?(?:environments\/[^/]+\/)?plan\.yaml$/;

/** An image's own name for one of the servers: `shoutcast`, `docker-icecast`, `icecast2-alpine`. */
const SHOUTCAST = /^(?:docker-)?(?:shoutcast2?|sc[-_]serv2?)(?:-(?:alpine|debian|docker|server))?$/;
const ICECAST = /^(?:docker-)?icecast2?(?:-(?:alpine|debian|docker|server))?$/;
/** At the start of the tag, or after a word: `2.4.4`, `v2.4`, `debian-2.4.4`. */
const ICECAST_2_4 = /(?:^|[-_])v?2\.4(?!\d)/;
const ICECAST_KH = /(?:^|[-_.])kh(?![a-z])/;

/** The last part of an image's name and its tag, in lower case, without its digest. */
function imageName(image: string): { name: string; tag: string } {
  const [reference = ""] = image.toLowerCase().split("@");
  const [name = "", tag = ""] = reference.slice(reference.lastIndexOf("/") + 1).split(":");
  return { name, tag };
}

/** A plan of the repository, by its file. */
interface PlanInRepository {
  file: string;
  plan: DeployPlan;
}

/** The repository's plans that can be read. */
export async function plansOf(context: ScanContext): Promise<PlanInRepository[]> {
  const plans: PlanInRepository[] = [];
  for (const file of context.files.filter((path) => PLAN_FILE.test(path))) {
    try {
      plans.push({ file, plan: parseArtifact("plan", await context.readFile(file), file) });
    } catch {
      // An invalid plan names no processor or companion; the commands that use it say what is wrong.
    }
  }
  return plans;
}

/** The Dockerfiles that one of `plans` builds for ARM64, each with the first such plan's file. */
export function arm64Dockerfiles(plans: readonly PlanInRepository[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const { file, plan } of plans) {
    const dockerfile = plan.app.dockerfile.replace(/^\.\//, "");
    if (targetArch(plan.target) === "arm64" && !found.has(dockerfile)) found.set(dockerfile, file);
  }
  return found;
}

/** The findings for the images of the companions that `plans` run. */
export function companionServerFindings(plans: readonly PlanInRepository[]): Finding[] {
  return plans.flatMap(({ file, plan }) =>
    companionsOf(plan).flatMap((companion) => {
      const image = companionImageRef(companion.image);
      return streamingServerFindings(
        { file, image, evidence: `companion ${companion.name}: ${image}` },
        targetArch(plan.target) === "arm64" ? file : undefined,
      );
    }),
  );
}

/**
 * The findings for `image`, which `file` names (a Dockerfile's `FROM` at `line`, or a plan's
 * companion). `arm64Plan` is the plan that runs it on an ARM64 server, when one does.
 */
export function streamingServerFindings(
  { file, line, image, evidence }: { file: string; line?: number; image: string; evidence: string },
  arm64Plan: string | undefined,
): Finding[] {
  const { name, tag } = imageName(image);
  const finding = (input: Pick<FindingInput, "ruleId" | "title" | "description" | "remediation">) =>
    createFinding({
      ...input,
      severity: "medium",
      category: "config",
      source: "opscrew-config",
      file,
      ...(line === undefined ? {} : { line }),
      evidence,
      rawMatch: evidence,
    });
  if (arm64Plan !== undefined && SHOUTCAST.test(name)) {
    return [
      finding({
        ruleId: "config/dockerfile-shoutcast-arm64",
        title: "SHOUTcast has no ARM64 version",
        description: `"${image}" is SHOUTcast, and ${arm64Plan} deploys it to an ARM64 server. SHOUTcast publishes its Linux server for 32-bit and 64-bit PCs, and for ARM only a 32-bit version for the Raspberry Pi, so don't expect it to start there.`,
        remediation: `Choose a server with an x86 processor (amd64) for ${arm64Plan}, or stream with Icecast 2.5 instead.`,
      }),
    ];
  }
  if (ICECAST.test(name) && ICECAST_2_4.test(tag) && !ICECAST_KH.test(tag)) {
    return [
      finding({
        ruleId: "config/dockerfile-icecast-2-4",
        title: "Icecast 2.4 is at its end of support",
        description: `"${image}" is Icecast 2.4. The Icecast project supports 2.4.4, the last 2.4 version, only until 2026-12-31. A security hole found after that stays open.`,
        remediation:
          "Move to an image of Icecast 2.5, which reads a 2.4 configuration file, and check the stream before you deploy it.",
      }),
    ];
  }
  return [];
}
