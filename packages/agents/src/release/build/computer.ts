/**
 * The build of a release on this computer (feature 123, FR-12304): of the commit's files in a folder of
 * their own, for the server's processor, with this computer's Docker.
 */
import { appendFile, mkdir, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import {
  buildTag,
  MIN_MASKED_LENGTH,
  NOT_SCANNED,
  releaseBuild,
  scanArchiveArgs,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import type { Commits } from "../commit";
import { harmless } from "../show";
import { archivedImageIds } from "./archive";
import type { BuildInputs } from "./values";

const HOUR_MS = 60 * 60_000;

/**
 * Replaces each line of the secrets in `line`, as the server does in its build's log: a build can print
 * the secrets it gets, and a value of several lines one at a time.
 */
function maskSecrets(values: readonly string[]): (line: string) => string {
  const hidden = values
    .flatMap((value) => value.split(/\r?\n/))
    .filter((line) => line.length >= MIN_MASKED_LENGTH)
    // A short one within a long one would leave the rest of it.
    .sort((a, b) => b.length - a.length);
  return (line) => hidden.reduce((shown, secret) => shown.replaceAll(secret, "***"), line);
}

/** An image this computer built, saved to be sent. */
export interface BuiltImage {
  /** Every id a Docker can give it; this computer's own is one of them. */
  ids: string[];
  archive: string;
  bytes: number;
}

const NOTHING = "Nothing was sent, and nothing was changed.";

/** The real path of `path` in `folder`; undefined when it is missing or a link leads out of it. */
async function inside(folder: string, path: string): Promise<string | undefined> {
  const top = await realpath(folder);
  const real = await realpath(join(folder, path)).catch(() => undefined);
  return real === top || real?.startsWith(top + sep) === true ? real : undefined;
}

/**
 * Builds the commit of `run` and saves the image in the release's temporary folder. Secret build values are
 * mounts of single steps, so they are in no layer, and reach Docker through its environment only.
 */
export async function buildOnComputer(
  deps: Pick<PhaseDeps, "runner" | "env" | "reporter" | "redactor">,
  plan: DeployPlan,
  commits: Commits,
  run: { id: string; commit: string },
  inputs: BuildInputs,
  options: { platform?: NodeJS.Platform } = {},
): Promise<BuiltImage> {
  const { commit } = run;
  const build = releaseBuild(plan, commit);
  const tag = buildTag(plan, run.id);
  const files = join(commits.temp, "files");
  const links = (await commits.files(commit)).filter(({ mode }) => mode === "120000");
  if ((options.platform ?? process.platform) === "win32" && links.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The commit has symbolic links (${harmless(links[0]?.path ?? "")}), which Windows can't put in the image as they are. ${NOTHING}`,
      { hint: "Build on the server with `--build server`, or release from Linux or macOS." },
    );
  }
  await commits.writeFiles(commit, files);
  const dockerfile = await inside(files, build.dockerfile);
  const context = await inside(files, build.context);
  if (dockerfile === undefined || context === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The commit has no ${dockerfile === undefined ? build.dockerfile : build.context} of its own: it is missing there, or a link out of the repository. ${NOTHING}`,
      { hint: "Commit it, then release again." },
    );
  }
  if (build.seal.length > 0) await appendFile(dockerfile, `\n${build.seal.join("\n")}\n`);

  const mask = maskSecrets(Object.values(inputs.secret));
  const docker = (args: readonly string[], env: Record<string, string> = {}, shown = false) =>
    deps.runner.run("docker", args, {
      env: { ...deps.env, ...env },
      timeoutMs: 6 * HOUR_MS,
      ...(shown
        ? {
            onLine: (line: string) =>
              deps.reporter.info(harmless(deps.redactor.redact(mask(line)))),
          }
        : {}),
    });
  const failed = (what: string, detail: string, hint: string) =>
    new OpsCrewError("COMMAND_FAILED", `${what}${detail === "" ? "" : `: ${detail}`}. ${NOTHING}`, {
      hint,
    });
  const lastLine = (text: string) => harmless(text.trim().split("\n").at(-1) ?? "");

  // Names of OpsCrew's own, so a value called DOCKER_HOST is a value and no setting of Docker.
  const secrets = Object.entries(inputs.secret).map(([name, value], n) => ({
    name,
    variable: `OPSCREW_BUILD_SECRET_${n}`,
    value,
  }));
  deps.reporter.step("Building the image on this computer");
  const built = await docker(
    [
      ...["buildx", "build", "--load", "--pull", "--provenance=false", "--progress=plain"],
      ...["--platform", build.platform, "--file", dockerfile],
      ...Object.entries(inputs.public).flatMap(([name, value]) => [
        "--build-arg",
        `${name}=${value}`,
      ]),
      ...secrets.flatMap(({ name, variable }) => ["--secret", `id=${name},env=${variable}`]),
      ...["--label", build.label, "--tag", tag, context],
    ],
    Object.fromEntries(secrets.map(({ variable, value }) => [variable, value])),
    true,
  );
  if (built.exitCode !== 0) {
    throw failed(
      "The image could not be built on this computer",
      "",
      "The lines above say why. Fix it, commit the fix, then release again.",
    );
  }
  try {
    const inspected = await docker(["image", "inspect", "--format", "{{.Id}}", tag]);
    const id = inspected.stdout.trim();
    const folder = join(commits.temp, "image");
    await mkdir(folder);
    const archive = join(folder, "image.tar");
    const saved = await docker(["save", "--output", archive, tag]);
    if (inspected.exitCode !== 0 || saved.exitCode !== 0) {
      throw failed(
        "This computer's Docker could not save the image",
        lastLine(saved.stderr || inspected.stderr),
        "Check that this computer's disk has room for the image twice, then release again.",
      );
    }
    const ids = await archivedImageIds(archive);
    if (!ids.includes(id)) {
      throw failed(
        "This computer's Docker saved another image than the one it built",
        "",
        "Another program may have used the same name meanwhile. Release again.",
      );
    }
    if (build.scan) {
      deps.reporter.step("Scanning the image for known vulnerabilities");
      const scan = await docker(scanArchiveArgs(folder), {}, true);
      if (scan.exitCode !== 0) {
        deps.reporter.warn(
          "The image scan (Trivy) could not run, so this image was not scanned for known vulnerabilities. The release goes on: the scan only reports.",
        );
      }
    } else deps.reporter.warn(NOT_SCANNED);
    return { ids, archive, bytes: (await stat(archive)).size };
  } finally {
    await docker(["image", "rm", tag]).catch(() => undefined);
  }
}
