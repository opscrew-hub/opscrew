// Feature 123: where a release builds its image (T12303, FR-12304, D3a).
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { ReleaseFakes, releasedPlan, ScriptedRunner } from "../../testing";
import { type BuildChoice, chooseBuildPlace } from "./place";

const PLAN = releasedPlan();
const ROOM = { memory: 2560, disk: 5120, buildx: true };

type Docker = Partial<Pick<ReleaseFakes, "docker" | "architecture" | "platforms">>;

const choose = (facts: Partial<typeof ROOM>, choice: BuildChoice = {}, docker: Docker = {}) =>
  chooseBuildPlace({ runner: fakes(docker) }, PLAN, { ...ROOM, ...facts }, choice);

const fakes = (docker: Docker) => Object.assign(new ReleaseFakes(PLAN), docker);

async function refusal(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("where a release builds (123)", () => {
  it("builds on the server with 2 GB for the build beside 512 MB for the app", async () => {
    expect(await choose({})).toMatchObject({ place: "server", memoryMb: 2048 });
    const less = await choose({ memory: 2559 });
    expect(less.place).toBe("computer");
    expect(less.why).toContain("has 2559 MB of memory free, and a build there needs 2560 MB");
  });

  it("gives a build what --build-memory says, and asks the server for that much", async () => {
    expect(await choose({ memory: 1024 }, { memoryMb: 512 })).toMatchObject({
      place: "server",
      memoryMb: 512,
    });
    expect((await choose({ memory: 4000 }, { memoryMb: 4096 })).place).toBe("computer");
    for (const memoryMb of [511, 1024.5, Number.NaN]) {
      expect((await refusal(choose({}, { memoryMb }))).code).toBe("INVALID_INPUT");
    }
    const both = await refusal(choose({}, { place: "computer", memoryMb: 1024 }));
    expect(both.code).toBe("INVALID_INPUT");
  });

  it("builds on the computer for a server short of disk or without Buildx, and when asked", async () => {
    expect((await choose({ disk: 5119 })).why).toContain("has 5119 MB of disk free");
    expect((await choose({ buildx: false })).why).toContain("has no Docker Buildx");
    expect(await choose({}, { place: "computer" })).toEqual({
      place: "computer",
      why: "you asked for it",
    });
  });

  it("says that a build for another processor is slow", async () => {
    const other = await choose({ memory: 0 }, {}, { architecture: "aarch64" });
    expect(other).toMatchObject({
      place: "computer",
      slow: expect.stringMatching(/needs linux\/amd64.*linux\/arm64.*slow/),
    });
  });

  it("says before anything is approved that this computer can't build for the server's processor", async () => {
    const arm = { architecture: "aarch64", platforms: "linux/arm64, linux/arm/v7 (+1)" };
    const error = await refusal(choose({}, { place: "computer" }, arm));
    expect(error.message).toContain(
      "This computer is linux/arm64, and its Docker can't build for the server's linux/amd64",
    );
    expect(error.hint).toMatch(/emulation.*docs\.docker\.com/);
    expect((await refusal(choose({ memory: 0 }, {}, arm))).message).toContain("built nowhere");
    for (const platforms of ["linux/arm64*, linux/amd64 (+2)", ""]) {
      const choice = choose({}, { place: "computer" }, { ...arm, platforms });
      expect(await choice).toMatchObject({ place: "computer", slow: expect.any(String) });
    }
  });

  it("names both sizes when neither place can build, and what to do", async () => {
    const error = await refusal(choose({ memory: 1500, disk: 900 }, {}, { docker: "missing" }));
    expect(error.message).toContain("1500 MB of memory free");
    expect(error.message).toContain("2560 MB of memory");
    expect(error.message).toContain("900 MB of disk free");
    expect(error.message).toContain("5120 MB");
    expect(error.message).toContain("This computer has no Docker");
    expect(error.message).toContain("Nothing was built");
    expect(error.hint).toMatch(/install Docker.*--build-memory 896/);
    const stopped = await refusal(choose({ memory: 0 }, {}, { docker: "stopped" }));
    expect(stopped.hint).toBe("First start Docker on this computer.");
  });

  it("holds the user to the place they named", async () => {
    const server = await refusal(choose({ memory: 2000 }, { place: "server" }));
    expect(server.message).toContain("2000 MB of memory free");
    expect(server.hint).toMatch(/--build computer.*--build-memory 1408/);
    const computer = await refusal(choose({}, { place: "computer" }, { docker: "missing" }));
    expect(computer.message).toContain("This computer has no Docker");
    const full = await refusal(choose({ disk: 2047 }, { place: "computer" }));
    expect(full.message).toContain("2047 MB of disk free");
  });

  it("knows a Docker with Windows containers, and one without Buildx", async () => {
    const info = (osType: string) =>
      JSON.stringify({
        MemTotal: 1,
        OperatingSystem: "x",
        OSType: osType,
        Architecture: "x86_64",
      });
    const runner = (osType: string) =>
      new ScriptedRunner((_command, [what]) =>
        what === "info"
          ? { exitCode: 0, stdout: info(osType), stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "unknown command" },
      );
    const on = (osType: string) =>
      refusal(chooseBuildPlace({ runner: runner(osType) }, PLAN, ROOM, { place: "computer" }));
    expect((await on("windows")).hint).toContain("Linux containers");
    expect((await on("linux")).hint).toContain("Buildx");
  });
});
