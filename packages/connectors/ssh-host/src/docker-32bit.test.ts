/** Docker 29.4.2, in which SteamCMD cannot use the network: a game's host plan upgrades it (#653). */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import {
  applyApproved,
  desiredFor,
  ownServer,
  planFor,
  provision,
  SH_AVAILABLE,
  shSyntax,
} from "./__fixtures__/helpers";
import { hostPlanHash } from "./hash";
import { dockerStops32Bit } from "./parse";
import { stepScripts } from "./steps";

const BROKEN = "5:29.4.2-1~ubuntu.24.04~noble";

function withDocker(version: string): FakeHost {
  const fake = new FakeHost();
  fake.packages.set("docker-ce", version);
  fake.packages.set("docker-compose-plugin", "2.39.4");
  fake.packages.set("docker-buildx-plugin", "0.29.1");
  fake.files.set("/etc/apt/sources.list.d/docker.sources", "download.docker.com");
  fake.dockerRunning = true;
  return fake;
}
const game = (fake: FakeHost) => desiredFor(fake, { dockerGame: true });
const dockerOf = (plan: Awaited<ReturnType<typeof planFor>>) =>
  plan.steps.find((step) => step.id === "docker");

describe("Docker 29.4.2 and a game in Docker (#653)", () => {
  it("knows exactly 29.4.2, from the package's version or the daemon's", () => {
    for (const version of ["29.4.2", BROKEN, "29.4.2-1~debian.12~bookworm", "29.4.2+dfsg1"]) {
      expect(dockerStops32Bit(version), version).toBe(true);
    }
    for (const version of [
      "29.4.1",
      "5:29.4.3-1~ubuntu.24.04~noble",
      "29.4.20",
      "28.4.2",
      "",
      null,
    ]) {
      expect(dockerStops32Bit(version), String(version)).toBe(false);
    }
  });

  it("plans the upgrade with its reason, also while Docker is stopped", async () => {
    for (const running of [true, false]) {
      const fake = withDocker(BROKEN);
      fake.dockerRunning = running;
      const docker = dockerOf(await planFor(fake, game(fake)));
      expect(docker).toMatchObject({
        state: "change",
        title: "Upgrade Docker Engine to 29.4.3 or newer from Docker's repository",
        params: { action: "upgrade", distro: "ubuntu", minVersion: "29.4.3" },
      });
      expect(docker?.reason).toMatch(
        /29\.4\.2 stops 32-bit programs.*SteamCMD.*containers may restart/s,
      );
    }
  });

  it("names the other apps whose containers restart", async () => {
    const fake = await ownServer();
    fake.packages.set("docker-ce", BROKEN);
    const desired = desiredFor(fake, {
      app: "arena",
      projectId: "arena-0123456789ab",
      hostnames: [],
      web: false,
      dockerGame: true,
    });
    expect(dockerOf(await planFor(fake, desired))?.reason).toContain(
      "all running containers may restart too, those of shop on this server too",
    );
  });

  it("leaves every other plan as it was, bytes and hash", async () => {
    const other = withDocker(BROKEN);
    expect(dockerOf(await planFor(other))?.state).toBe("in-place");
    for (const version of ["5:29.4.1-1", "5:29.4.3-1", "5:28.5.1-1", "5:27.3.1-1"]) {
      const fake = withDocker(version);
      expect(hostPlanHash(await planFor(fake, game(fake))), version).toBe(
        hostPlanHash(await planFor(fake)),
      );
    }
  });

  it("upgrades to a fixed version, and fails when the repository offers none", async () => {
    const fake = withDocker(BROKEN);
    fake.dockerRepoMajor = 30;
    await provision(fake, game(fake));
    expect(fake.packages.get("docker-ce")).toMatch(/^5:30\./);
    expect(dockerOf(await planFor(fake, game(fake)))?.state).toBe("in-place");

    const stuck = withDocker(BROKEN);
    stuck.dockerRepoMajor = 29; // 29.0.1
    const plan = await planFor(stuck, game(stuck));
    await expect(applyApproved(stuck, plan)).rejects.toThrow(/still older than 29\.4\.3/);
  });

  it.runIf(SH_AVAILABLE)(
    "the scripts ask for 29.4.3 of the package and of the daemon",
    async () => {
      const fake = withDocker(BROKEN);
      const plan = await planFor(fake, game(fake));
      const step = dockerOf(plan);
      if (step === undefined) throw new Error("no docker step");
      const { check, apply, verify } = stepScripts(plan, step);
      for (const script of [check, apply, verify]) expect(shSyntax(script)?.stderr).toBe("");
      const state = (pkg: string, daemon: string) =>
        spawnSync("bash", ["-s"], {
          encoding: "utf8",
          // bash, because POSIX sh refuses a function named `dpkg-query`.
          // dpkg's own comparison, for the versions used here.
          input: `dpkg-query() { case "$2" in *Version*) printf '%s' '${pkg}' ;; *Status*) printf 'install ok installed' ;; esac; }
dpkg() { case "$2" in 29.4.2*) return 1 ;; 29.4.3*|29.5.*) [ "$3 $4" = 'ge 29.4.3' ] ;; *) return 2 ;; esac; }
systemctl() { return 0; }
docker() { echo '${daemon}'; }
${check}`,
        }).stdout;
      expect(state(BROKEN, "29.4.2")).toContain("state=change");
      expect(state("5:29.4.3-1~ubuntu.24.04~noble", "29.4.2")).toContain("state=change");
      expect(state("5:29.4.3-1~ubuntu.24.04~noble", "29.4.3")).toContain("state=in-place");
      expect(state("5:29.5.0-1~ubuntu.24.04~noble", "29.5.0")).toContain("state=in-place");
    },
  );
});
