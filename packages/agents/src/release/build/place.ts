/**
 * Where a release builds its image (feature 123, FR-12304): on the server when enough memory and disk
 * are free there, else on this computer with its Docker.
 */
import { OpsCrewError } from "@opscrew/core";
import {
  BUILD_DISK_MB,
  BUILD_MEMORY_MB,
  BUILD_RESERVE_MB,
  MIN_BUILD_MEMORY_MB,
  releaseBuild,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import { dockerInfo } from "../../localhost/docker";
import type { ReleaseFacts } from "../server";

/** The free disk the server needs for an image another computer built, before its size is known. */
export const IMAGE_DISK_MB = 2048;

/** What the user asked for: `--build` and `--build-memory`. */
export interface BuildChoice {
  place?: "server" | "computer";
  memoryMb?: number;
}

/** Where the image is built, as the approval binds and says it. */
export type BuildPlace = { why: string } & (
  | { place: "server"; memoryMb: number }
  | { place: "computer"; slow?: string }
);

const NOTHING = "Nothing was built, and nothing was changed.";

const refuse = (message: string, hint: string) =>
  new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING}`, { hint });

/** @throws OpsCrewError `INVALID_INPUT` for a choice that can't be. */
export function checkBuildChoice({ place, memoryMb }: BuildChoice): void {
  if (memoryMb === undefined) return;
  if (!Number.isSafeInteger(memoryMb) || memoryMb < MIN_BUILD_MEMORY_MB) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--build-memory takes a whole number of megabytes, at least ${MIN_BUILD_MEMORY_MB}. ${NOTHING}`,
      { hint: `For example \`--build-memory ${BUILD_MEMORY_MB * 2}\`.` },
    );
  }
  if (place === "computer") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--build-memory limits a build on the server, and --build computer builds on this one. ${NOTHING}`,
      { hint: "Use one of the two." },
    );
  }
}

/** Docker's names of the CPUs OpsCrew's servers have. */
const ARCHITECTURES: Readonly<Record<string, string>> = { x86_64: "amd64", aarch64: "arm64" };

/**
 * The platforms this computer's builder says it builds for, its own and those it imitates; `undefined`
 * when it doesn't say, as one that isn't started yet.
 */
async function builderPlatforms(deps: Pick<PhaseDeps, "runner">): Promise<string[] | undefined> {
  const shown = await deps.runner
    .run("docker", ["buildx", "inspect"], { timeoutMs: 30_000 })
    .catch(() => undefined);
  if (shown?.exitCode !== 0) return undefined;
  const listed = [...shown.stdout.matchAll(/^Platforms:(.*)$/gm)]
    .flatMap(([, platforms = ""]) => platforms.split(","))
    // `*` marks one that was set by hand, and `(+2)` counts its variants.
    .map((platform) => platform.trim().replace(/[\s*(].*$/, ""))
    .filter((platform) => platform !== "");
  return listed.length === 0 ? undefined : listed;
}

/** Why this computer can't build for `platform`; its processor with the Docker that can. */
async function computerLacks(
  deps: Pick<PhaseDeps, "runner">,
  platform: string,
): Promise<{ lacks: string; hint: string } | { architecture: string }> {
  const info = await dockerInfo(deps);
  if (info === "missing") {
    return { lacks: "has no Docker", hint: "install Docker on this computer" };
  }
  if (info === "stopped") {
    return { lacks: "has a Docker that isn't running", hint: "start Docker on this computer" };
  }
  if (info.osType !== "linux") {
    return {
      lacks: "has a Docker that runs Windows containers",
      hint: "switch this computer's Docker to Linux containers",
    };
  }
  const buildx = await deps.runner
    .run("docker", ["buildx", "version"], { timeoutMs: 30_000 })
    .catch(() => undefined);
  if (buildx?.exitCode !== 0) {
    return {
      lacks: "has a Docker without Buildx",
      hint: "install Docker's Buildx plugin on this computer",
    };
  }
  const architecture = ARCHITECTURES[info.architecture] ?? info.architecture;
  if (platform !== `linux/${architecture}`) {
    const platforms = await builderPlatforms(deps);
    if (platforms?.includes(platform) === false) {
      return {
        lacks: `is linux/${architecture}, and its Docker can't build for the server's ${platform}`,
        hint: `turn on Docker's emulation of other processors on this computer (https://docs.docker.com/build/building/multi-platform/#qemu; Docker Desktop has it, and on Linux it is a package such as qemu-user-static)`,
      };
    }
  }
  return { architecture };
}

/** Chooses where to build. @throws OpsCrewError when neither place can, with both sizes. */
export async function chooseBuildPlace(
  deps: Pick<PhaseDeps, "runner">,
  plan: DeployPlan,
  facts: Pick<ReleaseFacts, "memory" | "disk" | "buildx">,
  choice: BuildChoice,
): Promise<BuildPlace> {
  checkBuildChoice(choice);
  const memoryMb = choice.memoryMb ?? BUILD_MEMORY_MB;
  const need = memoryMb + BUILD_RESERVE_MB;
  const needed = `${need} MB of memory (${memoryMb} MB for the build and ${BUILD_RESERVE_MB} MB for the app)`;
  const short = [
    ...(facts.memory < need
      ? [`has ${facts.memory} MB of memory free, and a build there needs ${needed}`]
      : []),
    ...(facts.disk < BUILD_DISK_MB
      ? [`has ${facts.disk} MB of disk free, and a build there needs ${BUILD_DISK_MB} MB`]
      : []),
    ...(facts.buildx ? [] : ["has no Docker Buildx"]),
  ].join("; it ");
  const less =
    facts.memory >= MIN_BUILD_MEMORY_MB + BUILD_RESERVE_MB && facts.memory < need
      ? `, or give the build less with \`--build-memory ${Math.floor((facts.memory - BUILD_RESERVE_MB) / 128) * 128}\``
      : "";

  if (choice.place !== "computer" && short === "") {
    return {
      place: "server",
      memoryMb,
      why: `the server has ${facts.memory} MB of memory free: at most ${memoryMb} MB go to the build, and the app keeps running beside it`,
    };
  }
  if (choice.place === "server") {
    throw refuse(
      `The server ${short}.`,
      `Free some of it, or build on this computer with \`--build computer\`${less}.`,
    );
  }
  const { platform } = releaseBuild(plan, "");
  const computer = await computerLacks(deps, platform);
  if ("lacks" in computer) {
    if (choice.place === "computer") {
      throw refuse(
        `This computer ${computer.lacks}, so it can't build the image.`,
        `First ${computer.hint}, or leave out \`--build computer\`.`,
      );
    }
    throw refuse(
      `The image can be built nowhere: the server ${short}. This computer ${computer.lacks}.`,
      `First ${computer.hint}${less}.`,
    );
  }
  if (facts.disk < IMAGE_DISK_MB) {
    throw refuse(
      `The server has ${facts.disk} MB of disk free, and an image sent there needs at least ${IMAGE_DISK_MB} MB.`,
      "`opscrew status` shows what fills the disk. Free some of it, then release again.",
    );
  }
  const slow =
    platform === `linux/${computer.architecture}`
      ? undefined
      : `The server needs ${platform}, and this computer is linux/${computer.architecture}: the build imitates the server's processor, which is slow and can take many times longer.`;
  return {
    place: "computer",
    why: choice.place === "computer" ? "you asked for it" : `the server ${short}`,
    ...(slow === undefined ? {} : { slow }),
  };
}
