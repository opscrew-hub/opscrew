import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandResult } from "@opscrew/contracts";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordOwnServer, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ownPlan,
  SERVER_IPV4,
  type TestPhaseDeps,
  testPlan,
} from "../testing";
import { type GameSettingsFiles, listGameSettingsFiles, readGameSettings } from "./server";

const AGENT = { enabled: true, allowedActions: ["status"], dataDir: "data" };

function gamePlan(game: object | undefined, base: DeployPlan = testPlan()): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    ...(game === undefined
      ? {}
      : { deploy: { ...base.deploy, strategy: "recreate" }, gameServer: game }),
  });
}
const NATIVE = { runtime: "linuxgsm", linuxgsm: { serverScript: "valheimserver" } };
const DOCKER = { runtime: "docker", agent: AGENT };

const done = (stdout: string, exitCode = 0, stderr = ""): CommandResult => ({
  exitCode,
  stdout,
  stderr,
});
const PREPARED = "ids 1003:1004\npresent\n";
const sent = (text: string) => done(`ok\n${Buffer.from(text).toString("base64")}\n`);

/** A project whose server answers `run` for the container, and `prepared` before it. */
async function game(
  plan: DeployPlan,
  run: (command: string, count: number) => CommandResult,
  prepared: string = PREPARED,
) {
  const { root } = await createProject(plan);
  const deps = await createTestPhaseDeps({ root });
  await ensureDeployKey(deps.paths, deps.redactor);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  const commands: string[] = [];
  let runs = 0;
  const services = {
    remote: (host: string) => ({
      host,
      run: async (command: string) => {
        commands.push(command);
        if (command.includes(" run --rm ")) return run(command, runs++);
        return command.includes(" pull ") ? done("") : done(prepared);
      },
    }),
  };
  return { deps, commands, services };
}

const said = (deps: TestPhaseDeps, result: unknown) =>
  JSON.stringify([result, deps.audit.entries, deps.reporter]);

