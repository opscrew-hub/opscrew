import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import type { RemoteRunOptions } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { stdinOf } from "./apply";
import { hostPlanHash } from "./hash";
import { inspectLinuxGsm, type LinuxGsmFacts, linuxGsmStepScripts, planLinuxGsm } from "./linuxgsm";
import {
  nextSteamUpdate,
  STEAM_LOGIN_BEGIN,
  STEAM_LOGIN_END,
  STEAM_UPDATE_COMMAND,
  type SteamLogin,
  steamMessages,
  steamValueIssue,
} from "./linuxgsm-steam";
import { planSteamGuardLogin, steamGuardStepScripts } from "./linuxgsm-steam-plan";
import { nativeAgentScripts } from "./native-game-agent";
import { stepScripts } from "./steps";
import type { HostStep } from "./types";

/**
 * A stand-in for LinuxGSM: its launcher reads the config as LinuxGSM does, last the secrets file,
 * and tries a refused login again and again. Nothing here talks to Steam.
 */
const bootstrap = `#!/bin/sh
set -eu
cat > "$1" <<'LAUNCHER'
#!/bin/bash
steamuser=username
steampass=password
. "$HOME/lgsm/config-lgsm/arma3server/secrets-arma3server.cfg"
printf '%s\\n%s\\n' "$steamuser" "$steampass" > "$S/seen"
echo "$*" >> "$S/launcher-args"
mkdir -p serverfiles
if [ -s "$S/says" ]; then
  for try in 1 2 3 4 5 6 7 8 9 10 11; do
    echo try >> "$S/tries"
    echo "Logging in user '$steamuser' with $steampass"
    cat "$S/says"
    /bin/sleep 1
  done
  exit 1
fi
[ ! -e "$S/quiet" ] || exit 1
echo installed > serverfiles/game
LAUNCHER
chmod +x "$1"
`;

const options = {
  app: "arma",
  enabled: true,
  serverScript: "arma3server",
  linuxgsmUrl:
    "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
  linuxgsmSha256: sha256Hex(bootstrap),
  steamLogin: true,
} as const;
const home = "/srv/gamesrv/arma";
const configDir = `${home}/lgsm/config-lgsm/arma3server`;
const secretsFile = `${configDir}/secrets-arma3server.cfg`;
const login: SteamLogin = { user: "games_server.1", password: "plain-words 42" };

const stepOf = (current?: LinuxGsmFacts): HostStep => {
  const [step] = planLinuxGsm({ ...options, ...(current ? { current } : {}) }).steps;
  if (!step) throw new Error("Expected a step");
  return step;
};
const inputOf = (value: SteamLogin) =>
  stdinOf(["steamUser", "steamPassword"], {
    steamUser: value.user,
    steamPassword: value.password,
  });

describe("the values of a game's Steam login (#636)", () => {
  it.each(["a'b", "$(id)", "`id`", "a\\", "#*?!~", "čšž 漢字", "x y"])(
    "takes the password %j",
    (value) => expect(steamValueIssue("password", value)).toBeUndefined(),
  );
  it.each(["", "a\nb", "a\rb", "a\tb", "a\0b", "a\u2028b", 'a"b', "+quit", "-x", " a", "a "])(
    "refuses the password %j without repeating it",
    (value) => {
      const issue = steamValueIssue("password", value);
      expect(issue).toBeDefined();
      if (value.length > 2) expect(issue).not.toContain(value);
    },
  );
  it("takes names and codes of Steam's form only", () => {
    expect(steamValueIssue("user", "games_server.1")).toBeUndefined();
    for (const user of ["", "a b", "a\nb", "-a", "a'b", "username", "anonymous"]) {
      expect(steamValueIssue("user", user)).toBeDefined();
    }
    expect(steamValueIssue("code", "AB12C")).toBeUndefined();
    for (const code of ["", "AB 12", "AB12C\n", 'A"B1C', "123"]) {
      expect(steamValueIssue("code", code)).toBeDefined();
    }
  });
});

