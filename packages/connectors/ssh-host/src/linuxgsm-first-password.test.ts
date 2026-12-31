import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, symlinkSync } from "node:fs";
import type { RemoteRunOptions } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { hostPlanHash } from "./hash";
import { inspectLinuxGsm, type LinuxGsmFacts, linuxGsmStepScripts, planLinuxGsm } from "./linuxgsm";
import {
  FIRST_PASSWORD_BEGIN,
  FIRST_PASSWORD_END,
  FIRST_PASSWORD_FUNCTIONS,
  LINUXGSM_FIRST_PASSWORD_SETTINGS,
} from "./linuxgsm-first-password";
import type { HostStep } from "./types";

/** A stand-in for LinuxGSM: its installer brings the defaults and the game's files. */
const bootstrap = `#!/bin/sh
set -eu
cat > "$1" <<'LAUNCHER'
#!/bin/bash
echo "$*" >> "$S/launcher-args"
d=$HOME/lgsm/config-lgsm/pzserver
mkdir -p serverfiles "$d"
[ -e "$d/_default.cfg" ] || printf 'port="16261"\\nadminpassword="CHANGE_ME"\\nstartparameters="-adminpassword $%s"\\n' '{adminpassword}' > "$d/_default.cfg"
echo installed > serverfiles/game
LAUNCHER
chmod +x "$1"
`;

const options = {
  app: "pz",
  enabled: true,
  serverScript: "pzserver",
  linuxgsmUrl:
    "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
  linuxgsmSha256: sha256Hex(bootstrap),
} as const;
const home = "/srv/gamesrv/pz";
const dir = `${home}/lgsm/config-lgsm/pzserver`;
const secrets = `${dir}/secrets-pzserver.cfg`;

const stepOf = (current?: Partial<LinuxGsmFacts>, more: object = {}): HostStep => {
  const [step] = planLinuxGsm({
    ...options,
    ...more,
    ...(current ? { current: current as LinuxGsmFacts } : {}),
  }).steps;
  if (!step) throw new Error("Expected a step");
  return step;
};

describe("the plan of a game with a public first password", () => {
  it("has the server make a random one, and says where it is", () => {
    for (const [script, setting] of LINUXGSM_FIRST_PASSWORD_SETTINGS) {
      const step = stepOf(undefined, { serverScript: script });
      expect(step.params.firstPassword).toBe("written");
      expect(step.title).toContain(
        `have the server make a random ${setting} in ${home}/lgsm/config-lgsm/${script}/secrets-${script}.cfg`,
      );
      expect(step.title).not.toContain("restarts");
    }
    for (const state of ["preset", "empty"] as const)
      expect(stepOf({ firstPassword: state, gameFilesPresent: true }).title).toContain(
        "a running game restarts",
      );
  });

  it("is as it was once the password isn't public, and for every other game", () => {
    for (const state of ["set", "placeholder", "unclear"] as const) {
      const step = stepOf({ firstPassword: state });
      expect(step.params).not.toHaveProperty("firstPassword");
      expect(JSON.stringify([step, linuxGsmStepScripts(step)])).not.toMatch(/first.password/i);
    }
    const other = { serverScript: "vhserver" };
    const step = stepOf(undefined, other);
    expect(JSON.stringify([step, linuxGsmStepScripts(step)])).not.toMatch(
      /first.password|FIRST_|CHANGE_ME/i,
    );
    expect(() =>
      linuxGsmStepScripts({ ...step, params: { ...step.params, firstPassword: "written" } }),
    ).toThrow(/firstPassword/);
    expect(hostPlanHash(planLinuxGsm({ ...options }))).not.toBe(
      hostPlanHash(
        planLinuxGsm({ ...options, current: { firstPassword: "set" } as LinuxGsmFacts }),
      ),
    );
  });

  it("gives every script plain POSIX syntax", () => {
    for (const step of [stepOf(), stepOf(undefined, { seedFrom: "m-20261217-1a2b3c" })]) {
      const scripts = linuxGsmStepScripts(step);
      for (const script of [scripts.check, scripts.apply, scripts.verify]) {
        const parsed = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
        expect(parsed.stderr).toBe("");
        expect(parsed.status).toBe(0);
      }
      // After the files are there (a migration's seed brings its own), before the game starts.
      const at = scripts.apply.indexOf("# The game's first password");
      expect(at).toBeGreaterThan(scripts.apply.indexOf('rm -f "$PENDING_INSTALL"'));
      expect(at).toBeLessThan(scripts.apply.indexOf('systemctl enable --now "$UNIT_NAME"'));
    }
  });
});