describe("readGameSettings", () => {
  const PRIVATE = "a-value-only-the-file-holds";
  const TEXT = `name=${PRIVATE}\nmax-players=20\nrcon.password=${fakeSecret("generic-password")}\n`;

  it("reads a native game's file as the game's user, with no network, right or write", async () => {
    const plan = gamePlan(NATIVE);
    const { deps, commands, services } = await game(plan, () => sent(TEXT));
    const result = await readGameSettings(deps, { path: "cfg/server.properties", services });
    expect(result).toMatchObject({
      format: "properties",
      settings: [{ pointer: "/name" }, { pointer: "/max-players" }],
      hidden: 1,
    });
    expect(said(deps, result)).not.toContain(PRIVATE);
    expect(deps.audit.entries.at(-1)).toMatchObject({
      kind: "remote-exec",
      action: "read the settings in cfg/server.properties (read-only)",
      target: "server",
    });
    expect(JSON.stringify(deps.audit.entries)).not.toMatch(/max-players|rcon/);
    const app = plan.app.name;
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain(`id -u 'gamesrv-${app}'`);
    const run = commands[1] ?? "";
    for (const part of [
      "docker run --rm --pull=never --network none --read-only --cap-drop ALL",
      "--security-opt no-new-privileges --pids-limit 64 --memory 64m",
      "--log-driver none",
      "--user 1003:1004",
      `--mount 'type=bind,src=/srv/gamesrv/${app},dst=/game,readonly'`,
      IMAGES.caddy.ref,
    ]) {
      expect(run).toContain(part);
    }
    // The path's parts are arguments after the script, which is the same for every file.
    expect(run.endsWith("'2' 'serverfiles' 'cfg' 'server.properties' '1048576'")).toBe(true);
    expect(run.split("'server.properties'")[0]).not.toContain("server.properties");
    expect(run).not.toContain("sudo");
  });

  it("reads a Docker game's file from its data folder as the deploy user", async () => {
    const plan = gamePlan({ ...DOCKER, agent: { ...AGENT, dataDir: "worlds/one" } });
    const { deps, commands, services } = await game(plan, () => sent('{"slots": 4}'));
    expect(await readGameSettings(deps, { path: "a-b.json", services })).toMatchObject({
      format: "json",
      settings: [{ pointer: "/slots", type: "integer" }],
    });
    expect(commands[0]).toContain("id -u 'deploy'");
    expect(commands[1]).toContain(`src=/srv/apps/${plan.app.name}/game-data,dst=/game,readonly`);
    expect(commands[1]?.endsWith("'2' 'worlds' 'one' 'a-b.json' '1048576'")).toBe(true);
    const home = await readGameSettings(deps, { path: "cfg/a.json", root: "home", services });
    expect(home).toMatchObject({ code: "no-such-file" });
  });

  it("starts at the home folder with root home, for a native game", async () => {
    const plan = gamePlan(NATIVE);
    const { deps, commands, services } = await game(plan, () => sent('{"slots": 4}'));
    const path = "Zomboid/Server/settings.json";
    expect(await readGameSettings(deps, { path, root: "home", services })).toMatchObject({
      settings: [{ pointer: "/slots" }],
    });
    expect(commands[1]).toContain("'2' 'Zomboid' 'Server' 'settings.json'");
  });

  it("fetches the image only when the server has none, and says so", async () => {
    const plan = gamePlan(NATIVE);
    const { deps, commands, services } = await game(plan, () => sent("a=1\n"), "ids 1003:1004\n");
    await readGameSettings(deps, { path: "a.properties", services });
    expect(commands[1]).toBe(`docker pull --quiet '${IMAGES.caddy.ref}'`);
    expect(JSON.stringify(deps.reporter)).toContain("Downloading the image");
  });

  it("logs in as the recorded admin where there is no deploy login", async () => {
    const own = ownPlan();
    if (own.target.provider !== "own") throw new Error("not an own server");
    const plan = gamePlan(NATIVE, { ...own, target: { ...own.target, access: "tunnel" } } as never);
    const { root } = await createProject(plan);
    const deps = await createTestPhaseDeps({ root });
    await recordOwnServer(deps.paths, { host: SERVER_IPV4, port: 22, user: "admin", agent: true });
    const commands: string[] = [];
    let privilege = "sudo\n";
    const services = {
      remote: (host: string) => ({
        host,
        run: async (command: string) => {
          commands.push(command);
          if (command.includes("run --rm")) return sent("a=1\n");
          return done(command.includes("sudo -n true") ? privilege : PREPARED);
        },
      }),
    };
    expect(await readGameSettings(deps, { path: "a.properties", services })).toMatchObject({
      format: "properties",
    });
    expect(commands.at(-1)).toMatch(/^sudo -n docker run --rm /);
    privilege = "sudo-password\n";
    expect(await readGameSettings(deps, { path: "a.properties", services })).toMatchObject({
      code: "no-login",
    });
  });

  it("asks the server nothing for an app or a path it can't answer for", async () => {
    const never = () => {
      throw new Error("The server was asked.");
    };
    const cases: [DeployPlan, string, string][] = [
      [gamePlan(undefined), "a.json", "not-a-game-server"],
      [gamePlan({ runtime: "docker" }), "a.json", "no-agent"],
      [gamePlan(NATIVE), "../a.json", "path-refused"],
      [gamePlan(NATIVE), "/etc/a.json", "path-refused"],
      [gamePlan(NATIVE), "lgsm/config-lgsm/x.cfg", "path-refused"],
      [gamePlan(NATIVE), "a'; id #.json", "path-refused"],
      [gamePlan(NATIVE), "notes.exe", "path-refused"],
    ];
    for (const [plan, path, code] of cases) {
      const { deps, commands, services } = await game(plan, never);
      expect(await readGameSettings(deps, { path, services }), path).toMatchObject({ code });
      expect(commands).toEqual([]);
      expect(deps.audit.entries).toEqual([]);
    }
  });

  it("says why the server gave no file, with nothing of it", async () => {
    const plan = gamePlan(NATIVE);
    for (const [answer, code] of [
      [done("missing\n"), "no-such-file"],
      [done("link\n"), "not-readable"],
      [done("not-regular\n"), "not-readable"],
      [done("denied\n"), "not-readable"],
      [done("owner\n"), "not-readable"],
      [done("too-large\n"), "too-large"],
      [done("changed\n"), "server-error"],
      [done("", 137), "server-error"],
      [done("", 125, "docker: Error response from daemon: no space\n"), "server-error"],
      [done("", 255, "ssh: connect to host"), "no-login"],
      [sent("x".repeat(1_048_577)), "too-large"],
    ] as const) {
      const { deps, services } = await game(plan, () => answer);
      const result = await readGameSettings(deps, { path: "a.properties", services });
      expect(result, answer.stdout.slice(0, 20)).toMatchObject({ code });
      expect((result as { message: string }).message).toMatch(/\.$/);
    }
  });

  it("says that a game nobody installed has no files", async () => {
    const { deps, services } = await game(gamePlan(NATIVE), () => done(""), "ids :\n");
    expect(await readGameSettings(deps, { path: "a.json", services })).toMatchObject({
      code: "no-such-file",
    });
  });
});

