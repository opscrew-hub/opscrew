import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import {
  inspectLinuxGsm,
  linuxGsmJournalHelperPath,
  linuxGsmJournalSudoersPath,
  linuxGsmStepScripts,
  linuxGsmUnitPath,
  planLinuxGsm,
  renderLinuxGsmJournalHelper,
  renderLinuxGsmJournalSudoers,
  renderLinuxGsmUnit,
} from "./linuxgsm";

// The bootstrapper only creates the launcher. Like LinuxGSM, the launcher creates
// serverfiles before downloading, and can leave files behind when a download fails.
const bootstrap = `#!/bin/sh
set -eu
echo "bootstrap $1" >> "$LOG"
cat > "$1" <<'LAUNCHER'
#!/bin/sh
set -eu
[ "$USER" = gamesrv-arma ] && [ "$PWD" = "$HOME" ] && [ "$TMUX_TMPDIR" = "$HOME/.tmux" ] || exit 10
echo "launcher $*" >> "$LOG"
[ "$*" = auto-install ] || exit 11
mkdir -p serverfiles
echo "untrusted installer output" >&2
case "$(cat "$S/result")" in
  failed) echo partial > serverfiles/part; exit 1 ;;
  empty) exit 0 ;;
esac
echo installed > serverfiles/game
LAUNCHER
chmod +x "$1"
`;

const options = {
  app: "arma",
  enabled: true,
  serverScript: "armarserver",
  linuxgsmUrl:
    "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
  linuxgsmSha256: sha256Hex(bootstrap),
} as const;
const [install] = planLinuxGsm(options).steps;
if (!install) throw new Error("Expected an install step");
const scripts = linuxGsmStepScripts(install);
const home = "/srv/gamesrv/arma";
const start = "systemctl enable --now opscrew-gamesrv-arma.service";

// Match the harness PATH instead of accidentally probing Windows' find.exe.
const hasGnuFind =
  spawnSync("sh", ["-c", "PATH=/usr/bin:/bin; find . -maxdepth 0 -printf x -quit"], {
    encoding: "utf8",
  }).stdout === "x";

const supported = BASH_AVAILABLE && hasGnuFind;

