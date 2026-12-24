import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { RemoteExec } from "@opscrew/contracts";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import { remoteInvocation } from "../shared/remote";
import { createProject, createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
import { listGameSettingsFiles, readGameSettings } from "./server";

/** A disposable Docker host in a container stands in for the game's server; no socket is shared. */
const enabled =
  process.env.OPSCREW_DOCKER_TESTS === "1" &&
  spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;

const HOST = `opscrew-game-settings-${randomBytes(4).toString("hex")}`;

function run(args: readonly string[], input = "", timeout = 300_000) {
  const { status, stdout, stderr } = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { exitCode: status ?? 1, stdout, stderr };
}

/** A shell command on the host as root. */
function root(script: string): string {
  const result = run(["exec", "-i", HOST, "sh", "-eu"], script);
  if (result.exitCode !== 0) throw new Error(result.stderr.slice(-700));
  return result.stdout;
}

/** The deploy login's shell there, the command sent as over SSH. */
const remote = (host: string): RemoteExec => ({
  host,
  run: async (command, options = {}) => {
    const sent = remoteInvocation(command, options.input);
    return run(["exec", "-i", "-u", "deploy", HOST, "sh", "-c", sent.command], sent.input ?? "");
  },
});

const VALUE = "only-the-file-holds-this";
const base = testPlan();
const game = (gameServer: object): DeployPlan =>
  DeployPlanSchema.parse({ ...base, deploy: { ...base.deploy, strategy: "recreate" }, gameServer });
const app = base.app.name;

const RUNTIMES = [
  {
    name: "native LinuxGSM",
    plan: game({ runtime: "linuxgsm", linuxgsm: { serverScript: "valheimserver" } }),
    folder: `/srv/gamesrv/${app}`,
    data: `/srv/gamesrv/${app}/serverfiles`,
    user: `gamesrv-${app}`,
    other: "/srv/gamesrv/other/serverfiles",
  },
  {
    name: "Docker",
    plan: game({
      runtime: "docker",
      agent: { enabled: true, allowedActions: ["status"], dataDir: "data" },
    }),
    folder: `/srv/apps/${app}/game-data`,
    data: `/srv/apps/${app}/game-data/data`,
    user: "deploy",
    other: "/srv/apps/other/game-data/data",
  },
];

describe.skipIf(!enabled)("the read of a game's settings file on its server (FR-8980)", () => {
  beforeAll(() => {
    const started = run(["run", "-d", "--privileged", "--name", HOST, IMAGES.dockerDind.ref]);
    if (started.exitCode !== 0) throw new Error(started.stderr.slice(-700));
    for (let tries = 0; run(["exec", HOST, "docker", "version"]).exitCode !== 0; tries++) {
      if (tries > 60) throw new Error("The test's Docker host did not start.");
      spawnSync("sleep", ["1"]);
    }
    root(`adduser -D deploy
grep -q '^docker:' /etc/group || addgroup docker
addgroup deploy docker
chgrp docker /var/run/docker.sock
adduser -D -H gamesrv-${app}
adduser -D -H gamesrv-other`);
    for (const { data, folder, user, other } of RUNTIMES) {
      root(`mkdir -p ${data}/cfg ${data}/decoy ${other} ${data}/1/2/3/4/5/6/7/8/9
printf 'name=${VALUE}\\nslots=20\\n' > ${data}/cfg/server.properties
printf 'decoy=1\\n' > ${data}/decoy/server.properties
printf 'theirs=1\\n' > ${other}/their.properties
printf 'a=1\\n' > ${data}/1/2/3/4/5/6/7/8/deep.properties
printf 'a=1\\n' > ${data}/1/2/3/4/5/6/7/8/9/deeper.properties
printf 'a=1\\n' > ${data}/twice.properties
chown -R ${user}:${user} ${folder} && chmod 750 ${folder}
ln ${data}/twice.properties ${data}/again.properties
ln -s ${other}/their.properties ${data}/theirs.properties
ln -s /etc/passwd ${data}/out.properties
ln -s cfg/server.properties ${data}/inside.properties
ln -s /etc ${data}/etc
mkfifo ${data}/pipe.properties && chown ${user} ${data}/pipe.properties
printf 'theirs=1\\n' > ${data}/foreign.properties
chown gamesrv-other ${data}/foreign.properties && chmod 600 ${data}/foreign.properties
printf 'roots=1\\n' > ${data}/root.properties && chmod 600 ${data}/root.properties
printf 'roots=1\\n' > ${data}/root-open.properties && chmod 644 ${data}/root-open.properties
head -c 1048577 /dev/zero > ${data}/big.properties && chown ${user} ${data}/big.properties
chown -R gamesrv-other ${other} && chmod 700 ${other}`);
    }
  }, 600_000);

  afterAll(() => {
    run(["rm", "-f", "-v", HOST]);
  });

  describe.each(RUNTIMES)("$name", ({ plan, data, folder, user }) => {
    async function deps() {
      const { root: project } = await createProject(plan);
      const phase = await createTestPhaseDeps({ root: project });
      await ensureDeployKey(phase.paths, phase.redactor);
      await recordServerAddress(phase.paths, { ipv4: SERVER_IPV4 });
      return phase;
    }
    /** Names, kinds, owners, modes and content of the game's folder. */
    const state = () =>
      root(
        `find ${folder} -exec stat -c '%n %F %u:%g %a %s %Y' {} +
find ${folder} -type f -exec sha256sum {} +`,
      );

    it("lists a file's settings with no value of it, and leaves no trace", async () => {
      const before = state();
      const phase = await deps();
      const result = await readGameSettings(phase, {
        path: "cfg/server.properties",
        services: { remote },
      });
      expect(result).toMatchObject({
        format: "properties",
        settings: [
          { pointer: "/name", type: "string" },
          { pointer: "/slots", type: "integer" },
        ],
      });
      expect(JSON.stringify([result, phase.audit.entries, phase.reporter])).not.toContain(VALUE);
      expect(state()).toBe(before);
      expect(root("docker ps -aq").trim()).toBe("");
      expect(root("ls /var/lib/docker/containers").trim()).toBe("");
    }, 300_000);

    it("reads no link, no other app's or root's file, and no special one", async () => {
      const phase = await deps();
      for (const [path, code] of [
        ["theirs.properties", "not-readable"],
        ["out.properties", "not-readable"],
        ["inside.properties", "not-readable"],
        ["etc/x.properties", "not-readable"],
        ["again.properties", "not-readable"],
        ["pipe.properties", "not-readable"],
        ["foreign.properties", "not-readable"],
        ["root.properties", "not-readable"],
        ["root-open.properties", "not-readable"],
        ["big.properties", "too-large"],
        ["none.properties", "no-such-file"],
        ["none/server.properties", "no-such-file"],
      ] as const) {
        const result = await readGameSettings(phase, { path, services: { remote } });
        expect(result, path).toMatchObject({ code });
        expect(JSON.stringify(result), path).not.toMatch(/theirs=|roots=|root:x/);
      }
    }, 300_000);

    it("never follows a folder swapped for a link while it reads", async () => {
      const phase = await deps();
      root(`cat > /swap.sh <<'EOF'
cd ${data}
while [ -e /swapping ]; do
  mv cfg kept && ln -s decoy cfg && rm cfg && mv kept cfg
done
EOF
touch /swapping
chmod 755 /swap.sh`);
      run(["exec", "-d", "-u", user, HOST, "sh", "/swap.sh"]);
      try {
        for (let tries = 0; tries < 15; tries++) {
          const result = await readGameSettings(phase, {
            path: "cfg/server.properties",
            services: { remote },
          });
          expect(JSON.stringify(result)).not.toContain("decoy");
        }
      } finally {
        root("rm /swapping; sleep 1");
      }
      // The data folder itself, swapped for a link to the server's own root.
      root(`mv ${data} ${data}-kept && ln -s / ${data}`);
      try {
        const path = "etc/x.properties";
        expect(await readGameSettings(phase, { path, services: { remote } })).toMatchObject({
          code: "not-readable",
        });
        expect(await listGameSettingsFiles(phase, { services: { remote } })).toMatchObject({
          code: "no-such-file",
        });
      } finally {
        root(`rm ${data} && mv ${data}-kept ${data}`);
      }
    }, 600_000);

    it("lists the files that could hold settings, following no link", async () => {
      const result = await listGameSettingsFiles(await deps(), { services: { remote } });
      if ("code" in result) throw new Error(result.message);
      expect(result.more).toBe(false);
      const paths = result.files.map((file) => file.path);
      expect(paths).toContain("cfg/server.properties");
      expect(paths).toContain("1/2/3/4/5/6/7/8/deep.properties");
      expect(paths.join("\n")).not.toMatch(/deeper|theirs|out\.|inside|pipe|^etc/m);
      expect(paths.indexOf("twice.properties")).toBeLessThan(
        paths.indexOf("cfg/server.properties"),
      );
    }, 300_000);
  });
});