/**
 * The scripts themselves, run by this computer's shell on a folder of its own in place of `/game`.
 * `server.docker.test.ts` runs them in the container, as another user and with a real root's file.
 */
describe.skipIf(process.platform !== "linux")("the scripts the container runs", () => {
  /** A native game's home folder, and a `docker` that runs the container's command here. */
  async function server(options: { ids?: string; before?: readonly [string, string] } = {}) {
    const top = realpathSync(await tempDir("game-settings-"));
    const [home, bin] = [join(top, "game"), join(top, "bin")];
    mkdirSync(join(home, "serverfiles", "cfg"), { recursive: true });
    mkdirSync(bin);
    const tool = (name: string, script: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    // Another program's step, put right before the line of the script that starts with a text.
    const [line, step] = options.before ?? ["no such line", ":"];
    writeFileSync(join(top, "step"), step);
    tool(
      "docker",
      `while [ "$1" != -c ]; do shift; done
script=$(printf '%s' "$4" | sed -e 's|^at=/game$|at=${home}|' -e 's|^\\( *\\)\\(${line} .*\\)$|\\1. ${top}/step; \\2|')
shift 4
exec sh -c "$script" "$@"`,
    );
    if (options.ids !== undefined) tool("id", `echo ${options.ids}`);
    const { deps, services } = await game(gamePlan(NATIVE), (command) => {
      const { status, stdout, stderr } = spawnSync("sh", ["-c", command], {
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}` },
        maxBuffer: 4 * 1024 * 1024,
        // A script that opens a pipe waits for ever.
        timeout: 10_000,
      });
      return { exitCode: status ?? 1, stdout, stderr };
    });
    const data = join(home, "serverfiles");
    const write = (path: string, text = "slots=1\n") => {
      writeFileSync(join(data, path), text);
      return join(data, path);
    };
    const read = (path: string) => readGameSettings(deps, { path, services });
    return { top, home, data, write, read, list: () => listGameSettingsFiles(deps, { services }) };
  }

  it("read a plain file of the game's user, up to 1 MiB", async () => {
    const { write, read } = await server();
    write("cfg/a.properties");
    expect(await read("cfg/a.properties")).toMatchObject({ settings: [{ pointer: "/slots" }] });
    write("cfg/full.properties", `#${"x".repeat(1024 * 1024 - 1)}`);
    expect(await read("cfg/full.properties")).toMatchObject({ settings: [] });
    write("cfg/big.properties", `#${"x".repeat(1024 * 1024)}`);
    expect(await read("cfg/big.properties")).toMatchObject({ code: "too-large" });
    expect(await read("cfg/none.properties")).toMatchObject({ code: "no-such-file" });
    expect(await read("none/a.properties")).toMatchObject({ code: "no-such-file" });
  });

  it("follow no link, to the file or in a folder on the way", async () => {
    const { top, data, write, read } = await server();
    writeFileSync(join(top, "out.properties"), "theirs=1\n");
    symlinkSync(join(top, "out.properties"), join(data, "out.properties"));
    symlinkSync(write("cfg/a.properties"), join(data, "in.properties"));
    symlinkSync(top, join(data, "up"));
    symlinkSync("cfg", join(data, "same"));
    for (const path of [
      "out.properties",
      "in.properties",
      "up/out.properties",
      "same/a.properties",
    ]) {
      expect(await read(path), path).toMatchObject({
        code: "not-readable",
        message: expect.stringContaining("a link"),
      });
    }
  });

  it("notice a file or a folder swapped for a link once its name was checked", async () => {
    for (const [line, other, code] of [
      ["exec 3<", "../../../out.properties", "server-error"],
      ["cd -P", "../..", "not-readable"],
    ] as const) {
      const one = await server({ before: [line, `mv "./$1" ./kept && ln -s ${other} "./$1"`] });
      writeFileSync(join(one.top, "out.properties"), "theirs=1\n");
      writeFileSync(join(one.top, "a.properties"), "theirs=1\n");
      one.write("cfg/a.properties");
      const result = await one.read("cfg/a.properties");
      expect(result, line).toMatchObject({ code });
      expect(JSON.stringify(result)).not.toContain("theirs");
    }
  });

  it("read no file with a second hard link, no folder and no pipe", async () => {
    const { data, write, read } = await server();
    linkSync(write("cfg/a.properties"), join(data, "twice.properties"));
    mkdirSync(join(data, "folder.properties"));
    spawnSync("mkfifo", [join(data, "pipe.properties")]);
    for (const path of ["twice.properties", "folder.properties", "pipe.properties"]) {
      expect(await read(path), path).toMatchObject({
        code: "not-readable",
        message: expect.stringContaining("isn't a plain file with one link"),
      });
    }
  });

  it("read no file of another user, even one everybody may read", async () => {
    const { write, read } = await server({ ids: "4242" });
    write("a.properties");
    expect(await read("a.properties")).toMatchObject({
      code: "not-readable",
      message: expect.stringContaining("doesn't belong to the user"),
    });
  });

  it("list plain files up to eight folders deep, through no link", async () => {
    const { top, home, data, write, list } = await server();
    write("cfg/a.properties");
    writeFileSync(join(home, "b.ini"), "");
    symlinkSync(join(data, "cfg", "a.properties"), join(data, "link.properties"));
    symlinkSync(top, join(data, "up"));
    const deep = "1/2/3/4/5/6/7/8";
    mkdirSync(join(data, deep, "9"), { recursive: true });
    write(`${deep}/deep.json`);
    write(`${deep}/9/deeper.json`);
    expect(await list()).toMatchObject({
      files: [
        { root: "home", path: "b.ini" },
        { root: "data", path: "cfg/a.properties" },
        { root: "data", path: `${deep}/deep.json` },
      ],
      more: false,
    });
  });
});

describe("listGameSettingsFiles", () => {
  const lines = (files: readonly string[], end = "end\n") =>
    done(`ok\n${files.map((file) => `12 ./${file}\n`).join("")}${end}`);
  const files = (result: unknown) =>
    (result as GameSettingsFiles).files.map(({ root, path }) => `${root}:${path}`);

  it("lists the data and home folders' files that a plan may name, the nearest first", async () => {
    const plan = gamePlan(NATIVE);
    const token = fakeSecret("github-token");
    const { deps, commands, services } = await game(plan, (_command, count) =>
      count === 0
        ? lines([
            "cfg/deep/z.json",
            "b.ini",
            "a.cfg",
            ".hidden.cfg",
            `${token}.json`,
            "e\u001b.cfg",
          ])
        : lines(["Zomboid/Server/x.ini", "lgsm/config-lgsm/x/common.cfg"]),
    );
    const result = await listGameSettingsFiles(deps, { services });
    expect(files(result)).toEqual([
      "data:a.cfg",
      "data:b.ini",
      "data:cfg/deep/z.json",
      "home:Zomboid/Server/x.ini",
    ]);
    expect(result).toMatchObject({ more: false, hidden: 2 });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(commands[1]).toContain("'1' 'serverfiles' '5000' '' '(' '-iname'");
    expect(commands[2]).toContain("'0' '5000' 'serverfiles' '(' '-iname'");
    expect(deps.audit.entries).toHaveLength(2);
    expect(commands.slice(1).every((command) => command.includes("--memory 64m"))).toBe(true);
  });

  it("stops at 500 files, and says when there may be more", async () => {
    const many = Array.from({ length: 501 }, (_, i) => `c${String(i).padStart(3, "0")}.json`);
    const plan = gamePlan(DOCKER);
    const full = await game(plan, () => lines(many));
    const result = (await listGameSettingsFiles(full.deps, full)) as GameSettingsFiles;
    expect(result.files).toHaveLength(500);
    expect(result.more).toBe(true);
    // Cut off by the time limit, the files found so far still count.
    const cut = await game(plan, () => ({ ...lines(["a.json"], ""), exitCode: 137 }));
    expect(await listGameSettingsFiles(cut.deps, cut)).toMatchObject({
      files: [{ root: "data", path: "a.json", size: 12 }],
      more: true,
    });
    const exact = await game(plan, () => lines(many.slice(0, 500)));
    expect(await listGameSettingsFiles(exact.deps, exact)).toMatchObject({ more: false });
  });

  it("refuses as the read does", async () => {
    const none = await game(gamePlan(NATIVE), () => done("missing\n"));
    expect(await listGameSettingsFiles(none.deps, none)).toMatchObject({ code: "no-such-file" });
    const down = await game(gamePlan(NATIVE), () => done("", 255));
    expect(await listGameSettingsFiles(down.deps, down)).toMatchObject({ code: "no-login" });
    const app = await game(gamePlan(undefined), () => done(""));
    expect(await listGameSettingsFiles(app.deps, app)).toMatchObject({ code: "not-a-game-server" });
  });
});