// Windows without developer mode cannot create symbolic links.
const canSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-link-"));
  try {
    symlinkSync(join(dir, "target"), join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
describe.skipIf(!supported)("LinuxGSM host install (requires Bash and GNU find)", () => {
  let h: ShellHarness;
  // Also remap LinuxGSM-specific paths outside the shared harness's directories.
  const run = (script: string) =>
    h.run(
      script.replace(/\/etc\/sudoers\.d|\/usr\/local\/libexec|\/tmp\/opscrew-lgsm\./g, (p) =>
        h.posix(p),
      ),
    );
  const inspect = () =>
    inspectLinuxGsm(
      {
        host: "localhost",
        run: async (command) => {
          const result = run(command);
          return { ...result, exitCode: result.status ?? 1, timedOut: false };
        },
      },
      "arma",
      "armarserver",
    );

  beforeEach(() => {
    h = new ShellHarness();
    h.write("/etc/systemd/system/.keep", "");
    h.write("/etc/sudoers.d/.keep", "");
    h.write("/tmp/.keep", "");
    h.write("/state/bootstrap", bootstrap);
    h.write("/state/result", "ready");
    h.stub("curl", 'while [ "$1" != -o ]; do shift; done; cp "$S/bootstrap" "$2"');
    h.stub("apt-get", "exit 0");
    h.stub("docker", "exit 0");
    h.stub("visudo", "exit 0");
    h.stub("dpkg", 'if [ "$1" = --print-architecture ]; then echo amd64; fi');
    // ShellHarness already stubs flock. Simulate timeout without GNU coreutils.
    h.stub(
      "timeout",
      `[ "$1" = -k ] || exit 13
case "$2 $3" in
  "30s 120m") [ "$(cat "$S/result")" != timeout ] || exit 124 ;;
  "2s 15s") ;;
  *) exit 13 ;;
esac
shift 3
exec "$@"`,
      { log: false },
    );
    h.stub("id", "echo 42");
    h.stub("pgrep", "exit 1", { log: false });
    h.stub(
      "stat",
      `if [ "$2" = %s ]; then wc -c < "$3" | tr -d ' '; exit; fi
case "$3" in
  */.tmux) echo 42:42:700 ;;
  */libexec/opscrew-linuxgsm-journal-*) echo 0:0:755 ;;
  */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
  *) echo 42:42:750 ;;
esac`,
    );
    h.stub("crontab", "exit 0");
    // Commands in the game home run as the game user (runuser sets USER and HOME as su does).
    h.stub(
      "runuser",
      `[ "$1" = -u ] && [ "$2" = gamesrv-arma ] && [ "$3" = -- ] || exit 12
export USER="$2" HOME="${h.posix(home)}" LOG="${h.posix("/calls.log")}" S
shift 3
exec "$@"`,
      { log: false },
    );
    h.stub(
      "systemctl",
      `case "$1" in
  enable) touch "$S/enabled"; [ ! -f "$S/start-failed" ] || exit 1; touch "$S/active" ;;
  disable) rm -f "$S/enabled" ;;
  stop) [ -f "$S/stuck" ] || rm -f "$S/active" ;;
  is-active) [ -f "$S/active" ] ;;
  is-enabled) [ -f "$S/enabled" ] ;;
  is-failed) [ -f "$S/start-failed" ] ;;
esac`,
    );
  });
  afterEach(() => h.dispose());

  it("installs the actual files as the game user before starting, then skips an intact install", async () => {
    const result = run(scripts.apply);
    expect(result.status, result.stderr).toBe(0);
    expect(h.calls().filter((call) => /^(bootstrap|launcher|systemctl enable)/.test(call))).toEqual(
      ["bootstrap armarserver", "launcher auto-install", start],
    );
    expect(result.stderr).not.toContain("untrusted installer output");
    expect(h.read(`${home}/serverfiles/game`)).toBe("installed\n");
    expect(h.read(linuxGsmJournalHelperPath(options.app))).toBe(
      renderLinuxGsmJournalHelper(options.app),
    );
    expect(h.read(linuxGsmJournalSudoersPath(options.app))).toBe(
      renderLinuxGsmJournalSudoers(options.app),
    );
    expect(run(scripts.verify).status).toBe(0);
    expect(run(scripts.check).stdout).toContain("state=in-place");
    expect(planLinuxGsm({ ...options, current: await inspect() }).steps[0]?.state).toBe("in-place");
    // An otherwise intact installation with the old unit needs a new approval.
    const unit = renderLinuxGsmUnit(options);
    const oldUnit = unit.replaceAll("/usr/bin/env SHELL=/bin/bash ", "");
    h.write(linuxGsmUnitPath(options.app), oldUnit);
    const oldParams = { ...install.params, unitSha256: sha256Hex(oldUnit) };
    expect(() => linuxGsmStepScripts({ ...install, params: oldParams })).toThrow(/unitSha256/);
    expect(planLinuxGsm({ ...options, current: await inspect() }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
    h.write(`${home}/serverfiles/game`, "player world");
    h.clearCalls();
    expect(run(scripts.apply).status).toBe(0);
    expect(h.read(linuxGsmUnitPath(options.app))).toBe(unit);
    expect(run(scripts.check).stdout).toContain("state=in-place");
    expect(h.calls()).not.toContain("launcher auto-install");
    expect(h.read(`${home}/serverfiles/game`)).toBe("player world");
  });

  it("reloads systemd and never restarts a running game when only the network ordering changes (093)", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    const ordered = { ...options, afterPrivateNetwork: true };
    const [step] = planLinuxGsm({ ...ordered, current: await inspect() }).steps;
    if (!step) throw new Error("Expected an install step");
    expect(step.state).toBe("change");
    const next = linuxGsmStepScripts(step);
    h.write(`${home}/serverfiles/game`, "player world");
    h.clearCalls();
    const applied = run(next.apply);
    expect(applied.status, applied.stderr).toBe(0);
    const systemctl = h.calls().filter((call) => call.startsWith("systemctl "));
    expect(systemctl).toContain("systemctl daemon-reload");
    expect(systemctl).toContain(start);
    expect(
      systemctl.filter((call) => /\b(stop|restart|try-restart|reload-or-restart)\b/.test(call)),
    ).toEqual([]);
    expect(h.calls()).not.toContain("launcher auto-install");
    expect(h.read(linuxGsmUnitPath(options.app))).toBe(renderLinuxGsmUnit(ordered));
    expect(h.read(`${home}/serverfiles/game`)).toBe("player world");
    expect(run(next.verify).status).toBe(0);
    expect(run(next.check).stdout).toContain("state=in-place");
  });

  it("passes Bash to LinuxGSM even if the service inherits nologin", () => {
    h.write(`${home}/armarserver`, '#!/bin/sh\nprintf "%s %s" "$SHELL" "$1"\n');
    chmodSync(h.native(`${home}/armarserver`), 0o750);
    const commands = renderLinuxGsmUnit(options).matchAll(/^Exec(?:Start|Stop)=(.+)$/gm);
    const output = Array.from(
      commands,
      ([, command]) => run(`SHELL=/usr/sbin/nologin ${command}`).stdout,
    );
    expect(output).toEqual(["/bin/bash start", "/bin/bash stop"]);
  });

  it("keeps a deliberately stopped, enabled unit in place, but detects a disabled unit", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    unlinkSync(h.native("/state/active"));
    h.clearCalls();
    const stopped = await inspect();
    expect(stopped.unitActive).toBe(false);
    expect(planLinuxGsm({ ...options, current: stopped }).steps[0]?.state).toBe("in-place");
    expect(run(scripts.check).stdout).toContain("state=in-place");
    expect(run(scripts.verify).status).not.toBe(0);
    unlinkSync(h.native("/state/enabled"));
    expect(planLinuxGsm({ ...options, current: await inspect() }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
    expect(h.calls()).not.toContain(start);
  });

  it.each(["failed", "empty", "timeout"])(
    "keeps systemd stopped on install result '%s' and retries with the existing launcher",
    (result) => {
      h.write("/state/result", result);
      const first = run(scripts.apply);
      expect(first.status).not.toBe(0);
      expect(first.stderr).toMatch(
        result === "timeout" ? /timed out/i : /game files|auto-install/i,
      );
      expect(first.stderr).not.toContain("untrusted installer output");
      expect(h.calls()).not.toContain(start);
      expect(h.read("/etc/opscrew/gamesrv/arma.installing")).toBe("armarserver\n");
      h.write("/state/result", "ready");
      h.clearCalls();
      const retry = run(scripts.apply);
      expect(retry.status, retry.stderr).toBe(0);
      expect(h.calls()).not.toContain("bootstrap armarserver");
      expect(h.calls()).toContain("launcher auto-install");
      expect(h.calls()).toContain(start);
      expect(h.exists("/etc/opscrew/gamesrv/arma.installing")).toBe(false);
    },
  );

  it("detects a legacy launcher and matching unit with missing files in inspection, check and verify", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    renameSync(h.native(`${home}/serverfiles`), h.native(`${home}/saved`));
    const current = await inspect();
    expect(current.gameFilesPresent).toBe(false);
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
    expect(run(scripts.verify).status).not.toBe(0);
  });

  it("retries a failed start without installing over a legacy game and its launcher", async () => {
    const save = `${home}/serverfiles/saves/world`;
    h.write(save, "existing data");
    h.write(`${home}/armarserver`, "#!/bin/sh\nexit 1\n");
    chmodSync(h.native(`${home}/armarserver`), 0o750);
    h.write("/state/start-failed", "");
    const first = run(scripts.apply);
    expect(first.status).not.toBe(0);
    expect(first.stderr).toContain("Could not start");
    const current = await inspect();
    expect(current.gameFilesPresent).toBe(true);
    expect(current.unitActive).toBe(false);
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
    expect(run(scripts.verify).status).not.toBe(0);
    unlinkSync(h.native("/state/start-failed"));
    const retry = run(scripts.apply);
    expect(retry.status, retry.stderr).toBe(0);
    expect(h.calls()).not.toContain("launcher auto-install");
    expect(h.read(save)).toBe("existing data");
  });

  it("refuses a new launcher over another game's files even on retry", () => {
    const save = `${home}/serverfiles/saves/world`;
    h.write(save, "existing data");
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = run(scripts.apply);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/move.*purgeData/i);
      expect(h.exists(`${home}/armarserver`)).toBe(false);
      expect(h.exists("/etc/opscrew/gamesrv/arma.installing")).toBe(false);
    }
    expect(h.calls()).not.toContain("bootstrap armarserver");
    expect(h.calls()).not.toContain(start);
    expect(h.read(save)).toBe("existing data");
  });

  it("preserves another game's pending installation and partial files", () => {
    h.write(`${home}/serverfiles/part`, "partial");
    h.write("/etc/opscrew/gamesrv/arma.installing", "vhserver\n");
    const result = run(scripts.apply);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unfinished install");
    expect(h.exists(`${home}/armarserver`)).toBe(false);
    expect(h.read("/etc/opscrew/gamesrv/arma.installing")).toBe("vhserver\n");
    expect(h.read(`${home}/serverfiles/part`)).toBe("partial");
    expect(h.calls()).not.toContain(start);
  });

  it("rejects a bad bootstrap digest before generating a launcher or starting the unit", () => {
    h.write("/state/bootstrap", "wrong bytes");
    const result = run(scripts.apply);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/opscrew: .*SHA-256/);
    expect(h.calls()).not.toContain("bootstrap armarserver");
    expect(h.calls()).not.toContain(start);
  });

  it("refuses SteamCMD on arm64 before changing dpkg architectures or installing packages", () => {
    h.stub("dpkg", "echo arm64");
    const result = run(scripts.apply);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/SteamCMD.*amd64/);
    expect(h.calls()).toContain("dpkg --print-architecture");
    expect(h.calls()).not.toContain("dpkg --add-architecture i386");
    expect(h.calls().some((line) => line.startsWith("apt-get "))).toBe(false);
    expect(h.calls()).not.toContain(start);
  });

  it.each(["existing app", "unavailable daemon"])(
    "blocks Docker migration before any mutation on %s",
    (state) => {
      h.stub(
        "docker",
        state === "existing app" ? "echo stopped-container-id" : "echo untrusted >&2; exit 1",
      );
      const result = run(scripts.apply);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(
        state === "existing app" ? /Docker.*migrat/i : /check.*Docker/i,
      );
      expect(result.stderr).not.toMatch(/stopped-container-id|untrusted/);
      expect(h.calls()).toEqual([
        "docker ps -aq --filter label=com.docker.compose.project=arma --filter label=com.docker.compose.service=app",
      ]);
      expect(h.exists(home)).toBe(false);
    },
  );

  it("keeps amd64-only libraries off a non-Steam server", () => {
    const [step] = planLinuxGsm({
      ...options,
      serverScript: "mcserver",
      aptPackages: ["openjdk-25-jre"],
    }).steps;
    if (!step) throw new Error("Expected an install step");
    h.stub("dpkg", "echo arm64");
    const result = run(linuxGsmStepScripts(step).apply);
    expect(result.status, result.stderr).toBe(0);
    const apt = h.calls().find((call) => call.startsWith("apt-get ") && call.includes(" install "));
    expect(apt).toContain("openjdk-25-jre");
    expect(apt).not.toMatch(/lib32gcc-s1|lib32stdc|:i386/);
    expect(h.calls()).not.toContain("dpkg --add-architecture i386");
    expect(h.calls()).toContain("launcher auto-install");
  });

  it("on Ubuntu, installs only with the universe component enabled, which it never enables itself", () => {
    const universe =
      "Enable Ubuntu's universe component (`sudo add-apt-repository universe`) and run `opscrew provision` again.";
    const aptCalls = () => h.calls().filter((call) => /^(apt-get|dpkg --add)/.test(call));
    h.write(
      "/etc/os-release",
      'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\nVERSION_CODENAME=noble\n',
    );
    // Only main, and universe in a comment: nothing changes, and it says what to enable.
    h.write("/etc/apt/sources.list", "# deb http://archive.ubuntu.com/ubuntu noble universe\n");
    h.write(
      "/etc/apt/sources.list.d/ubuntu.sources",
      "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\nSuites: noble\nComponents: main restricted\n",
    );
    const missing = run(scripts.apply);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain(universe);
    expect(aptCalls()).toEqual([]);
    expect(h.read("/etc/apt/sources.list.d/ubuntu.sources")).toContain(
      "Components: main restricted\n",
    );

    // Enabled in the deb822 sources Ubuntu 24.04 ships, or in a one-line sources.list.
    h.write(
      "/etc/apt/sources.list.d/ubuntu.sources",
      "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu\nSuites: noble\nComponents: main restricted universe\n",
    );
    const deb822 = run(scripts.apply);
    expect(deb822.status, deb822.stderr).toBe(0);
    expect(aptCalls().some((call) => call.endsWith(" update"))).toBe(true);
    h.write("/etc/apt/sources.list.d/ubuntu.sources", "Components: main\n");
    h.write(
      "/etc/apt/sources.list",
      "deb [arch=amd64] http://archive.ubuntu.com/ubuntu noble main universe\n",
    );
    const oneLine = run(scripts.apply);
    expect(oneLine.status, oneLine.stderr).toBe(0);
  });

  it("reads Ubuntu's apt sources per stanza, as apt does (#398)", () => {
    h.write("/etc/os-release", "ID=ubuntu\n");
    // Stop right after the check: an arm64 server cannot take this game's i386 libraries.
    h.stub("dpkg", 'if [ "$1" = --print-architecture ]; then echo arm64; fi');
    const cases: [string, string, string, boolean][] = [
      ["lower-case field names", "", "types: deb\ncomponents: main universe\n", true],
      ["no space after the colon", "", "Types: deb\nComponents:universe\n", true],
      ["a continuation line", "", "Types: deb\nComponents: main\n restricted universe\n", true],
      [
        "a later stanza",
        "",
        "Types: deb\nComponents: main\n\nTypes: deb-src deb\nComponents: universe\n",
        true,
      ],
      ["a one-line source", "deb http://archive.ubuntu.com/ubuntu noble universe\n", "", true],
      ["source packages only", "", "Types: deb-src\nComponents: main universe\n", false],
      ["a disabled stanza", "", "Types: deb\nEnabled: no\nComponents: main universe\n", false],
      ["another word for no", "", "Types: deb\nenabled: False\nComponents: universe\n", false],
      ["an enabled stanza", "", "Types: deb\nEnabled: yes\nComponents: universe\n", true],
      [
        "a one-line source with options",
        "deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu.gpg] http://archive.ubuntu.com/ubuntu noble main universe\n",
        "",
        true,
      ],
      ["a comment", "", "Types: deb\n# Components: universe\nComponents: main\n", false],
      [
        "a one-line source package",
        "deb-src http://archive.ubuntu.com/ubuntu noble universe\n",
        "",
        false,
      ],
      [
        "a commented one-line source",
        "# deb http://archive.ubuntu.com/ubuntu noble universe\n",
        "",
        false,
      ],
    ];
    for (const [what, list, sources, enabled] of cases) {
      h.write("/etc/apt/sources.list", list);
      h.write("/etc/apt/sources.list.d/ubuntu.sources", sources);
      const result = run(scripts.apply);
      expect(result.status, what).not.toBe(0);
      expect(result.stderr.includes("Enable Ubuntu's universe component"), what).toBe(!enabled);
      expect(result.stderr.includes("Use an x86-64 (amd64) server"), what).toBe(enabled);
    }
  });

  it("never asks for Ubuntu's universe component on another distribution", () => {
    h.write("/etc/os-release", 'NAME="Debian GNU/Linux"\nID=debian\nVERSION_CODENAME=bookworm\n');
    h.write("/etc/apt/sources.list", "deb http://deb.debian.org/debian bookworm main\n");
    const result = run(scripts.apply);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("universe");
    expect(h.calls().some((call) => call.startsWith("apt-get") && call.endsWith(" update"))).toBe(
      true,
    );
  });

  it("deletes the empty environment file older versions left and keeps it gone", async () => {
    h.write("/etc/opscrew/gamesrv/arma.env", "");
    const result = run(scripts.apply);
    expect(result.status, result.stderr).toBe(0);
    expect(h.exists("/etc/opscrew/gamesrv/arma.env")).toBe(false);
    expect(run(scripts.verify).status).toBe(0);
    h.write("/etc/opscrew/gamesrv/arma.env", "");
    const current = await inspect();
    expect(current.envPresent).toBe(true);
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
    expect(run(scripts.verify).status).not.toBe(0);
  });

  it("hashes only a regular linuxgsm.sh, as the game user", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    expect((await inspect()).linuxgsmSha256).toBe(options.linuxgsmSha256);
    unlinkSync(h.native(`${home}/linuxgsm.sh`));
    h.write(`${home}/linuxgsm.sh/inside`, "not a file");
    const current = await inspect();
    expect(current.linuxgsmSha256).toBeUndefined();
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
    const verified = run(scripts.verify);
    expect(verified.status).not.toBe(0);
    expect(verified.stderr).toContain("linuxgsm.sh is missing.");
  });

  it("leaves a linuxgsm.sh over 1 MiB unhashed, so the inspection still completes (#398)", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    h.write(`${home}/linuxgsm.sh`, "#".repeat(1024 * 1024));
    expect((await inspect()).linuxgsmSha256).toBe(sha256Hex("#".repeat(1024 * 1024)));
    h.write(`${home}/linuxgsm.sh`, "#".repeat(1024 * 1024 + 1));
    const current = await inspect();
    expect(current.linuxgsmSha256).toBeUndefined();
    expect(current.userPresent).toBe(true);
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
  });

  it.skipIf(!canSymlink)(
    "never hashes or reads a linuxgsm.sh linked to a root-only file (#398)",
    async () => {
      const first = run(scripts.apply);
      expect(first.status, first.stderr).toBe(0);
      const secret = "root only\n";
      h.write("/state/root-only", secret);
      chmodSync(h.native("/state/root-only"), 0o600);
      unlinkSync(h.native(`${home}/linuxgsm.sh`));
      symlinkSync(h.native("/state/root-only"), h.native(`${home}/linuxgsm.sh`));
      const result = run(scripts.check);
      expect(result.stdout).toContain("state=change");
      expect(result.stdout).not.toContain(sha256Hex(secret));
      const current = await inspect();
      expect(current.linuxgsmSha256).toBeUndefined();
      expect(run(scripts.verify).status).not.toBe(0);
    },
  );

  it("reports the game home's owner and mode, and plans a repair when they drift", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    const current = await inspect();
    expect(current).toMatchObject({
      userIds: "42:42",
      homeStat: "42:42:750",
      tmuxDirStat: "42:42:700",
    });
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("in-place");
    h.stub(
      "stat",
      `if [ "$2" = %s ]; then wc -c < "$3" | tr -d ' '; exit; fi
case "$3" in
  */.tmux) echo 42:42:700 ;;
  *) echo 0:0:755 ;;
esac`,
    );
    const drifted = await inspect();
    expect(drifted.homeStat).toBe("0:0:755");
    expect(planLinuxGsm({ ...options, current: drifted }).steps[0]?.state).toBe("change");
    expect(run(scripts.check).stdout).toContain("state=change");
  });

  it("reports the journal helper's and its sudoers rule's owner and mode, and repairs them (#398)", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    const current = await inspect();
    expect(current).toMatchObject({ journalHelperStat: "0:0:755", journalSudoersStat: "0:0:440" });
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("in-place");
    for (const [path, stat] of [
      ["libexec/opscrew-linuxgsm-journal-*", "0:0:775"],
      ["libexec/opscrew-linuxgsm-journal-*", "42:0:755"],
      ["sudoers.d/opscrew-linuxgsm-journal-*", "0:0:640"],
    ]) {
      h.stub(
        "stat",
        `if [ "$2" = %s ]; then wc -c < "$3" | tr -d ' '; exit; fi
case "$3" in
  */.tmux) echo 42:42:700 ;;
  */${path}) echo ${stat} ;;
  */libexec/opscrew-linuxgsm-journal-*) echo 0:0:755 ;;
  */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
  *) echo 42:42:750 ;;
esac`,
      );
      const drifted = await inspect();
      expect(planLinuxGsm({ ...options, current: drifted }).steps[0]?.state, stat).toBe("change");
      expect(run(scripts.check).stdout, stat).toContain("state=change");
    }
  });

  it("stops the game user's processes before deleting the user and its files", () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    const [purge] = planLinuxGsm({ app: "arma", enabled: false, purgeData: true }).steps;
    if (!purge) throw new Error("Expected a removal step");
    const removal = linuxGsmStepScripts(purge);
    h.stub("id", '[ -f "$S/deleted" ] && exit 1; echo 42');
    h.stub("userdel", 'touch "$S/deleted"');
    // Its files outside its home: never the real temporary folders in a test.
    h.stub("find", "exit 0");
    h.clearCalls();
    const removed = run(removal.apply);
    expect(removed.status, removed.stderr).toBe(0);
    const calls = h.calls();
    const at = (call: string) => calls.indexOf(call);
    expect(calls).toContain("systemctl stop opscrew-gamesrv-arma.service");
    expect(at("pkill -KILL -u gamesrv-arma")).toBeGreaterThan(-1);
    // Its processes, then its scheduled jobs and its files in /tmp, then the user.
    expect(at("pkill -KILL -u gamesrv-arma")).toBeLessThan(at("crontab -r -u gamesrv-arma"));
    expect(at("crontab -r -u gamesrv-arma")).toBeLessThan(at("userdel gamesrv-arma"));
    expect(at("find /tmp -xdev -user gamesrv-arma -delete")).toBeGreaterThan(-1);
    expect(at("find /tmp -xdev -user gamesrv-arma -delete")).toBeLessThan(
      at("userdel gamesrv-arma"),
    );
    expect(removal.apply).toContain('rm -rf --one-file-system "$HOME_DIR"');
    expect(removal.apply).toContain("for dir in /tmp /var/tmp /dev/shm; do");
    expect(h.exists(home)).toBe(false);
    expect(h.exists(linuxGsmUnitPath("arma"))).toBe(false);
    expect(run(removal.verify).status).toBe(0);
    expect(run(removal.check).stdout).toContain("state=in-place");
  });

  it("stops the service in a removal, and refuses to finish while it still runs (#398)", () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    const [remove] = planLinuxGsm({ app: "arma", enabled: false }).steps;
    if (!remove) throw new Error("Expected a removal step");
    const removal = linuxGsmStepScripts(remove);
    h.write("/state/stuck", "");
    const stuck = run(removal.apply);
    expect(stuck.status).not.toBe(0);
    expect(stuck.stderr).toContain(
      "The service opscrew-gamesrv-arma.service still runs. Stop it (systemctl stop opscrew-gamesrv-arma.service), then run the command again.",
    );
    expect(run(removal.check).stdout).toContain("state=change");
    expect(run(removal.verify).status).not.toBe(0);

    unlinkSync(h.native("/state/stuck"));
    h.clearCalls();
    const removed = run(removal.apply);
    expect(removed.status, removed.stderr).toBe(0);
    expect(h.calls()).toContain("systemctl stop opscrew-gamesrv-arma.service");
    expect(run(removal.check).stdout).toContain("state=in-place");
    expect(run(removal.verify).status).toBe(0);
    // The game's files stay without purgeData.
    expect(h.exists(`${home}/serverfiles/game`)).toBe(true);
  });

  it("says a disk mounted in the game folder stops its deletion, before the user goes (#398)", () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    const [purge] = planLinuxGsm({ app: "arma", enabled: false, purgeData: true }).steps;
    if (!purge) throw new Error("Expected a removal step");
    h.stub("find", "exit 0");
    // rm skips a file system mounted in the folder and exits non-zero; other rm calls are real.
    h.stub(
      "rm",
      `case " $* " in *" --one-file-system "*) echo "rm: skipping '$3/mnt', since it's on a different device" >&2; exit 1 ;; esac
export PATH=/usr/bin:/bin
exec rm "$@"`,
    );
    h.clearCalls();
    const removed = run(linuxGsmStepScripts(purge).apply);
    expect(removed.status).not.toBe(0);
    expect(removed.stderr).toMatch(
      /Could not delete all of \S*\/srv\/gamesrv\/arma: a disk is mounted in it\. Unmount it, then run the command again\./,
    );
    expect(h.calls().some((call) => call.startsWith("userdel"))).toBe(false);
  });

  it("explains a game user that cannot be deleted", () => {
    const [purge] = planLinuxGsm({ app: "arma", enabled: false, purgeData: true }).steps;
    if (!purge) throw new Error("Expected a removal step");
    h.stub("userdel", "exit 8");
    const removed = run(linuxGsmStepScripts(purge).apply);
    expect(removed.status).not.toBe(0);
    expect(removed.stderr).toMatch(/Could not delete the user gamesrv-arma.*ps -u gamesrv-arma/);
  });
});
