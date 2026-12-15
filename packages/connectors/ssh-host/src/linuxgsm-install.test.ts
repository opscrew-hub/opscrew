import { renameSync, unlinkSync } from "node:fs";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { inspectLinuxGsm, linuxGsmStepScripts, planLinuxGsm } from "./linuxgsm";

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

describe.skipIf(!BASH_AVAILABLE)("LinuxGSM install on a temporary host", () => {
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
    h.write("/tmp/.keep", "");
    h.write("/state/bootstrap", bootstrap);
    h.write("/state/result", "ready");
    h.stub("curl", 'while [ "$1" != -o ]; do shift; done; cp "$S/bootstrap" "$2"');
    h.stub("apt-get", "exit 0");
    h.stub("dpkg", "exit 0");
    h.stub("id", "echo 42");
    h.stub(
      "stat",
      `case "$3" in
  */.tmux) echo 42:42:700 ;;
  *.env) echo 0:42:640 ;;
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
  enable) [ ! -f "$S/start-failed" ] || exit 1; touch "$S/active" ;;
  is-active) [ -f "$S/active" ] ;;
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
    expect(run(scripts.verify).status).toBe(0);
    expect(run(scripts.check).stdout).toContain("state=in-place");
    expect(planLinuxGsm({ ...options, current: await inspect() }).steps[0]?.state).toBe("in-place");
    // Even when another change requires applying, never reinstall over existing data.
    h.write(`${home}/serverfiles/game`, "player world");
    h.clearCalls();
    expect(run(scripts.apply).status).toBe(0);
    expect(h.calls()).not.toContain("launcher auto-install");
    expect(h.read(`${home}/serverfiles/game`)).toBe("player world");
  });

  it.each(["failed", "empty", "timeout"])(
    "keeps systemd stopped on install result '%s' and retries with the existing launcher",
    (result) => {
      h.write("/state/result", result);
      if (result === "timeout") h.stub("timeout", "exit 124");
      const first = run(scripts.apply);
      expect(first.status).not.toBe(0);
      expect(first.stderr).toMatch(
        result === "timeout" ? /timed out/i : /game files|auto-install/i,
      );
      expect(first.stderr).not.toContain("untrusted installer output");
      expect(h.calls()).not.toContain(start);
      expect(h.read("/etc/opscrew/gamesrv/arma.installing")).toBe("armarserver\n");
      h.write("/state/result", "ready");
      if (result === "timeout") h.stub("timeout", 'exec /usr/bin/timeout "$@"');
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

  it("retries a failed start without installing over a pre-existing game directory", async () => {
    const save = `${home}/serverfiles/saves/world`;
    h.write(save, "existing data");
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

  it("rejects a bad bootstrap digest before generating a launcher or starting the unit", () => {
    h.write("/state/bootstrap", "wrong bytes");
    const result = run(scripts.apply);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/opscrew: .*SHA-256/);
    expect(h.calls()).not.toContain("bootstrap armarserver");
    expect(h.calls()).not.toContain(start);
  });

  it("keeps amd64-only libraries off a non-Steam arm64 server", () => {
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