describe("the plan of a game with a Steam login (#636)", () => {
  it("says that the login is written, to which file, and holds no value", () => {
    const step = stepOf();
    expect(step.params.steamLogin).toBe("written");
    expect(step.title).toContain(`write the game's Steam login to ${secretsFile}`);
    const scripts = linuxGsmStepScripts(step);
    expect(scripts.secrets).toEqual({ names: ["steamUser", "steamPassword"], required: true });
    expect(JSON.stringify([step, scripts])).not.toContain(login.password);
  });

  it("asks for no value and is another plan once the server has the login", () => {
    const facts = { steamLogin: "same" } as LinuxGsmFacts;
    const step = stepOf(facts);
    expect(step.params.steamLogin).toBe("kept");
    expect(linuxGsmStepScripts(step).secrets).toBeUndefined();
    expect(step.title).not.toContain("Steam login");
    expect(stepOf({ ...facts, steamLogin: "different" }).params.steamLogin).toBe("written");
    expect(hostPlanHash(planLinuxGsm({ ...options, current: facts }))).not.toBe(
      hostPlanHash(planLinuxGsm({ ...options, current: { ...facts, steamLogin: "different" } })),
    );
  });

  it("leaves a game without a Steam login as it was", () => {
    const { steamLogin: _, ...plain } = options;
    const plan = planLinuxGsm({ ...plain, serverScript: "vhserver" });
    const [step] = plan.steps;
    if (!step) throw new Error("Expected a step");
    const removal = planLinuxGsm({ app: "arma", enabled: false }).steps[0];
    if (!removal) throw new Error("Expected a removal");
    for (const item of [step, removal]) {
      expect(JSON.stringify(item)).not.toMatch(/steam ?login/i);
      const scripts = linuxGsmStepScripts(item);
      expect(scripts.secrets).toBeUndefined();
      expect(JSON.stringify(scripts)).not.toMatch(/steam_(?:read|run|write|each)|STEAM_/);
    }
  });

  it("has a plan of its own for the Steam Guard code, without the code or the login", () => {
    const plan = planSteamGuardLogin("arma");
    expect(plan.steps.map((step) => [step.id, step.state])).toEqual([["steam-login", "change"]]);
    expect(hostPlanHash(plan)).toMatch(/^[0-9a-f]{64}$/);
    const step = plan.steps[0] as HostStep;
    const scripts = stepScripts(plan, step);
    expect(scripts.secrets).toEqual({
      names: ["steamUser", "steamPassword", "steamGuardCode"],
      required: true,
    });
    expect(() =>
      steamGuardStepScripts({ ...step, params: { ...step.params, home: "/etc" } }),
    ).toThrow(/invalid/);
  });

  it("gives every shell script plain POSIX syntax", () => {
    const plan = planSteamGuardLogin("arma");
    const removal = planLinuxGsm({ app: "arma", enabled: false, dropSteamLogin: true }).steps[0];
    // A migration from Docker: the login is written after the seed.
    const seeded = planLinuxGsm({ ...options, seedFrom: "m-20261217-1a2b3c" }).steps[0];
    expect(linuxGsmStepScripts(seeded as HostStep).apply).toContain("| steam_write");
    for (const scripts of [
      linuxGsmStepScripts(stepOf()),
      linuxGsmStepScripts(stepOf({ steamLogin: "same" } as LinuxGsmFacts)),
      linuxGsmStepScripts(seeded as HostStep),
      linuxGsmStepScripts(removal as HostStep),
      stepScripts(plan, plan.steps[0] as HostStep),
    ]) {
      for (const script of [scripts.check, scripts.apply, scripts.verify]) {
        const parsed = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
        expect(parsed.stderr).toBe("");
        expect(parsed.status).toBe(0);
      }
    }
  });
});

// The scripts need GNU tools and real file modes.
const supported = process.platform === "linux" && BASH_AVAILABLE;

