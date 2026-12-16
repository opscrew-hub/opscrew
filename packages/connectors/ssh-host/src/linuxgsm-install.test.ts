import { spawnSync } from "node:child_process";
import { chmodSync, renameSync, unlinkSync } from "node:fs";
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
      `[ "$1" = -k ] && [ "$2" = 30s ] && [ "$3" = 120m ] || exit 13
[ "$(cat "$S/result")" != timeout ] || exit 124
shift 3
exec "$@"`,
    );
    h.stub("id", "echo 42");
    h.stub(
      "stat",
      `case "$3" in
  */.tmux) echo 42:42:700 ;;
  *.env) echo 0:42:640 ;;
  */libexec/opscrew-linuxgsm-journal-*) echo 0:0:755 ;;
  */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
  *) echo 42:42:750 ;;
esac`,
    );
    h.stub(
      "su",
      `[ "$1" = -s ] && [ "$3" = gamesrv-arma ] && [ "$4" = -c ] && [ "$6" = -- ] || exit 12
export USER="$3" HOME="${h.posix(home)}" LOG="${h.posix("/calls.log")}" S
shell=$2; cmd=$5; shift 6
exec "$shell" -c "$cmd" "$@"`,
      { log: false },
    );
    h.stub(
      "systemctl",
      `case "$1" in
  enable) touch "$S/enabled"; [ ! -f "$S/start-failed" ] || exit 1; touch "$S/active" ;;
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
});
