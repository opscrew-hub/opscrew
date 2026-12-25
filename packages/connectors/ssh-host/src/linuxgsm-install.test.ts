import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dockerArmar, POSIX_SYMLINKS_SUPPORTED } from "./__fixtures__/game-migrate";
import { BASH_AVAILABLE, ShellHarness, type ShellResult } from "./__fixtures__/shell-harness";
import {
  type GameMigrateStepParams,
  gameMigrateArchivePath,
  gameMigrateArchiveShaPath,
  gameMigrateManifestPath,
  gameMigrateStatePath,
  gameMigrateStepScripts,
} from "./game-migrate";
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
import { nativeGameUnitScripts } from "./native-game-unit";
import type { HostStep } from "./types";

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
  show) [ "$*" != "show -p NeedDaemonReload --value opscrew-gamesrv-arma.service" ] || [ ! -f "$S/reload-due" ] || echo yes ;;
  daemon-reload) rm -f "$S/reload-due" ;;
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

  it("isn't in place until systemd has read the unit, and reads it without a restart (#609)", async () => {
    const first = run(scripts.apply);
    expect(first.status, first.stderr).toBe(0);
    // A step cut off right before its reload, or a drop-in something else wrote.
    h.write("/state/reload-due", "");
    expect(run(scripts.check).stdout).toContain("state=change");
    const current = await inspect();
    expect(current.unitReloadDue).toBe(true);
    expect(planLinuxGsm({ ...options, current }).steps[0]?.state).toBe("change");
    h.clearCalls();
    expect(run(scripts.apply).status).toBe(0);
    expect(
      h.calls().filter((call) => /^systemctl .*\b(stop|restart|try-restart)\b/.test(call)),
    ).toEqual([]);
    expect(run(scripts.verify).status).toBe(0);
    expect(run(scripts.check).stdout).toContain("state=in-place");
    const after = await inspect();
    expect(after.unitReloadDue).toBeUndefined();
    expect(planLinuxGsm({ ...options, current: after }).steps[0]?.state).toBe("in-place");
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
      if (state === "existing app") {
        expect(result.stderr).toContain("opscrew game migrate");
        expect(result.stderr).toContain("game.runtime back to docker");
      }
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

  describe("with the drop-in a restore left beside the unit (093)", () => {
    const folder = `${linuxGsmUnitPath("arma")}.d`;
    const guard = `${folder}/opscrew-restore.conf`;
    const hold = "/srv/apps/arma/.snapshots/.held";
    const leave = () => expect(run(nativeGameUnitScripts("arma").guard).status).toBe(0);

    it("removes it with the unit, so an install under the same name has none", () => {
      expect(run(scripts.apply).status).toBe(0);
      leave();
      const [remove] = planLinuxGsm({ app: "arma", enabled: false }).steps;
      if (!remove) throw new Error("Expected a removal step");
      const removal = linuxGsmStepScripts(remove);
      const text = h.read(guard) ?? "";
      const removed = run(removal.apply);
      expect(removed.status, removed.stderr).toBe(0);
      expect(h.exists(folder)).toBe(false);
      expect(run(removal.verify).status).toBe(0);
      expect(run(removal.check).stdout).toContain("state=in-place");
      // Left alone, it is something to remove, and the check at the end names it.
      h.write(guard, text);
      expect(run(removal.check).stdout).toContain("state=change");
      expect(run(removal.verify).stderr).toContain("opscrew-restore.conf still exists");
      // Another drop-in there is its owner's.
      h.write(`${folder}/mine.conf`, "[Service]\n");
      expect(run(removal.apply).status).toBe(0);
      expect(h.exists(guard)).toBe(false);
      expect(h.exists(`${folder}/mine.conf`)).toBe(true);
      expect(run(removal.verify).status).toBe(0);
    });

    it("removes a stale one when it installs, and keeps it while a restore holds the app", () => {
      expect(run(scripts.apply).status).toBe(0);
      for (const held of ["restore\ndata:db=20261107T120000Z\n", ""]) {
        leave();
        h.write(hold, held);
        expect(run(scripts.apply).status).toBe(0);
        expect(h.exists(guard), JSON.stringify(held)).toBe(true);
      }
      // Another change's hold is no restore's.
      h.write(hold, "move 1\n");
      h.clearCalls();
      expect(run(scripts.apply).status).toBe(0);
      expect(h.exists(folder)).toBe(false);
      expect(h.calls().indexOf("systemctl daemon-reload")).toBeLessThan(h.calls().indexOf(start));
      expect(run(scripts.verify).status).toBe(0);
    });

    it("names the restore that keeps the game stopped", () => {
      expect(run(scripts.apply).status).toBe(0);
      unlinkSync(h.native("/state/active"));
      const plain = run(scripts.verify).stderr;
      expect(plain).toContain("is not running. Check its journal and retry.");
      h.write(hold, "restore\ngame\ndata:db=20261107T120000Z\n");
      const held = run(scripts.verify);
      expect(held.status).toBe(5);
      expect(held.stderr).toContain(
        "opscrew-gamesrv-arma.service is not running: a restore holds the app",
      );
      expect(held.stderr).toContain("opscrew restore <id> --allow-other-version");
      expect(held.stderr).toContain(hold);
      expect(held.stderr).not.toContain("journal");
    });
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

const hasGnuTar =
  supported &&
  spawnSync("sh", ["-c", "PATH=/usr/bin:/bin; tar --version"], {
    encoding: "utf8",
  }).stdout.includes("GNU tar");

describe.skipIf(!hasGnuTar)(
  "LinuxGSM native seed with seedFrom (feature 092, T9207; requires Bash, GNU find and GNU tar)",
  () => {
    const SEED_APP = "armar";
    const MIGRATION_ID = "m-20261217-1a2b3c";
    const DIGEST = `sha256:${"a".repeat(64)}`;
    const seedHome = `/srv/gamesrv/${SEED_APP}`;
    const seedStart = `systemctl enable --now opscrew-gamesrv-${SEED_APP}.service`;

    const seedBootstrap = bootstrap.replaceAll("gamesrv-arma", `gamesrv-${SEED_APP}`);
    const seedOptions = {
      app: SEED_APP,
      enabled: true,
      serverScript: "armarserver",
      linuxgsmUrl:
        "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
      linuxgsmSha256: sha256Hex(seedBootstrap),
      seedFrom: MIGRATION_ID,
    } as const;

    const [seedInstallStep] = planLinuxGsm(seedOptions).steps;
    if (!seedInstallStep) throw new Error("Expected a seeded install step");
    const seedScripts = linuxGsmStepScripts(seedInstallStep);

    const backupParams: GameMigrateStepParams = {
      app: SEED_APP,
      environment: "prod",
      id: MIGRATION_ID,
      phase: "backup",
      fromRuntime: "docker",
      toRuntime: "linuxgsm",
      fromRoot: `/srv/apps/${SEED_APP}/game-data/data`,
      toRoot: seedHome,
      serverScript: "armarserver",
      dockerImageDigest: DIGEST,
      dockerServices: "app opscrew-game-agent",
      carried: ".steam config-lgsm serverfiles",
      publicPorts: "2001/udp 17777/udp",
    };

    const backupStep: HostStep = {
      id: "game-migrate",
      title: "Game migration backup",
      state: "change",
      scope: "app",
      params: backupParams,
    };

    let h: ShellHarness;

    const realStat = hasGnuTar
      ? spawnSync("bash", ["-c", "command -v stat"], { encoding: "utf8" }).stdout.trim()
      : "stat";
    const realInstall = hasGnuTar
      ? spawnSync("bash", ["-c", "command -v install"], { encoding: "utf8" }).stdout.trim()
      : "install";
    const isWin = process.platform === "win32";

    /**
     * Runs `script` in `harness` with LinuxGSM paths remapped AND logical `OLD_HOME`/`NEW_HOME`
     * preserved so symlink rewriting targets `/srv/gamesrv/<app>` rather than `${harness.root}/srv/...`.
     */
    const runSeedIn = (harness: ShellHarness, script: string): ShellResult => {
      const escapedRoot = harness.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const remapped = script.replace(
        /\/etc\/sudoers\.d|\/usr\/local\/libexec|\/tmp\/opscrew-lgsm\./g,
        (p) => harness.posix(p),
      );
      const rooted = harness
        .rooted(remapped)
        .replace(new RegExp(`^(OLD_HOME|NEW_HOME)='${escapedRoot}/srv/`, "gm"), "$1='/srv/");
      const file = join(harness.dir, "script.sh");
      writeFileSync(file, rooted);
      const run = spawnSync("sh", [`${harness.root}/script.sh`], {
        cwd: join(harness.dir, "work"),
        encoding: "utf8",
      });
      return { status: run.status, stdout: run.stdout, stderr: run.stderr };
    };

    const runSeed = (script: string): ShellResult => runSeedIn(h, script);

    const inspectSeeded = () =>
      inspectLinuxGsm(
        {
          host: "localhost",
          run: async (command) => {
            const result = runSeed(command);
            return { ...result, exitCode: result.status ?? 1, timedOut: false };
          },
        },
        SEED_APP,
        "armarserver",
      );

    function configureSeedHarness(harness: ShellHarness): void {
      harness.write("/etc/systemd/system/.keep", "");
      harness.write("/etc/sudoers.d/.keep", "");
      harness.write("/tmp/.keep", "");
      harness.write("/state/bootstrap", seedBootstrap);
      harness.write("/state/result", "ready");
      harness.stub(
        "curl",
        'if (: >&9) 2>/dev/null; then echo "fd 9 leaked to curl" >&2; exit 99; fi\nwhile [ "$1" != -o ]; do shift; done; cp "$S/bootstrap" "$2"',
      );
      harness.stub(
        "apt-get",
        'if (: >&9) 2>/dev/null; then echo "fd 9 leaked to apt-get" >&2; exit 99; fi\nexit 0',
      );
      harness.stub("docker", "exit 0");
      harness.stub("visudo", "exit 0");
      harness.stub("dpkg", 'if [ "$1" = --print-architecture ]; then echo amd64; fi');
      harness.stub("crontab", "exit 0");
      harness.stub("pgrep", "exit 1", { log: false });
      harness.stub(
        "timeout",
        `[ "$1" = -k ] || exit 13
shift 3
exec "$@"`,
        { log: false },
      );

      // Multi-user id stub: root=0, deploy=1000, gamesrv-*=42
      harness.stub(
        "id",
        `flag=$1
user=\${2:-root}
case "$user" in
  root) uid=0; gid=0 ;;
  deploy) uid=1000; gid=1000 ;;
  gamesrv-*) uid=42; gid=42 ;;
  *) exit 1 ;;
esac
case "$flag" in
  -u) echo "$uid" ;;
  -g) echo "$gid" ;;
  *) echo "uid=$uid($user) gid=$gid($user)" ;;
esac`,
        { log: false },
      );

      // Multi-user runuser stub: supports deploy (backup) and gamesrv-armar (native install/seed)
      harness.stub(
        "runuser",
        `[ "$1" = -u ] && [ "$3" = -- ] || exit 12
printf '%s\\n' "runuser:$2:$4" >> "$S/runuser.log"
export USER="$2" LOG="${harness.posix("/calls.log")}" S
if [ "$2" = "gamesrv-${SEED_APP}" ]; then
  export HOME="${harness.posix(seedHome)}"
fi
shift 3
exec "$@"`,
        { log: false },
      );

      harness.stub(
        "chown",
        `if [ "\${1:-}" = -h ]; then shift; fi
owner=$1
shift
for target in "$@"; do
  printf '%s\\t%s\\n' "$target" "$owner" >> "$S/owners.log"
done`,
      );

      if (isWin) {
        harness.stub("chmod", "exit 0", { log: false });
      }

      const dropped = isWin ? "-o|-g|-m" : "-o|-g";
      harness.stub(
        "install",
        `skip=no
rec_owner=''
last_flag=''
for a do
  shift
  if [ "$skip" = yes ]; then
    if [ "$last_flag" = -o ]; then rec_owner=$a; fi
    skip=no
    last_flag=''
    continue
  fi
  case "$a" in
    ${dropped}) skip=yes; last_flag=$a; continue ;;
  esac
  set -- "$@" "$a"
done
'${realInstall}' "$@"
rc=$?
if [ "$rc" -eq 0 ] && [ -n "$rec_owner" ]; then
  for a in "$@"; do
    case "$a" in -*|[0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) continue ;; esac
    printf '%s\\t%s:%s\\n' "$a" "$rec_owner" "$rec_owner" >> "$S/owners.log"
  done
fi
exit $rc`,
        { log: false },
      );

      harness.stub(
        "stat",
        `if [ "$1" = -c ] && [ "$2" = "%u:%g:%a" ]; then
  case "$3" in
    */.tmux) echo 42:42:700 ;;
    */libexec/opscrew-linuxgsm-journal-*) echo 0:0:755 ;;
    */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
    */srv/gamesrv/${SEED_APP}) echo 42:42:750 ;;
    *) echo 42:42:750 ;;
  esac
  exit 0
fi
exec '${realStat}' "$@"`,
        { log: false },
      );

      harness.stub(
        "systemctl",
        `if [ "$1" = enable ] || [ "$1" = daemon-reload ]; then
  if (: >&9) 2>/dev/null; then echo "fd 9 leaked to systemctl $1" >&2; exit 99; fi
fi
case "$1" in
  enable) touch "$S/enabled"; [ ! -f "$S/start-failed" ] || exit 1; touch "$S/active" ;;
  disable) rm -f "$S/enabled" ;;
  stop) [ -f "$S/stuck" ] || rm -f "$S/active" ;;
  is-active) [ -f "$S/active" ] ;;
  is-enabled) [ -f "$S/enabled" ] ;;
  is-failed) [ -f "$S/start-failed" ] ;;
esac`,
      );
    }

    /** Immutable snapshot of T9206's real `backup.apply` output on `dockerArmar()`, copied cleanly into each isolated test harness. */
    let cachedBackup: {
      archive: Buffer;
      archiveSha: string;
      manifest: string;
      state: string;
      password: string;
      linksCreated: boolean;
    };

    beforeAll(() => {
      const templateH = new ShellHarness();
      try {
        configureSeedHarness(templateH);
        const srcPath = templateH.native(`/srv/apps/${SEED_APP}/game-data/data`);
        const tree = dockerArmar({ dir: srcPath, app: SEED_APP });
        try {
          const bScripts = gameMigrateStepScripts(backupStep);
          const bRes = runSeedIn(templateH, bScripts.apply);
          expect(bRes.status, bRes.stderr).toBe(0);
          cachedBackup = {
            archive: readFileSync(templateH.native(gameMigrateArchivePath(SEED_APP, MIGRATION_ID))),
            archiveSha: templateH.read(gameMigrateArchiveShaPath(SEED_APP, MIGRATION_ID)) ?? "",
            manifest: templateH.read(gameMigrateManifestPath(SEED_APP, MIGRATION_ID)) ?? "",
            state: (templateH.read(gameMigrateStatePath(SEED_APP, MIGRATION_ID)) ?? "").replaceAll(
              templateH.root,
              "",
            ),
            password: tree.password,
            linksCreated: tree.linksCreated,
          };
        } finally {
          tree.dispose();
        }
      } finally {
        templateH.dispose();
      }
    }, 120_000);

    /** Copies the real `dockerArmar()` backup output into this test's fresh isolated `ShellHarness`. */
    function prepareDockerArmarBackup() {
      const archivePath = gameMigrateArchivePath(SEED_APP, MIGRATION_ID);
      const archiveNative = h.native(archivePath);
      h.write(gameMigrateArchiveShaPath(SEED_APP, MIGRATION_ID), cachedBackup.archiveSha);
      h.write(gameMigrateManifestPath(SEED_APP, MIGRATION_ID), cachedBackup.manifest);
      h.write(gameMigrateStatePath(SEED_APP, MIGRATION_ID), cachedBackup.state);
      writeFileSync(archiveNative, cachedBackup.archive);
      h.clearCalls();
      return {
        password: cachedBackup.password,
        linksCreated: cachedBackup.linksCreated,
        dispose() {
          // Owned by ShellHarness; cleaned up in afterEach.
        },
      };
    }

    beforeEach(() => {
      h = new ShellHarness();
      configureSeedHarness(h);
    });

    afterEach(() => h.dispose());

    it("seeds dockerArmar() after creating the launcher, skips auto-install, keeps ownership, hides secrets, and reports in-place on rerun", async () => {
      const tree = prepareDockerArmarBackup();
      try {
        const res = runSeed(seedScripts.apply);
        expect(res.status, res.stderr).toBe(0);

        // Launcher created, NO auto-install ran, service started, "Existing game files" did NOT fire
        const calls = h.calls();
        expect(calls).toContain("bootstrap armarserver");
        expect(calls).toContain(seedStart);
        expect(calls.some((c) => c.includes("auto-install"))).toBe(false);
        expect(res.stderr).not.toContain("Existing game files");

        const dstPath = h.native(seedHome);

        // Carried files & saves arrived at expected native locations
        expect(readFileSync(join(dstPath, "serverfiles", "profile", "save.bin"), "utf8")).toBe(
          "SYNTHETIC-ARMA-SAVE-v1",
        );
        expect(existsSync(join(dstPath, "serverfiles", "ArmaReforgerServer"))).toBe(true);
        expect(
          readFileSync(join(dstPath, "lgsm", "config-lgsm", "armarserver", "common.cfg"), "utf8"),
        ).toContain('maxplayers="32"');
        expect(
          readFileSync(
            join(dstPath, "lgsm", "config-lgsm", "armarserver", "armarserver.cfg"),
            "utf8",
          ),
        ).toContain('port="2001"');
        expect(
          readFileSync(
            join(dstPath, "lgsm", "config-lgsm", "armarserver", "secrets-armarserver.cfg"),
            "utf8",
          ),
        ).toContain(tree.password);
        expect(existsSync(join(dstPath, ".steam", "sdk64", "steamclient.so"))).toBe(true);

        // POSIX modes & rewritten symlinks
        if (process.platform !== "win32") {
          expect(statSync(join(dstPath, "serverfiles", "ArmaReforgerServer")).mode & 0o777).toBe(
            0o755,
          );
          expect(
            statSync(join(dstPath, "lgsm", "config-lgsm", "armarserver", "secrets-armarserver.cfg"))
              .mode & 0o777,
          ).toBe(0o600);
        }
        if (tree.linksCreated) {
          expect(readlinkSync(join(dstPath, ".steam", "abs-link"))).toBe(
            `/srv/gamesrv/${SEED_APP}/serverfiles/ArmaReforgerServer`,
          );
          expect(readlinkSync(join(dstPath, ".steam", "relative-link"))).toBe(
            "../serverfiles/ArmaReforgerServer",
          );
        }

        // Skipped Docker entries & unrenamed config-lgsm are absent
        expect(existsSync(join(dstPath, ".machine-id"))).toBe(false);
        expect(existsSync(join(dstPath, "data"))).toBe(false);
        expect(existsSync(join(dstPath, "backup"))).toBe(false);
        expect(existsSync(join(dstPath, "log"))).toBe(false);
        expect(existsSync(join(dstPath, "config-lgsm"))).toBe(false);

        // Native launcher & linuxgsm.sh are in place
        expect(existsSync(join(dstPath, "linuxgsm.sh"))).toBe(true);
        expect(existsSync(join(dstPath, "armarserver"))).toBe(true);

        // Ownership: home dir installed as gamesrv-armar and extraction/rewrite/manifest ran as gamesrv-armar
        const ownersLog = h.read("/state/owners.log") ?? "";
        expect(ownersLog).toContain(
          `${h.posix(seedHome)}\tgamesrv-${SEED_APP}:gamesrv-${SEED_APP}`,
        );
        const runuserLog = h.read("/state/runuser.log") ?? "";
        expect(runuserLog).toContain(`runuser:gamesrv-${SEED_APP}:tar`);
        expect(runuserLog).not.toContain("runuser:root:");

        // Constitution IV: secret never appears in stdout, stderr, state.json, manifest.json or sha file
        expect(res.stdout).not.toContain(tree.password);
        expect(res.stderr).not.toContain(tree.password);
        expect(h.read(gameMigrateStatePath(SEED_APP, MIGRATION_ID)) ?? "").not.toContain(
          tree.password,
        );
        expect(h.read(gameMigrateManifestPath(SEED_APP, MIGRATION_ID)) ?? "").not.toContain(
          tree.password,
        );
        expect(h.read(gameMigrateArchiveShaPath(SEED_APP, MIGRATION_ID)) ?? "").not.toContain(
          tree.password,
        );

        // Verify passes, check reports state=in-place, and inspect agrees
        const verifyRes = runSeed(seedScripts.verify);
        expect(verifyRes.status, verifyRes.stderr).toBe(0);
        const checkRes = runSeed(seedScripts.check);
        expect(checkRes.status, checkRes.stderr).toBe(0);
        expect(checkRes.stdout).toContain("state=in-place");

        const current = await inspectSeeded();
        expect(current.gameFilesPresent).toBe(true);
        expect(current.serverScriptPresent).toBe(true);
        expect(current.unitActive).toBe(true);
        expect(planLinuxGsm({ ...seedOptions, current }).steps[0]?.state).toBe("in-place");
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("fails when the archive differs from the SHA-256 recorded in state.json", () => {
      const tree = prepareDockerArmarBackup();
      try {
        // Flip one byte in source.tar after backup verified it
        const archiveNative = h.native(gameMigrateArchivePath(SEED_APP, MIGRATION_ID));
        const bytes = Buffer.from(readFileSync(archiveNative));
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        writeFileSync(archiveNative, bytes);

        const res = runSeed(seedScripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/SHA-256 mismatch/i);
        expect(h.exists(`${seedHome}/serverfiles`)).toBe(false);
        expect(h.calls()).not.toContain(seedStart);
        expect(h.calls().some((c) => c.includes("auto-install"))).toBe(false);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("fails when manifest.json does not match the archive members", () => {
      const tree = prepareDockerArmarBackup();
      try {
        const manifestPath = gameMigrateManifestPath(SEED_APP, MIGRATION_ID);
        const raw = h.read(manifestPath) ?? "";
        // Remove the last entry line so manifest no longer matches archive members
        const tampered = raw.replace(/,\n\s+\{"kind":[^\n]+\n\s+\]/, "\n  ]");
        expect(tampered).not.toBe(raw);
        h.write(manifestPath, tampered);

        const res = runSeed(seedScripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/manifest does not match/i);
        expect(h.exists(`${seedHome}/serverfiles`)).toBe(false);
        expect(h.calls()).not.toContain(seedStart);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("allows a created never-started app container (held deploy) and refuses a running or exited one", () => {
      const tree = prepareDockerArmarBackup();
      try {
        // 1. Running container -> refused before any mutation
        h.stub("docker", 'echo "abc123def456 running"');
        const runningRes = runSeed(seedScripts.apply);
        expect(runningRes.status).not.toBe(0);
        expect(runningRes.stderr).toMatch(/still active or was started/i);
        expect(h.exists(seedHome)).toBe(false);
        expect(h.calls()).not.toContain(seedStart);

        // 2. Exited container (was previously started) -> also refused before any mutation
        h.clearCalls();
        h.stub("docker", 'echo "abc123def456 exited"');
        const exitedRes = runSeed(seedScripts.apply);
        expect(exitedRes.status).not.toBe(0);
        expect(exitedRes.stderr).toMatch(/still active or was started/i);
        expect(h.exists(seedHome)).toBe(false);

        // 3. Created, never-started container (held deploy) -> allowed and seeds cleanly
        h.clearCalls();
        h.stub("docker", 'echo "abc123def456 created"');
        const createdRes = runSeed(seedScripts.apply);
        expect(createdRes.status, createdRes.stderr).toBe(0);
        expect(h.exists(`${seedHome}/serverfiles/profile/save.bin`)).toBe(true);
        expect(h.calls()).toContain(seedStart);
        expect(runSeed(seedScripts.check).stdout).toContain("state=in-place");
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("clears an interrupted seed on retry and reaches the same in-place end state", () => {
      const tree = prepareDockerArmarBackup();
      try {
        // Simulate an interrupted prior seed: pending marker for THIS migration + partial files
        h.write(`/etc/opscrew/gamesrv/${SEED_APP}.installing`, `seed:${MIGRATION_ID}\n`);
        h.write(`${seedHome}/serverfiles/partial.tmp`, "half-written");
        h.write(`${seedHome}/lgsm/config-lgsm/stale.cfg`, "stale");

        // Before retry, check reports change and verify fails
        expect(runSeed(seedScripts.check).stdout).toContain("state=change");
        expect(runSeed(seedScripts.verify).status).not.toBe(0);

        const retry = runSeed(seedScripts.apply);
        expect(retry.status, retry.stderr).toBe(0);
        expect(h.exists(`${seedHome}/serverfiles/partial.tmp`)).toBe(false);
        expect(h.exists(`${seedHome}/lgsm/config-lgsm/stale.cfg`)).toBe(false);
        expect(h.exists(`/etc/opscrew/gamesrv/${SEED_APP}.installing`)).toBe(false);
        expect(h.read(`${seedHome}/serverfiles/profile/save.bin`)).toBe("SYNTHETIC-ARMA-SAVE-v1");
        expect(h.calls().some((c) => c.includes("auto-install"))).toBe(false);
        expect(runSeed(seedScripts.verify).status).toBe(0);
        expect(runSeed(seedScripts.check).stdout).toContain("state=in-place");
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("still refuses pre-existing game files without a launcher when no pending seed marker exists", () => {
      const tree = prepareDockerArmarBackup();
      try {
        h.write(`${seedHome}/serverfiles/unrelated.bin`, "other game");
        const res = runSeed(seedScripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain(
          `Existing game files in ${h.posix(seedHome)} have no armarserver launcher`,
        );
        expect(h.read(`${seedHome}/serverfiles/unrelated.bin`)).toBe("other game");
        expect(h.exists(`${seedHome}/armarserver`)).toBe(false);
        expect(h.calls()).not.toContain(seedStart);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("refuses pre-existing game files with an executable launcher when no matching seeded marker exists (B1)", () => {
      const tree = prepareDockerArmarBackup();
      try {
        h.write(`${seedHome}/serverfiles/existing.bin`, "existing native world");
        h.write(`${seedHome}/armarserver`, "#!/bin/sh\nexit 0\n");
        chmodSync(h.native(`${seedHome}/armarserver`), 0o750);

        expect(runSeed(seedScripts.check).stdout).toContain("state=change");
        const res = runSeed(seedScripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain(
          `Existing game files in ${h.posix(seedHome)} prevent seeding from migration ${MIGRATION_ID}`,
        );
        expect(h.read(`${seedHome}/serverfiles/existing.bin`)).toBe("existing native world");
        expect(h.exists(`${seedHome}/serverfiles/profile/save.bin`)).toBe(false);
        expect(h.exists(`/etc/opscrew/gamesrv/${SEED_APP}.seeded`)).toBe(false);
        expect(h.calls()).not.toContain(seedStart);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("skips re-extracting on idempotent re-apply after a successful seed with matching marker (B1)", () => {
      const tree = prepareDockerArmarBackup();
      try {
        const first = runSeed(seedScripts.apply);
        expect(first.status, first.stderr).toBe(0);
        expect(h.read(`/etc/opscrew/gamesrv/${SEED_APP}.seeded`)).toBe(`seed:${MIGRATION_ID}\n`);

        // Simulate post-start save progress written after initial seed
        h.write(`${seedHome}/serverfiles/profile/save.bin`, "POST-START-SAVE-v2");
        h.clearCalls();
        writeFileSync(h.native("/state/runuser.log"), "");

        const rerun = runSeed(seedScripts.apply);
        expect(rerun.status, rerun.stderr).toBe(0);
        // Must preserve post-start save and NOT re-run tar extraction
        expect(h.read(`${seedHome}/serverfiles/profile/save.bin`)).toBe("POST-START-SAVE-v2");
        expect(h.read("/state/runuser.log") ?? "").not.toContain("tar");
        expect(runSeed(seedScripts.verify).status).toBe(0);
        expect(runSeed(seedScripts.check).stdout).toContain("state=in-place");
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("re-checks Docker container state right before extraction to close TOCTOU window (I1)", () => {
      const tree = prepareDockerArmarBackup();
      try {
        // First docker call (early preflight) sees a held 'created' container; second call
        // (under lock right before extract) sees it transitioned to 'running'.
        h.stub(
          "docker",
          `if [ ! -f "$S/docker-seen" ]; then
  touch "$S/docker-seen"
  echo "abc123def456 created"
else
  echo "abc123def456 running"
fi`,
        );

        const res = runSeed(seedScripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/still active or was started/i);
        expect(h.exists(`${seedHome}/serverfiles`)).toBe(false);
        expect(h.exists(`/etc/opscrew/gamesrv/${SEED_APP}.installing`)).toBe(false);
        expect(h.exists(`/etc/opscrew/gamesrv/${SEED_APP}.seeded`)).toBe(false);
        expect(h.calls()).not.toContain(seedStart);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it("refuses when the migration lock is held by another run", () => {
      const tree = prepareDockerArmarBackup();
      try {
        h.stub("flock", "exit 1", { log: false });
        const res = runSeed(seedScripts.apply);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toMatch(/already in progress/i);
        expect(h.exists(seedHome)).toBe(false);
      } finally {
        tree.dispose();
      }
    }, 120_000);

    it.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
      "refuses a symlink in the migration archive path (requires POSIX symlinks)",
      () => {
        const tree = prepareDockerArmarBackup();
        try {
          const archivePath = h.native(gameMigrateArchivePath(SEED_APP, MIGRATION_ID));
          const moved = `${archivePath}.real`;
          renameSync(archivePath, moved);
          symlinkSync(moved, archivePath);

          const res = runSeed(seedScripts.apply);
          expect(res.status).not.toBe(0);
          expect(res.stderr).toMatch(/symbolic link/i);
          expect(h.exists(`${seedHome}/serverfiles`)).toBe(false);
        } finally {
          tree.dispose();
        }
      },
      120_000,
    );
  },
);