describe.skipIf(!supported)("the Steam login on the server (Linux)", () => {
  let h: ShellHarness;
  const run = (script: string, input?: string) =>
    h.run(
      script.replace(/\/etc\/sudoers\.d|\/usr\/local\/libexec|\/tmp\/opscrew-lgsm\./g, (path) =>
        h.posix(path),
      ),
      input,
    );
  let sent: string[] = [];
  const remote = {
    host: "localhost",
    run: async (command: string, opts?: RemoteRunOptions) => {
      sent.push(command);
      const result = run(command, opts?.input);
      return { ...result, exitCode: result.status ?? 1, timedOut: false };
    },
  };
  const inspect = (value?: SteamLogin | "needed") =>
    inspectLinuxGsm(remote, "arma", "arma3server", "root", undefined, undefined, value);
  /** As a removal looks, which no longer knows which game it was. */
  const inspectAny = () => inspectLinuxGsm(remote, "arma", undefined, "root");
  const apply = (value: SteamLogin, current?: LinuxGsmFacts) => {
    const scripts = linuxGsmStepScripts(stepOf(current));
    return { scripts, result: run(scripts.apply, inputOf(value)) };
  };
  const mode = (path: string) => statSync(h.native(path)).mode & 0o777;

  beforeEach(() => {
    sent = [];
    h = new ShellHarness();
    for (const dir of ["/etc/systemd/system", "/etc/sudoers.d", "/etc/opscrew/gamesrv", "/tmp"]) {
      h.write(`${dir}/.keep`, "");
    }
    h.write("/state/bootstrap", bootstrap);
    h.stub("curl", 'while [ "$1" != -o ]; do shift; done; cp "$S/bootstrap" "$2"');
    for (const name of ["apt-get", "docker", "visudo", "crontab"]) h.stub(name, "exit 0");
    h.stub("dpkg", 'if [ "$1" = --print-architecture ]; then echo amd64; fi');
    h.stub("id", "echo 42", { log: false });
    h.stub("pgrep", "exit 1", { log: false });
    h.stub(
      "stat",
      `if [ "$2" = %s ]; then exec /usr/bin/stat "$@"; fi
case "$3" in
  */secrets-*.cfg) echo "42:42:$(/usr/bin/stat -c %a "$3")" ;;
  */.tmux) echo 42:42:700 ;;
  */libexec/opscrew-linuxgsm-journal-*) echo 0:0:755 ;;
  */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
  *) echo 42:42:750 ;;
esac`,
      { log: false },
    );
    h.stub(
      "runuser",
      `[ "$1" = -u ] && [ "$2" = gamesrv-arma ] && [ "$3" = -- ] || exit 12
export USER="$2" HOME="${h.posix(home)}" S
shift 3
printf 'runuser %s\\n' "$*" >> "$S/commands"
exec "$@"`,
      { log: false },
    );
    h.stub(
      "systemctl",
      `case "$1" in
  enable) touch "$S/enabled" "$S/active" ;;
  disable) rm -f "$S/enabled" ;;
  stop)
    case "$2" in
      opscrew-game-update-arma.service)
        [ ! -e "$S/updating" ] || [ -e "$S/stuck" ] || rm -f "$S/updating"
        ;;
      *) rm -f "$S/active" ;;
    esac
    ;;
  show) case "$*" in *opscrew-game-update-*) if [ -e "$S/updating" ]; then echo deactivating; else echo inactive; fi ;; esac ;;
  is-active) [ -f "$S/active" ] ;;
  is-enabled) [ -f "$S/enabled" ] ;;
  is-failed) exit 1 ;;
esac`,
    );
  });
  afterEach(() => h.dispose());

  it.each([
    "plain-words 42",
    "it's '' quoted'",
    "'; touch $S/pwned; '",
    "$(touch $S/pwned)`touch $S/pwned`$S",
    "back\\slash\\n%s%n\\",
    "#*?[a]!~&|;<>",
    "čšž 漢字",
  ])("writes the password %j so that LinuxGSM reads it back as it is", async (password) => {
    const value = { user: login.user, password };
    const { scripts, result } = apply(value);
    expect(result.status, result.stderr).toBe(0);
    expect(h.read("/state/seen")).toBe(`${value.user}\n${password}\n`);
    expect(h.exists("/state/pwned")).toBe(false);
    expect(mode(secretsFile)).toBe(0o600);
    expect(h.read("/state/launcher-args")).toBe("auto-install\n");
    // On no command line of ours, and in nothing we print.
    expect(h.read("/state/commands")).not.toContain(password);
    expect(h.calls().join("\n")).not.toContain(password);
    expect(result.stdout + result.stderr).not.toContain(password);
    expect(run(scripts.verify).status).toBe(0);
    // The plan is made again: nothing changes, and the step asks for no value.
    const current = await inspect(value);
    expect(current.steamLogin).toBe("same");
    expect(sent.join("\n")).not.toContain(password);
    const next = stepOf(current);
    expect(next.state).toBe("in-place");
    expect(run(linuxGsmStepScripts(next).check).stdout).toContain("state=in-place");
  });

  it("notices a changed login and writes it without installing the game again", async () => {
    h.write(secretsFile, 'servername="mine"\n');
    expect(apply(login).result.status).toBe(0);
    const changed = { ...login, password: "another one" };
    const current = await inspect(changed);
    expect(current.steamLogin).toBe("different");
    expect(stepOf(current).state).toBe("change");
    const { scripts, result } = apply(changed, current);
    expect(result.status, result.stderr).toBe(0);
    expect(run(scripts.verify).status).toBe(0);
    expect((await inspect(changed)).steamLogin).toBe("same");
    const text = h.read(secretsFile) ?? "";
    expect(text.startsWith('servername="mine"\n')).toBe(true);
    expect(text.split(STEAM_LOGIN_BEGIN)).toHaveLength(2);
    expect(text).not.toContain(login.password);
    expect(h.read("/state/launcher-args")).toBe("auto-install\n");
  });

  it("notices a file others can read, and lines after the login that would win over it", async () => {
    expect(apply(login).result.status).toBe(0);
    chmodSync(h.native(secretsFile), 0o644);
    expect((await inspect(login)).steamLogin).toBe("different");
    const kept = linuxGsmStepScripts(stepOf({ steamLogin: "same" } as LinuxGsmFacts));
    expect(run(kept.check).stdout).toContain("state=change");
    expect(run(kept.verify).stderr).toContain("others can read it");
    chmodSync(h.native(secretsFile), 0o600);
    expect((await inspect(login)).steamLogin).toBe("same");
    h.write(secretsFile, `${h.read(secretsFile)}steamuser="username"\n`);
    expect((await inspect(login)).steamLogin).toBe("different");
    expect((await inspect("needed")).steamLogin).toBe("present");
  });

  it("follows no link the game's user puts in the file's place or on the way to it", async () => {
    h.write("/state/target", "root's file\n");
    mkdirSync(h.native(configDir), { recursive: true });
    symlinkSync(h.native("/state/target"), h.native(secretsFile));
    expect((await inspect(login)).steamLogin).toBe("unreadable");
    const { result } = apply(login);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("it is a link");
    expect(result.stderr).not.toContain(login.password);
    expect(h.read("/state/target")).toBe("root's file\n");
  });

  it("follows no link of a config folder either", () => {
    mkdirSync(h.native("/state/elsewhere"), { recursive: true });
    mkdirSync(h.native(`${home}/lgsm`), { recursive: true });
    symlinkSync(h.native("/state/elsewhere"), h.native(`${home}/lgsm/config-lgsm`));
    expect(apply(login).result.status).not.toBe(0);
    expect(h.exists("/state/elsewhere/arma3server")).toBe(false);
  });

  it("writes nothing when the values don't arrive", () => {
    const result = run(linuxGsmStepScripts(stepOf()).apply, "only-one\n");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("did not reach the server");
    expect(h.exists(secretsFile)).toBe(false);
  });

  it.each([
    ["FAILED (Invalid Password)", "wrong"],
    ["FAILED (Account Logon Denied)", "guard"],
    ["FAILED (Two-factor code mismatch)", "guard"],
    ["This computer has not been authenticated for your account using Steam Guard.", "guard"],
    ["FAILED (Rate Limit Exceeded)", "limited"],
    ["ERROR! Failed to install app '233780' (No subscription)", "license"],
    ["* Nuclear Dawn game content requires a Steam account that owns Nuclear Dawn.", "license"],
    ["* The Steam account must own STAR WARS Battlefront (Classic, 2004).", "license"],
    ["Steam login not set. Update steamuser in x", "missing"],
  ] as const)("ends the install at Steam's %j with its own message", (says, key) => {
    h.write("/state/says", `${says}\n`);
    const { result } = apply(login);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(steamMessages("run `opscrew provision` again")[key]);
    // Neither what the installer printed nor ten more logins, which would block the address.
    expect(result.stderr).not.toContain(login.password);
    expect(result.stderr).not.toContain("Logging in user");
    expect((h.read("/state/tries") ?? "").split("\n").length).toBeLessThanOrEqual(3);
    expect(h.calls()).not.toContain("systemctl enable --now opscrew-gamesrv-arma.service");
  });

  it("goes on with an unfinished install once the login is right", async () => {
    h.write("/state/says", "FAILED (Invalid Password)\n");
    expect(apply(login).result.status).not.toBe(0);
    h.write("/state/says", "");
    const right = { ...login, password: "the right one" };
    const { result } = apply(right, await inspect(right));
    expect(result.status, result.stderr).toBe(0);
    expect(h.read("/state/seen")).toBe(`${right.user}\n${right.password}\n`);
  });

  it("keeps LinuxGSM's own failure when Steam said nothing", () => {
    h.write("/state/quiet", "");
    const { result } = apply(login);
    expect(result.stderr).toContain("LinuxGSM auto-install failed (exit 1)");
  });

  it("takes the login out when the game goes and its files stay", async () => {
    h.write(secretsFile, 'servername="mine"\n');
    expect(apply(login).result.status).toBe(0);
    const current = await inspectAny();
    expect(current.steamLogin).toBe("present");
    const [removal] = planLinuxGsm({
      app: "arma",
      enabled: false,
      dropSteamLogin: true,
      current,
    }).steps;
    if (!removal) throw new Error("Expected a removal");
    expect(removal.title).toContain("without the game's Steam login");
    expect(removal.title).toContain("the one SteamCMD remembers");
    // Where Steam's folder can be; what else is in it stays.
    const remembered = [".local/share/Steam", ".steam/steamcmd", "Steam"].map(
      (folder) => `${home}/${folder}/config/config.vdf`,
    );
    for (const file of remembered) h.write(file, "the token");
    h.write(`${home}/.steam/steamcmd/config/other.vdf`, "other\n");
    const scripts = linuxGsmStepScripts(removal);
    expect(run(scripts.check).stdout).toContain("state=change");
    const result = run(scripts.apply);
    expect(result.status, result.stderr).toBe(0);
    expect(h.read(secretsFile)).toBe('servername="mine"\n');
    expect(h.read(`${home}/serverfiles/game`)).toBe("installed\n");
    for (const file of remembered) expect(h.exists(file)).toBe(false);
    expect(h.read(`${home}/.steam/steamcmd/config/other.vdf`)).toBe("other\n");
    expect(run(scripts.verify).status).toBe(0);
    expect(run(scripts.check).stdout).toContain("state=in-place");
    expect((await inspectAny()).steamLogin).toBe("absent");
  });

  it("stops a running update before it deletes the login SteamCMD remembers", () => {
    expect(apply(login).result.status).toBe(0);
    const remembered = `${home}/.local/share/Steam/config/config.vdf`;
    h.write(remembered, "the token");
    h.write("/state/updating", "");
    h.write("/state/stuck", "");
    const [removal] = planLinuxGsm({ app: "arma", enabled: false, dropSteamLogin: true }).steps;
    const scripts = linuxGsmStepScripts(removal as HostStep);
    const refused = run(scripts.apply);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("An update of the game still runs");
    expect(h.exists(remembered)).toBe(true);
    expect(h.read(secretsFile)).toContain(STEAM_LOGIN_BEGIN);
    unlinkSync(h.native("/state/stuck"));
    const result = run(scripts.apply);
    expect(result.status, result.stderr).toBe(0);
    expect(h.calls()).toContain("systemctl stop opscrew-game-update-arma.service");
    expect(h.exists(remembered)).toBe(false);
    expect(run(scripts.verify).status).toBe(0);
  });

  it("deletes SteamCMD's remembered login through no link, and says so", () => {
    expect(apply(login).result.status).toBe(0);
    h.write("/state/elsewhere/config.vdf", "not the game's\n");
    mkdirSync(h.native(`${home}/.local/share/Steam`), { recursive: true });
    symlinkSync(h.native("/state/elsewhere"), h.native(`${home}/.local/share/Steam/config`));
    const [removal] = planLinuxGsm({ app: "arma", enabled: false, dropSteamLogin: true }).steps;
    const scripts = linuxGsmStepScripts(removal as HostStep);
    const result = run(scripts.apply);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is behind a link");
    expect(h.read("/state/elsewhere/config.vdf")).toBe("not the game's\n");
    expect(run(scripts.verify).stderr).toContain("The login SteamCMD remembers is still");
    // The block still marks the login, so the next run goes on once the link is gone.
    expect(h.read(secretsFile)).toContain(STEAM_LOGIN_BEGIN);
    unlinkSync(h.native(`${home}/.local/share/Steam/config`));
    expect(run(scripts.apply).status).toBe(0);
    expect(run(scripts.verify).status).toBe(0);
  });

  describe("the Steam Guard step", () => {
    const plan = planSteamGuardLogin("arma");
    const scripts = stepScripts(plan, plan.steps[0] as HostStep);
    const code = "AB12C";
    const input = stdinOf(["steamUser", "steamPassword", "steamGuardCode"], {
      steamUser: login.user,
      steamPassword: login.password,
      steamGuardCode: code,
    });
    const steamcmd = `${home}/.steam/steamcmd/steamcmd.sh`;
    beforeEach(() => {
      // SteamCMD's stand-in: keeps its arguments and script, and says what the test wrote.
      h.write(
        steamcmd,
        `#!/bin/sh
echo "$*" >> "$S/steamcmd-args"
cp "$2" "$S/steamcmd-script"
[ ! -s "$S/says" ] || cat "$S/says"
[ ! -e "$S/refuse" ] || exit 5
`,
      );
      chmodSync(h.native(steamcmd), 0o755);
    });

    it("logs in once, with nothing on a command line and nothing left behind", () => {
      // Steam asks first and takes the code then: the question alone is no refusal.
      h.write("/state/says", "Steam Guard code:\nOK\n");
      const result = run(scripts.apply, input);
      expect(result.status, result.stderr).toBe(0);
      expect(h.read("/state/steamcmd-script")).toContain(
        `login "${login.user}" "${login.password}" "${code}"\nquit\n`,
      );
      expect(h.read("/state/steamcmd-args")).toBe(
        `+runscript ${h.posix("/run/opscrew-steam-login-arma/login.txt")}\n`,
      );
      for (const secret of [login.password, code]) {
        expect(h.read("/state/commands")).not.toContain(secret);
        expect(result.stdout + result.stderr).not.toContain(secret);
      }
      expect(h.exists("/run/opscrew-steam-login-arma")).toBe(false);
      expect(run(scripts.verify).status).toBe(0);
    });

    it.each([
      ["FAILED (Invalid Login Auth Code)", "Steam did not take the Steam Guard code"],
      ["FAILED (Invalid Password)", "the user name or the password is wrong"],
      ["FAILED (Rate Limit Exceeded)", "after too many attempts"],
      ["something else", "SteamCMD could not log in (exit 5)"],
    ])("says what Steam's %j means and removes its folder", (says, message) => {
      h.write("/state/says", `${says}\n`);
      h.write("/state/refuse", "");
      const result = run(scripts.apply, input);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toContain(login.password);
      expect(h.exists("/run/opscrew-steam-login-arma")).toBe(false);
    });

    it("sends the user to provision while the game or SteamCMD isn't there", () => {
      unlinkSync(h.native(steamcmd));
      const result = run(scripts.apply, input);
      expect(result.stderr).toContain("SteamCMD isn't on this server yet. Run `opscrew provision`");
      h.stub("id", "exit 1");
      expect(run(scripts.apply, input).stderr).toContain("The game isn't installed");
    });

    it("finds out why an update failed when LinuxGSM says nothing", () => {
      h.write(
        secretsFile,
        `${STEAM_LOGIN_BEGIN}\nsteamuser='a_b'\nsteampass='it'\\''s'\n${STEAM_LOGIN_END}\n`,
      );
      h.write(`${home}/arma3server`, '#!/bin/sh\n[ ! -e "$S/refuse" ] || exit 1\n');
      chmodSync(h.native(`${home}/arma3server`), 0o755);
      const update = (server = "arma3server") =>
        spawnSync("bash", ["-c", STEAM_UPDATE_COMMAND, "opscrew", server, h.native(secretsFile)], {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", HOME: h.native(home), S: h.native("/state") },
        });
      const good = update();
      expect([good.status, good.stdout, good.stderr]).toEqual([0, "", ""]);
      h.write("/state/refuse", "");
      h.write("/state/says", "FAILED (Two-factor code mismatch)\n");
      expect(update().status).toBe(62);
      expect(h.read("/state/steamcmd-script")).toContain('login "a_b" "it\'s"\n');
      h.write("/state/says", "network is down\n");
      expect(update().status).toBe(1);
      // These two download from elsewhere: a login could only blame Steam for nothing.
      const logins = h.read("/state/steamcmd-args");
      h.write("/state/says", "FAILED (Two-factor code mismatch)\n");
      for (const server of ["jk3server", "bfeserver"]) {
        h.write(`${home}/${server}`, "#!/bin/sh\nexit 1\n");
        chmodSync(h.native(`${home}/${server}`), 0o755);
        expect(update(server).status).toBe(1);
      }
      expect(h.read("/state/steamcmd-args")).toBe(logins);
    });

    it.each([
      ["FAILED (Two-factor code mismatch)", 62],
      ["FAILED (Invalid Password)", 61],
      ["FAILED (Rate Limit Exceeded)", 64],
    ])("makes no login of its own once the update said %j", (says, code) => {
      h.write(secretsFile, "steamuser='a_b'\nsteampass='c'\n");
      h.write(`${home}/arma3server`, `#!/bin/sh\necho '${says}'\nexit 1\n`);
      chmodSync(h.native(`${home}/arma3server`), 0o755);
      const result = spawnSync(
        "bash",
        ["-c", STEAM_UPDATE_COMMAND, "opscrew", "arma3server", h.native(secretsFile)],
        {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", HOME: h.native(home), S: h.native("/state") },
        },
      );
      expect(result.status).toBe(code);
      expect(h.exists("/state/steamcmd-args")).toBe(false);
    });
  });
});

