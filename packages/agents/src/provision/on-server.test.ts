import { spawnSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import { MemoryReporter, testPlan } from "../testing";
import { installedQuestion, leftOnServer, type OnServer } from "./on-server";
import type { NotChecked } from "./types";

const NONE: OnServer = { crashLoop: false, autoscale: false, linuxGsm: false };

describe.skipIf(!SH_AVAILABLE)("installedQuestion (#668)", () => {
  it("finds what this app has installed, and nothing of another app", async () => {
    const root = await tempDir("opscrew-installed-");
    const posix = root
      .replaceAll("\\", "/")
      .replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
    const ask = () => {
      const command = installedQuestion("shop").replaceAll(/'\/(srv|etc)\//g, `'${posix}/$1/`);
      const res = spawnSync("sh", ["-c", command], { encoding: "utf8" });
      expect([res.status, res.stderr]).toEqual([0, ""]);
      return res.stdout.trim().split("\n");
    };
    const units = "etc/systemd/system";
    const files = (app: string): [string, string][] => [
      ["crashLoop", `srv/apps/${app}/.controllers/crash-loop.json`],
      ["crashLoop", `${units}/opscrew-crash-loop@${app}.service.d/recipe.conf`],
      ["crashLoop", `${units}/timers.target.wants/opscrew-crash-loop@${app}.timer`],
      ["autoscale", `srv/apps/${app}/.controllers/autoscale.json`],
      ["autoscale", `${units}/opscrew-autoscale@${app}.service.d/recipe.conf`],
      ["autoscale", `${units}/timers.target.wants/opscrew-autoscale@${app}.timer`],
      ["linuxGsm", `${units}/opscrew-gamesrv-${app}.service`],
    ];
    expect(ask()).toEqual(["installed:read"]);
    for (const [, path] of files("blog")) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), "x\n");
    }
    expect(ask()).toEqual(["installed:read"]);
    for (const [part, path] of files("shop")) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), "x\n");
      expect([path, ask()]).toEqual([path, [`installed:${part}`, "installed:read"]]);
      await rm(path.includes(".service.d/") ? dirname(join(root, path)) : join(root, path), {
        recursive: true,
      });
    }
  });
});

describe("leftOnServer (#668)", () => {
  const look = async (stdout: string, had = NONE, plan = testPlan({ deployed: true })) => {
    const reporter = new MemoryReporter();
    const notChecked: NotChecked[] = [];
    let asked = 0;
    const ask = async () => {
      asked += 1;
      return { shell: undefined, stdout };
    };
    const left = await leftOnServer({ reporter }, { plan, had, ask, notChecked });
    return { left, notChecked, asked, said: reporter.text() };
  };

  it("adds what the server has to what is recorded here", async () => {
    expect(
      await look("installed:autoscale\ninstalled:linuxGsm\ninstalled:read\n", {
        ...NONE,
        crashLoop: true,
      }),
    ).toEqual({
      left: { crashLoop: true, autoscale: true, linuxGsm: true },
      notChecked: [],
      asked: 1,
      said: "",
    });
  });

  it("asks nothing when all of it is known already", async () => {
    const all = { crashLoop: true, autoscale: true, linuxGsm: true };
    expect(await look("", all)).toMatchObject({ left: all, notChecked: [], asked: 0 });
  });

  it("never takes no answer for nothing there", async () => {
    const { left, notChecked, said } = await look("ready\n");
    expect(left).toEqual(NONE);
    expect(notChecked).toEqual([
      {
        text: "Whether the server still has the crash-loop rollback, the autoscaler or a game server without Docker, which the plan doesn't have (the server didn't answer)",
        plan: "the host plan that removes the crash-loop rollback, the autoscaler or a game server without Docker",
        when: "if the server still has it",
      },
    ]);
    expect(said).toContain("OpsCrew couldn't look whether the server still has");
  });

  it("names only what the login can't see", async () => {
    const { notChecked } = await look("installed:hidden\ninstalled:read\n");
    expect(notChecked).toHaveLength(1);
    expect(notChecked[0]?.text).not.toContain("game server");
  });
});
