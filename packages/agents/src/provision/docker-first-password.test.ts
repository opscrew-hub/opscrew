import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema, LINUXGSM_FIRST_PASSWORDS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ownPlan, portainerPlan, ScriptedRunner, testPlan } from "../testing";
import {
  dockerFirstPasswordChecks,
  dockerFirstPasswordCommand,
  dockerFirstPasswordNotes,
  gameServices,
} from "./docker-first-password";
import { FIRST_PASSWORD_GAMES } from "./first-password";

async function setup(
  files: Record<string, string>,
  plan: DeployPlan = testPlan(),
  tracked: readonly string[] = [],
) {
  const runner = new ScriptedRunner(() => ({
    exitCode: 0,
    stdout: tracked.join("\n"),
    stderr: "",
  }));
  const deps = await createTestPhaseDeps({ runner });
  for (const [path, text] of Object.entries(files)) {
    const file = join(deps.paths.root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return { deps, plan };
}

/** A shell whose every command answers `stdout`, and what it was asked. */
function answering(stdout: string, exitCode = 0) {
  const asked: string[] = [];
  const remote: RemoteExec = {
    host: "server",
    run: async (command) => {
      asked.push(command);
      return { exitCode, stdout, stderr: "" };
    },
  };
  return { asked, shell: async () => remote };
}

describe("the note of design and provision for a game in Docker", () => {
  it("names each of the seven games, by its image's tag", async () => {
    for (const [script, setting] of LINUXGSM_FIRST_PASSWORDS) {
      const image = `gameservermanagers/gameserver:${script.replace(/server$/, "")}`;
      const { deps, plan } = await setup({ Dockerfile: `FROM ${image}\n` });
      const [note, ...more] = await dockerFirstPasswordNotes(deps, plan);
      expect(more).toEqual([]);
      expect(note).toContain(`a first password (${setting}) that everybody can look up`);
      expect(note).toContain(`config-lgsm/${script}/secrets-${script}.cfg`);
      expect(note).not.toContain("undefined");
    }
  });

  it.each([
    ["a registry and a digest", "FROM ghcr.io/gameservermanagers/gameserver:pz@sha256:ab\n", 1],
    ["an ARG and a stage", "ARG G=pz\nFROM gameservermanagers/gameserver:$G AS b\nFROM b\n", 1],
    ["the variable", "FROM debian:12\nENV A=1 GAMESERVER=pzserver\n", 1],
    ["another game", "FROM gameservermanagers/gameserver:armar\n", 0],
    ["a tag that starts alike", "FROM gameservermanagers/gameserver:pzx\n", 0],
    [
      "the variable of another game",
      "FROM gameservermanagers/gameserver:pz\nENV GAMESERVER=mcserver\n",
      0,
    ],
    ["another image", "FROM node:24\n", 0],
    ["only an earlier stage", "FROM gameservermanagers/gameserver:pz AS a\nFROM node:24\n", 0],
    [
      "a password of the owner's",
      "FROM gameservermanagers/gameserver:pz\nRUN echo 'adminpassword=\"$P\"' >> x\n",
      0,
    ],
    [
      "a variable, which LinuxGSM's config assigns over",
      "FROM gameservermanagers/gameserver:pz\nENV adminpassword=mine\nARG adminpassword=mine\n",
      1,
    ],
    [
      "a variable on a continued line",
      "FROM gameservermanagers/gameserver:pz\nENV A=1 \\\n  adminpassword=mine\n",
      1,
    ],
    [
      "the public one again",
      "FROM gameservermanagers/gameserver:pz\nRUN echo 'adminpassword=\"CHANGE_ME\"' >> x\n",
      1,
    ],
    [
      "the public one before a line's end in printf",
      "FROM gameservermanagers/gameserver:pz\nRUN printf 'adminpassword=\"CHANGE_ME\"\\n' >> x\n",
      1,
    ],
    [
      "an empty one before a line's end in printf",
      "FROM gameservermanagers/gameserver:pz\nRUN printf 'adminpassword=\"\"\\n' >> x\n",
      1,
    ],
    [
      "NOT before a line's end in printf",
      "FROM gameservermanagers/gameserver:pz\nRUN printf 'adminpassword=\"NOT\"\\n' >> x\n",
      1,
    ],
    [
      "a password of the owner's before a line's end in printf",
      "FROM gameservermanagers/gameserver:pz\nRUN printf 'adminpassword=\"mine4\"\\n' >> x\n",
      0,
    ],
    [
      "the public one in sed",
      "FROM gameservermanagers/gameserver:pz\nRUN sed -i 's/adminpassword=\"CHANGE_ME\"/x/' f\n",
      1,
    ],
    [
      "the public one before a comma",
      "FROM gameservermanagers/gameserver:pz\nRUN echo adminpassword=CHANGE_ME, >> x\n",
      1,
    ],
  ])("reads %s", async (_what, Dockerfile, notes) => {
    const { deps, plan } = await setup({ Dockerfile });
    expect(await dockerFirstPasswordNotes(deps, plan)).toHaveLength(notes);
  });

  it("reads a long run of quotes as fast as any other line", async () => {
    const quotes = `"'\\`.repeat(10_000);
    const { deps, plan } = await setup({
      Dockerfile: `FROM gameservermanagers/gameserver:pz\nRUN echo adminpassword=${quotes}x\n`,
    });
    const started = performance.now();
    await dockerFirstPasswordNotes(deps, plan);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("stays silent only when a config file in the repository has another value", async () => {
    const file = "config/pzserver/pzserver.cfg";
    for (const [text, notes] of [
      ['adminpassword="mine4"\n', 0],
      ["# adminpassword=mine4\n", 1],
      ['adminpassword=""\n', 1],
      ['adminpassword="NOT SET"\r\n', 1],
    ] as const) {
      const { deps, plan } = await setup(
        { Dockerfile: "FROM gameservermanagers/gameserver:pz\n", [file]: text },
        testPlan(),
        [file],
      );
      const found = await dockerFirstPasswordNotes(deps, plan);
      expect(found).toHaveLength(notes);
      expect(found.join()).not.toContain("mine4");
    }
  });

  it("covers a companion by its image or its GAMESERVER, and no native game", async () => {
    const base = testPlan();
    const companion = {
      name: "zomboid",
      image: { repository: "example/game", tag: "1", digest: `sha256:${"a".repeat(64)}` },
      memoryMb: 512,
      env: { GAMESERVER: "pzserver" },
    };
    const files = { Dockerfile: "FROM node:24\n" };
    const withOne = await setup(
      files,
      DeployPlanSchema.parse({ ...base, companions: [companion] }),
    );
    expect(await dockerFirstPasswordNotes(withOne.deps, withOne.plan)).toHaveLength(1);
    const { asked, shell } = answering("pzserver public\n");
    const checks = await dockerFirstPasswordChecks(withOne.deps, withOne.plan, shell, "");
    expect(checks).toMatchObject([{ id: "game-first-password-zomboid", status: "warn" }]);
    expect(asked).toHaveLength(1);

    const native = await setup(
      { Dockerfile: "FROM gameservermanagers/gameserver:pz\n" },
      DeployPlanSchema.parse({
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "pzserver" } },
      }),
    );
    expect(await dockerFirstPasswordNotes(native.deps, native.plan)).toEqual([]);
    expect(await dockerFirstPasswordChecks(native.deps, native.plan, shell, "")).toEqual([]);
  });
});

describe("the services that run a game", () => {
  it("are the app's and a companion's by what the repository and the plan say", async () => {
    const companion = {
      name: "zomboid",
      image: { repository: "example/game", tag: "1", digest: `sha256:${"a".repeat(64)}` },
      memoryMb: 512,
      env: { GAMESERVER: "pzserver" },
    };
    const both = await setup(
      { Dockerfile: "FROM gameservermanagers/gameserver:pz\n" },
      DeployPlanSchema.parse({ ...testPlan(), companions: [companion] }),
    );
    expect([...(await gameServices(both.deps, both.plan))].sort()).toEqual([
      "app",
      "release",
      "zomboid",
    ]);
    const declared = await setup({ Dockerfile: "FROM my/image\n" });
    const file = declared.deps.paths.files.declared;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "schemaVersion: 1\ngame:\n  runtime: docker\n  console: attach\n");
    expect([...(await gameServices(declared.deps, declared.plan))]).toEqual(["app", "release"]);
    const app = await setup({ Dockerfile: "FROM node:24\n" });
    expect([...(await gameServices(app.deps, app.plan))]).toEqual([]);
  });

  it("are any LinuxGSM image's and any GAMESERVER's, whatever the game", async () => {
    const valheim = await setup(
      { Dockerfile: "FROM gameservermanagers/gameserver:vh\n" },
      DeployPlanSchema.parse({
        ...testPlan(),
        companions: [
          {
            name: "minecraft",
            image: { repository: "example/game", tag: "1", digest: `sha256:${"a".repeat(64)}` },
            memoryMb: 512,
            env: { GAMESERVER: "mcserver" },
          },
        ],
      }),
    );
    expect([...(await gameServices(valheim.deps, valheim.plan))].sort()).toEqual([
      "app",
      "minecraft",
      "release",
    ]);
  });
});

describe("verify's check for a game in Docker", () => {
  const Dockerfile = "FROM gameservermanagers/gameserver:pz\n";

  it("says public, own or couldn't tell, by what the container says", async () => {
    for (const [stdout, exitCode, status, words] of [
      ["pzserver public\n", 0, "warn", "public adminpassword or an empty one"],
      ["pzserver own\n", 0, "pass", "neither LinuxGSM's public one nor empty"],
      ["pzserver unknown\n", 0, "warn", "couldn't tell"],
      ["none\n", 0, "warn", "couldn't tell"],
      ["", 1, "warn", "couldn't tell"],
    ] as const) {
      for (const base of [testPlan(), ownPlan()]) {
        const { deps, plan } = await setup({ Dockerfile }, base);
        const { shell } = answering(stdout, exitCode);
        const checks = await dockerFirstPasswordChecks(deps, plan, shell, " --env x");
        expect(checks).toMatchObject([{ id: "game-first-password", status }]);
        expect(checks[0]?.message).toContain(words);
        if (status === "warn") {
          expect(checks[0]?.remediation).toContain("check the game's list of admins");
          expect(checks[0]?.remediation).toContain("secrets-pzserver.cfg");
        }
      }
    }
  });

  it("believes the container over the Dockerfile", async () => {
    const { deps, plan } = await setup({ Dockerfile });
    expect(await dockerFirstPasswordChecks(deps, plan, answering("other\n").shell, "")).toEqual([]);
    const other = await dockerFirstPasswordChecks(
      deps,
      plan,
      answering("rustserver public\n").shell,
      "",
    );
    expect(other[0]?.message).toContain("rconpassword");
  });

  it("asks nothing of an app that is no game, and tells nothing it doesn't know", async () => {
    const app = await setup({ Dockerfile: "FROM node:24\n" });
    const { asked, shell } = answering("pzserver public\n");
    expect(await dockerFirstPasswordChecks(app.deps, app.plan, shell, "")).toEqual([]);
    expect(asked).toEqual([]);
    const game = await setup(
      { Dockerfile: "FROM my/image\n" },
      DeployPlanSchema.parse({
        ...testPlan(),
        deploy: { ...testPlan().deploy, strategy: "recreate" },
        gameServer: { runtime: "docker" },
      }),
    );
    expect(await dockerFirstPasswordChecks(game.deps, game.plan, shell, "")).toHaveLength(1);
    const none = answering("none\n").shell;
    expect(await dockerFirstPasswordChecks(game.deps, game.plan, none, "")).toEqual([]);
  });

  it("looks for the Swarm service's container, and says when another node runs it", async () => {
    const base = ownPlan();
    const swarmPlan = DeployPlanSchema.parse({ ...base, target: { ...base.target, swarm: true } });
    const { deps, plan } = await setup({ Dockerfile }, swarmPlan);
    const here = answering("pzserver own\n");
    expect(await dockerFirstPasswordChecks(deps, plan, here.shell, "")).toMatchObject([
      { status: "pass" },
    ]);
    const service = `opscrew-${plan.app.name}_app`;
    expect(here.asked[0]).toContain(`label=com.docker.swarm.service.name=${service}`);
    expect(here.asked[0]).not.toContain("com.docker.compose");
    const [check] = await dockerFirstPasswordChecks(deps, plan, answering("elsewhere\n").shell, "");
    expect(check).toMatchObject({ status: "warn" });
    expect(check?.message).toContain("another node of your Swarm");
    expect(check?.remediation).toContain(`docker service ps ${service}`);
    expect(check?.remediation).not.toContain("opscrew verify");
  });

  it("says how to look by hand in the user's Portainer, without a connection", async () => {
    const { deps, plan } = await setup({ Dockerfile }, portainerPlan());
    const { asked, shell } = answering("pzserver own\n");
    const [check] = await dockerFirstPasswordChecks(deps, plan, shell, "");
    expect(asked).toEqual([]);
    expect(check).toMatchObject({ status: "warn" });
    expect(check?.message).toContain("couldn't tell");
    expect(check?.remediation).toContain("Stats");
    expect(check?.remediation).toContain("-adminpassword");
  });
});

describe.skipIf(process.platform === "win32")("the command on the server", () => {
  async function run(env: string, processes: string, options: { id?: string; fail?: string } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "docker-first-"));
    const { id = "c1", fail = "never" } = options;
    await writeFile(join(dir, "env"), env);
    await writeFile(join(dir, "top"), processes);
    await writeFile(
      join(dir, "docker"),
      `#!/bin/sh\n[ "$1" = ${fail} ] && exit 1\ncase "$1" in ps) echo "${id}" ;; inspect) cat ${dir}/env ;; top) cat ${dir}/top ;; *) exit 9 ;; esac\n`,
    );
    await chmod(join(dir, "docker"), 0o755);
    return spawnSync("sh", ["-c", dockerFirstPasswordCommand("shop", "app")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  }

  const lines = (args: string) => `PID COMMAND\n12 tmux new-session -d\n13 ./game ${args}\n`;

  it.each([
    ["pzserver", "-adminpassword CHANGE_ME", "public"],
    ["pzserver", "-adminpassword NOT SET -x", "public"],
    ["pzserver", "-adminpassword ", "public"],
    ["pzserver", '-adminpassword "" -port 1', "public"],
    ["pzserver", '-adminpassword \\"CHANGE_ME\\" -port 1', "public"],
    ["pzserver", '-adminpassword "CHANGE_ME";', "public"],
    ["pzserver", "-adminpassword CHANGE_ME\"'", "public"],
    ["wurmserver", "adminpwd='CHANGE_ME'", "public"],
    ["wurmserver", "adminpwd= x=1", "public"],
    ["rustserver", "+rcon.password  +server.tags", "public"],
    ["inssserver", "-RconPassword= -RconListenPort=1", "public"],
    ["fctrserver", "--rcon-password CHANGE_ME", "public"],
    ["ns2server", "-webpassword  -webport 8080", "public"],
    ["pzserver", "-adminpassword hunter4", "own"],
    ["pzserver", '-adminpassword "hunter4 x"', "own"],
    ["pzserver", "-adminpassword NOThunter4", "own"],
    ["fctrserver", "--rcon-password hunter4 --port 1", "own"],
    ["inssserver", "-RconPassword=hunter4", "own"],
    ["rustserver", "+rcon.password hunter4", "own"],
    ["pzserver", "-port 1", "unknown"],
    ["pzserver", "--webpassword hunter4", "unknown"],
    ["pzserver", "-webpassword CHANGE_ME", "unknown"],
    ["rustserver", "+rconxpassword hunter4", "unknown"],
  ])("reads %s with %j as %s", async (game, args, password) => {
    const result = await run(`SECRET=hunter4\nGAMESERVER=${game}\n`, lines(args));
    expect(result.stdout).toBe(`${game} ${password}\n`);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("stops at another game, no container and a Docker that doesn't answer", async () => {
    const top = lines("-adminpassword CHANGE_ME");
    expect((await run("GAMESERVER=mcserver\n", top)).stdout).toBe("other\n");
    expect((await run("A=1\n", top)).stdout).toBe("other\n");
    expect((await run("GAMESERVER=pzserver\n", top, { id: "" })).stdout).toBe("none\n");
    expect((await run("GAMESERVER=pzserver\n", top, { fail: "ps" })).status).toBe(1);
    expect((await run("GAMESERVER=pzserver\n", top, { fail: "top" })).stdout).toBe(
      "pzserver unknown\n",
    );
  });

  it("refuses a name that isn't Compose's", () => {
    expect(() => dockerFirstPasswordCommand("a;b", "app")).toThrow("Not a Compose name");
  });

  it("knows a parameter for every game", () => {
    expect(Object.keys(FIRST_PASSWORD_GAMES).sort()).toEqual(
      [...LINUXGSM_FIRST_PASSWORDS.keys()].sort(),
    );
  });
});
