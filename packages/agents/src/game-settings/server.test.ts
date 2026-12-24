import type { CommandResult } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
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