// The scripts need GNU tools and real file modes.
const supported = process.platform === "linux" && BASH_AVAILABLE;

describe.skipIf(!supported)("the first password on the server (Linux)", () => {
  let h: ShellHarness;
  const run = (script: string, input?: string) =>
    h.run(
      script.replace(/\/etc\/sudoers\.d|\/usr\/local\/libexec|\/tmp\/opscrew-lgsm\./g, (path) =>
        h.posix(path),
      ),
      input,
    );
  const remote = {
    host: "localhost",
    run: async (command: string, opts?: RemoteRunOptions) => {
      const result = run(command, opts?.input);
      return { ...result, exitCode: result.status ?? 1, timedOut: false };
    },
  };
  const inspect = () => inspectLinuxGsm(remote, "pz", "pzserver", "root");
  const apply = (current?: Partial<LinuxGsmFacts>) => {
    const scripts = linuxGsmStepScripts(stepOf(current));
    return { scripts, result: run(scripts.apply) };
  };
  const passwordOf = (text: string | undefined) =>
    /^adminpassword="([A-Za-z0-9]{32})"$/m.exec(text ?? "")?.[1];

  beforeEach(() => {
    h = new ShellHarness();
    for (const folder of ["/etc/systemd/system", "/etc/sudoers.d", "/etc/opscrew/gamesrv", "/tmp"])
      h.write(`${folder}/.keep`, "");
    h.write("/state/bootstrap", bootstrap);
    h.stub("curl", 'while [ "$1" != -o ]; do shift; done; cp "$S/bootstrap" "$2"');
    for (const name of ["apt-get", "docker", "visudo", "crontab"]) h.stub(name, "exit 0");
    h.stub("dpkg", 'if [ "$1" = --print-architecture ]; then echo amd64; fi');
    h.stub("id", "echo 42", { log: false });
    h.stub("pgrep", '[ "$1 $2 $3" = "-u gamesrv-pz -f" ] && [ -e "$S/public" ]', {
      log: false,
    });
    h.stub(
      "stat",
      `case "$2" in %s|"%i %Z %s") exec /usr/bin/stat "$@" ;; esac
case "$3" in
  */.tmux) echo 42:42:700 ;;
  */libexec/opscrew-linuxgsm-journal-*) echo 0:0:755 ;;
  */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
  *) echo 42:42:750 ;;
esac`,
      { log: false },
    );
    h.stub(
      "runuser",
      `[ "$1" = -u ] && [ "$2" = gamesrv-pz ] && [ "$3" = -- ] || exit 12
export USER="$2" HOME="${h.posix(home)}" S
shift 3
printf 'runuser %s\\n' "$*" >> "$S/commands"
exec "$@"`,
      { log: false },
    );
    h.stub(
      "systemctl",
      `case "$1" in
  enable) cp "${h.posix(secrets)}" "$S/at-start" 2>/dev/null; touch "$S/enabled" "$S/active" ;;
  start) touch "$S/active" ;;
  stop) rm -f "$S/active" "$S/public" ;;
  is-active) [ -f "$S/active" ] ;;
  is-enabled) [ -f "$S/enabled" ] ;;
  is-failed) exit 1 ;;
esac`,
    );
  });
  afterEach(() => h.dispose());

  it("is made before the first start, is the game user's alone, and is shown nowhere", async () => {
    expect((await inspect()).firstPassword).toBe("preset");
    const { scripts, result } = apply(await inspect());
    expect(result.status, result.stderr).toBe(0);
    const password = passwordOf(h.read(secrets));
    if (password === undefined) throw new Error("No password was made.");
    expect(passwordOf(h.read("/state/at-start"))).toBe(password);
    expect(statSync(h.native(secrets)).mode & 0o777).toBe(0o600);
    for (const text of [
      result.stdout,
      result.stderr,
      h.read("/state/commands"),
      h.calls().join("\n"),
      JSON.stringify(scripts),
    ])
      expect(text).not.toContain(password);
    expect(run(scripts.verify).status).toBe(0);
    // The plan is made again: nothing changes, also with the same step.
    const next = stepOf(await inspect());
    expect(next.params).not.toHaveProperty("firstPassword");
    expect(next.state).toBe("in-place");
    expect(run(scripts.check).stdout).toContain("state=in-place");
    expect(run(scripts.apply).status).toBe(0);
    expect(passwordOf(h.read(secrets))).toBe(password);
  });

  it("differs from server to server", () => {
    expect(apply().result.status).toBe(0);
    const one = passwordOf(h.read(secrets));
    h.write(secrets, "");
    expect(apply().result.status).toBe(0);
    expect(passwordOf(h.read(secrets))).not.toBe(one);
  });

  it("stops a running game, keeps the file's other lines and starts it again", async () => {
    expect(apply().result.status).toBe(0);
    h.write(secrets, 'servername="mine"\nadminpassword="CHANGE_ME"');
    h.write("/state/public", "");
    const current = await inspect();
    expect(current).toMatchObject({ firstPassword: "preset", firstPasswordRunning: true });
    const { scripts, result } = apply(current);
    expect(result.status, result.stderr).toBe(0);
    const calls = h.calls();
    const stop = calls.lastIndexOf("systemctl stop opscrew-gamesrv-pz.service");
    expect(stop).toBeGreaterThan(-1);
    expect(calls.lastIndexOf("systemctl enable --now opscrew-gamesrv-pz.service")).toBeGreaterThan(
      stop,
    );
    expect(h.read(secrets)).toMatch(
      new RegExp(
        `^servername="mine"\nadminpassword="CHANGE_ME"\n${FIRST_PASSWORD_BEGIN}\nadminpassword="[A-Za-z0-9]{32}"\n${FIRST_PASSWORD_END}\n$`,
      ),
    );
    expect(run(scripts.verify).status).toBe(0);
    h.write("/state/public", "");
    expect(run(scripts.verify).stderr).toContain("still runs with a first password");
  });

  it.each([
    ["common.cfg", 'adminpassword="mine"\n'],
    ["secrets-common.cfg", "  export adminpassword='mine' # my own\n"],
    ["pzserver.cfg", "adminpassword=mine\r\n"],
    ["pzserver.cfg", 'adminpassword="CHANGE_ME_2"\n'],
    ["pzserver.cfg", 'port=1; adminpassword="mine"\n'],
    ["pzserver.cfg", 'adminpassword="mine" # not adminpassword="CHANGE_ME"\n'],
    ["secrets-pzserver.cfg", `adminpassword="\${mine}"\n`],
  ])("leaves the owner's own value in %s (%j)", async (file, text) => {
    expect(apply({ firstPassword: "preset" }).result.status).toBe(0);
    h.write(secrets, "");
    h.write(`${dir}/${file}`, text);
    expect((await inspect()).firstPassword).toBe("set");
    // Also when the plan was made before the owner wrote it.
    expect(apply().result.status).toBe(0);
    expect(h.read(`${dir}/${file}`)).toBe(text);
    expect(h.read(secrets) ?? "").not.toContain(FIRST_PASSWORD_BEGIN);
  });

  it.each([
    ["adminpassword=CHANGE_ME\n", "preset"],
    ["adminpassword='CHANGE_ME'; # todo\n", "preset"],
    ['# adminpassword="mine"\n', "preset"],
    ['adminpassword="mine"\nadminpassword="CHANGE_ME"\n', "preset"],
    ['adminpassword=""\n', "empty"],
    ["adminpassword=\n", "empty"],
    ['adminpassword="mine"\nadminpassword=""\n', "empty"],
    ['adminpassword="NOT SET"\n', "placeholder"],
    ["adminpassword='NOT'\n", "placeholder"],
    ['adminpassword="NOTHING"\n', "set"],
    // A comment never counts, and what isn't one plain value is never replaced.
    ["port=1 # old adminpassword=foo\n", "preset"],
    ['port="1"; # adminpassword="CHANGE_ME"\n', "preset"],
    ['port="1 # 2" adminpassword=foo\n', "unclear"],
    ['port=1; adminpassword="CHANGE_ME"\n', "unclear"],
    ['adminpassword="CHANGE_ME" port=2\n', "unclear"],
    ['adminpassword="" port=2\n', "unclear"],
    ['adminpassword="mine" port=2\n', "set"],
    ['adminpassword+="x"\n', "unclear"],
    ['port=1; adminpassword+="x"\n', "unclear"],
    ['adminpassword+="x"\nadminpassword="mine"\n', "set"],
    ['myadminpassword="x"\n', "preset"],
  ])("reads %j as %s", async (text, state) => {
    h.write(`${dir}/_default.cfg`, 'adminpassword="CHANGE_ME"\n');
    h.write(secrets, text);
    expect((await inspect()).firstPassword).toBe(state);
  });

  it.each([
    ["an empty one", 'adminpassword=""\n'],
    ["none", "# nothing\n"],
  ])("is made in place of %s, which stays in the file above it", async (_, text) => {
    expect(apply().result.status).toBe(0);
    h.write(`${dir}/_default.cfg`, 'port="16261"\n');
    h.write(secrets, text);
    const { scripts, result } = apply(await inspect());
    expect(result.status, result.stderr).toBe(0);
    expect(h.read(secrets)?.startsWith(text)).toBe(true);
    expect(passwordOf(h.read(secrets))).toBeDefined();
    expect(run(scripts.verify).status).toBe(0);
  });

  it.each([
    ["the write", "sync"],
    ["the rename", "mv"],
  ])("leaves the old file as it was when %s is cut off", (_, tool) => {
    expect(apply().result.status).toBe(0);
    h.write(secrets, 'servername="mine"\n');
    h.stub(tool, `case "$*" in *opscrew-first*) exit 1 ;; esac\nexec /usr/bin/${tool} "$@"`);
    expect(apply().result.status).not.toBe(0);
    expect(h.read(secrets)).toBe('servername="mine"\n');
  });

  it.each([
    ["-adminpassword CHANGE_ME", true],
    ["-servername x -adminpassword NOT SET", true],
    ["adminpwd=NOT SET epicsettings=false serverpassword=", true],
    ["+rcon.password  +server.tags", true],
    ["-Rcon -RconPassword= -RconListenPort=1", true],
    ["--rcon-password NOT SET", true],
    ["-webpassword  -webport 8080", true],
    ["-adminpassword NOTmine4", false],
    ["adminpwd=mine4 serverpassword= ip=0.0.0.0", false],
  ])("finds a game running with %j: %s", (args, found) => {
    const quoted = /pgrep -u "\$GAME_USER" -f '([^']+)'/.exec(FIRST_PASSWORD_FUNCTIONS)?.[1];
    if (quoted === undefined) throw new Error("No pattern.");
    const grep = spawnSync("grep", ["-Eq", "--", quoted], { input: `./start ${args}\n` });
    expect(grep.status === 0).toBe(found);
  });

  it("writes nothing beside the agent's RCON settings", async () => {
    const block = `# OpsCrew writes these for the game's RCON. Don't change them.\nadminpassword="abc"\n# End of OpsCrew's RCON settings.\n`;
    h.write(secrets, block);
    expect((await inspect()).firstPassword).toBe("set");
    h.write(secrets, `${block}adminpassword="CHANGE_ME"\n`);
    expect((await inspect()).firstPassword).toBe("unclear");
    const { result } = apply();
    expect(result.stderr).toContain("could not tell whether adminpassword");
    expect(h.read(secrets)).toBe(`${block}adminpassword="CHANGE_ME"\n`);
  });

  it("follows no link, and starts no game it could not secure", async () => {
    h.write("/state/target", "root's file\n");
    mkdirSync(h.native(dir), { recursive: true });
    symlinkSync(h.native("/state/target"), h.native(secrets));
    expect((await inspect()).firstPassword).toBe("unclear");
    expect(apply().result.status).not.toBe(0);
    expect(h.read("/state/target")).toBe("root's file\n");
    expect(h.calls()).not.toContain("systemctl enable --now opscrew-gamesrv-pz.service");
  });

  it("starts a game it stopped again when the file can't be written", () => {
    expect(apply().result.status).toBe(0);
    h.write(secrets, `${FIRST_PASSWORD_BEGIN}\nadminpassword="CHANGE_ME"\n`);
    const { result } = apply();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not write a new first password");
    expect(h.calls().at(-1)).toBe("systemctl start opscrew-gamesrv-pz.service");
  });
});