describe("the agent's update of a game with a Steam login (#636)", () => {
  const agent = (steamLogin?: true) => ({
    script: "// deployed native agent\n",
    boundsJson: JSON.stringify({
      schemaVersion: 1,
      app: "arma",
      service: "opscrew-gamesrv-arma.service",
      environment: "prod",
      allowedActions: ["game-update"],
      console: "linuxgsm",
      worldDir: "world",
      backupLimits: { dir: "archives", maxCount: 3, minFreeDiskMb: 100 },
      updateLimits: { requireBackupFirst: true, minFreeDiskMb: 100, minIntervalSeconds: 600 },
    }),
    ...(steamLogin ? { steamLogin } : {}),
  });
  const helperOf = (steamLogin?: true) => {
    const plan = planLinuxGsm({ ...options, nativeAgent: agent(steamLogin) });
    const step = plan.steps.find((item) => item.id !== "linuxgsm");
    if (!step) throw new Error("Expected the agent's step");
    return (nativeAgentScripts(step).payload ?? "")
      .trim()
      .split("\n")
      .map((line) => Buffer.from(line, "base64").toString())
      .find((text) => text.startsWith("#!/bin/sh") && text.includes("--backup-before-update"));
  };

  it("answers with the same messages, as JSON, and never with the output", () => {
    const helper = helperOf(true) ?? "";
    const parsed = spawnSync("sh", ["-n"], { input: helper, encoding: "utf8" });
    expect(parsed.stderr).toBe("");
    for (const message of Object.values(steamMessages("update again"))) {
      // The helper puts the message between JSON quotes, and the agent takes plain ASCII only.
      expect(`${message} ${nextSteamUpdate(86_399)}`).toMatch(/^[ -~]{1,600}$/);
      expect(message).not.toMatch(/["\\]/);
      expect(helper).toContain(message.replaceAll("'", "'\\''"));
    }
    expect(nextSteamUpdate(60)).toContain("1 minute after");
    expect(nextSteamUpdate(90)).toContain("90 seconds after");
    expect(helper).toContain("</dev/null >/dev/null 2>&1");
  });

  it("replies with JSON the agent can read, which says when the next update can start", () => {
    const helper = helperOf(true) ?? "";
    const from = helper.indexOf("\nreason=\n");
    const lines = helper.slice(from, helper.indexOf("\nfi\n", from) + 4);
    const before = { ok: true, backupId: "world-1", buildBefore: "sha256:0" };
    const messages = steamMessages("update again");
    for (const [code, key] of [
      [60, "missing"],
      [61, "wrong"],
      [62, "guard"],
      [63, "license"],
      [64, "limited"],
    ] as const) {
      const script = `set -eu\nbefore=$1\nrc=$2\ntrap 'printf "%s\\n" "$result"' EXIT${lines}`;
      const run = spawnSync("sh", ["-s", "--", JSON.stringify(before), String(code)], {
        input: script,
        encoding: "utf8",
      });
      expect([run.status, run.stderr]).toEqual([1, ""]);
      // A refused update counts for the plan's interval too: 600 seconds here.
      expect(
        run.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([
        before,
        {
          ok: false,
          steam: `${messages[key]} The next update can start 10 minutes after this one did.`,
        },
      ]);
    }
  });

  it("stays as it was for other games", () => {
    expect(helperOf()).not.toMatch(/steam/i);
  });
});
