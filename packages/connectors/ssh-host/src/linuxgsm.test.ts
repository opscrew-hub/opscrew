import { execFileSync } from "node:child_process";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import type { HostFacts } from "./facts";
import { hostPlanHash } from "./hash";
import {
  inspectLinuxGsm,
  LINUXGSM_BASE_APT_PACKAGES,
  LINUXGSM_ETC_DIR,
  type LinuxGsmFacts,
  linuxGsmEnvPath,
  linuxGsmHomeDir,
  linuxGsmInstalled,
  linuxGsmJournalHelperPath,
  linuxGsmJournalSudoersPath,
  linuxGsmSendHelperPath,
  linuxGsmStepScripts,
  linuxGsmSudoersPath,
  linuxGsmTeardownStep,
  linuxGsmTmuxDir,
  linuxGsmUndoSteps,
  linuxGsmUnitName,
  linuxGsmUnitPath,
  linuxGsmUpdateHelperPath,
  linuxGsmUser,
  parseLinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmJournalHelper,
  renderLinuxGsmJournalSudoers,
  renderLinuxGsmSendHelper,
  renderLinuxGsmUnit,
} from "./linuxgsm";
import { parseLinuxGsmInstalls, parseLinuxGsmUsers } from "./parse";
import { stepScripts } from "./steps";

const PIN_URL =
  "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh";
const PIN_SHA = "f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e";

function assertValidPosixShell(script: string): void {
  execFileSync("sh", ["-n"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
}

describe("bare-metal LinuxGSM host step (feature 082, ADR 0043)", () => {
  it("computes deterministic paths and clamps Linux usernames to <= 32 characters", () => {
    expect(LINUXGSM_ETC_DIR).toBe("/etc/opscrew/gamesrv");
    expect(linuxGsmUser("valheim")).toBe("gamesrv-valheim");
    expect(linuxGsmHomeDir("valheim")).toBe("/srv/gamesrv/valheim");
    expect(linuxGsmTmuxDir("valheim")).toBe("/srv/gamesrv/valheim/.tmux");
    expect(linuxGsmEnvPath("valheim")).toBe("/etc/opscrew/gamesrv/valheim.env");
    expect(linuxGsmUnitName("valheim")).toBe("opscrew-gamesrv-valheim.service");
    expect(linuxGsmUnitPath("valheim")).toBe("/etc/systemd/system/opscrew-gamesrv-valheim.service");
    expect(linuxGsmSudoersPath("valheim")).toBe("/etc/sudoers.d/opscrew-game-agent-valheim");
    expect(linuxGsmSendHelperPath("valheim")).toBe(
      "/usr/local/libexec/opscrew-linuxgsm-send-valheim",
    );
    expect(linuxGsmJournalHelperPath("valheim")).toBe(
      "/usr/local/libexec/opscrew-linuxgsm-journal-valheim",
    );
    expect(linuxGsmJournalSudoersPath("valheim")).toBe(
      "/etc/sudoers.d/opscrew-linuxgsm-journal-valheim",
    );

    const longApp = "my-very-long-dedicated-valheim-game-srv";
    const user = linuxGsmUser(longApp);
    expect(user.length).toBeLessThanOrEqual(32);
    expect(user).toMatch(/^gamesrv-[a-z0-9-]+-[0-9a-f]{8}$/);
    expect(linuxGsmUser(longApp)).toBe(user);
  });

  it("renders a hardened Type=oneshot systemd unit with PrivateTmp, TMUX_TMPDIR, and cgroup limits", () => {
    const unit = renderLinuxGsmUnit({
      app: "valheim",
      serverScript: "vhserver",
      memoryMb: 4096,
      cpuQuotaPercent: 200,
    });
    expect(unit).toContain("Type=oneshot");
    expect(unit).toContain("RemainAfterExit=yes");
    expect(unit).not.toContain("Type=forking");
    expect(unit).not.toContain("Restart=on-failure");
    expect(unit).toContain("User=gamesrv-valheim");
    expect(unit).toContain("Group=gamesrv-valheim");
    expect(unit).toContain("WorkingDirectory=/srv/gamesrv/valheim");
    expect(unit).toContain("Environment=TMUX_TMPDIR=/srv/gamesrv/valheim/.tmux");
    // Nothing writes an environment file for the game (console: rcon is Docker-only).
    expect(unit).not.toContain("EnvironmentFile");
    expect(unit).toContain(
      "ExecStart=/usr/bin/env SHELL=/bin/bash /srv/gamesrv/valheim/vhserver start",
    );
    expect(unit).toContain(
      "ExecStop=/usr/bin/env SHELL=/bin/bash /srv/gamesrv/valheim/vhserver stop",
    );
    expect(unit).toContain("NoNewPrivileges=true");
    expect(unit).toContain("ProtectSystem=strict");
    expect(unit).toContain("ProtectHome=true");
    expect(unit).toContain("PrivateTmp=true");
    expect(unit).toContain("ReadWritePaths=/srv/gamesrv/valheim");
    expect(unit).toContain("TasksMax=512");
    expect(unit).toContain("MemoryMax=4096M");
    expect(unit).toContain("CPUQuota=200%");
    expect(unit).not.toMatch(/RCON|PASSWORD|SECRET/i);
  });

  it("renders a journal sudoers rule with zero wildcards for the read-only journal helper", () => {
    const journalSudoers = renderLinuxGsmJournalSudoers("valheim");
    expect(journalSudoers).not.toMatch(/\*|^Defaults|requiretty/m);
    expect(journalSudoers).toContain(
      "deploy ALL=(root) NOPASSWD: /usr/local/libexec/opscrew-linuxgsm-journal-valheim",
    );
  });

  it("renders a valid POSIX read-only journal helper that validates -n, --since, and -f", () => {
    const helper = renderLinuxGsmJournalHelper("valheim");
    assertValidPosixShell(helper);
    expect(helper).toContain(
      "set -- -u opscrew-gamesrv-valheim.service --utc --output=short-iso-precise --no-pager",
    );
    expect(helper).toContain('exec /usr/bin/journalctl "$@"');
    expect(helper).toContain("Unsupported argument");
  });

  it("renders a valid POSIX stdin-only tmux send helper with hardcoded /usr/bin/tmux", () => {
    const helper = renderLinuxGsmSendHelper("valheim", "vhserver");
    assertValidPosixShell(helper);
    expect(helper).not.toContain("OPSCREW_TMUX_BIN");
    expect(helper).toContain("TMUX_TMPDIR=/srv/gamesrv/valheim/.tmux");
    expect(helper).toContain('sock_dir="$TMUX_TMPDIR/tmux-$(id -u)"');
    expect(helper).toContain('for candidate in "$sock_dir"/vhserver-*; do');
    expect(helper).toContain('/usr/bin/tmux -S "$candidate" has-session -t "=vhserver"');
    expect(helper).toContain('/usr/bin/tmux -S "$sock" send-keys -t "=vhserver:" -l -- "$line"');
    expect(helper).toContain('/usr/bin/tmux -S "$sock" send-keys -t "=vhserver:" Enter');
    expect(linuxGsmUpdateHelperPath("valheim")).toBe(
      "/usr/local/libexec/opscrew-linuxgsm-update-valheim",
    );
  });

  it("captures the active pane in the exact LinuxGSM session on the approved socket", () => {
    const tail = renderLinuxGsmSendHelper("arma", "armarserver", true);
    assertValidPosixShell(tail);
    expect(tail).toContain('for candidate in "$sock_dir"/armarserver-*; do');
    expect(tail).toContain('/usr/bin/tmux -S "$candidate" has-session -t "=armarserver"');
    // -J: a line the pane wrapped comes as one line.
    expect(tail).toContain(
      '/usr/bin/tmux -S "$sock" capture-pane -p -J -S -200 -t "=armarserver:"',
    );
    expect(tail).not.toContain("send-keys");
    // More lines above the 200: the first is left out, as it can start inside a wrapped line.
    expect(tail).toContain("'#{history_size}')");
    expect(tail).toContain("| /usr/bin/sed 1d");
  });

  it("runs the game user's commands with runuser, passing $0 before positional args (N1)", () => {
    const [step] = planLinuxGsm({
      app: "valheim",
      enabled: true,
      serverScript: "vhserver",
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    }).steps;
    if (!step) throw new Error("Expected an install step");
    const { apply } = linuxGsmStepScripts(step);
    expect(apply).not.toMatch(/\bsu -s\b/);
    expect(apply.match(/runuser -u "\$GAME_USER" -- /g)).toHaveLength(5);
    const harness = [
      "set -eu",
      'runuser() { [ "$1" = -u ] && [ "$3" = -- ] || return 9; shift 3; "$@"; }',
      `out1=$(runuser -u gamesrv-valheim -- /bin/sh -c 'printf "%s" "$1"' opscrew /srv/gamesrv/valheim/.tmux)`,
      '[ "$out1" = "/srv/gamesrv/valheim/.tmux" ]',
      `out2=$(runuser -u gamesrv-valheim -- /usr/bin/env SHELL=/bin/bash /bin/sh -c 'printf "%s|%s|%s" "$1" "$2" "$SHELL"' opscrew /srv/gamesrv/valheim vhserver)`,
      '[ "$out2" = "/srv/gamesrv/valheim|vhserver|/bin/bash" ]',
    ].join("\n");
    execFileSync("sh", ["-e"], { input: harness, stdio: ["pipe", "pipe", "pipe"] });
  });

  it("hashes linuxgsm.sh as the game user, only as a regular file and within a time limit", async () => {
    const [step] = planLinuxGsm({
      app: "valheim",
      enabled: true,
      serverScript: "vhserver",
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    }).steps;
    if (!step) throw new Error("Expected an install step");
    const scripts = linuxGsmStepScripts(step);
    let inspected = "";
    await inspectLinuxGsm(
      {
        host: "198.51.100.10",
        run: async (command) => {
          inspected = command;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
      "valheim",
      "vhserver",
      "root",
    );
    for (const script of [inspected, scripts.check, scripts.apply, scripts.verify]) {
      // Within 15 seconds and at most 1 MiB, well inside the inspection's minute.
      expect(script).toContain('runuser -u "$GAME_USER" -- timeout -k 2s 15s /bin/sh -c');
      expect(script).toContain(
        '[ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %s "$1")" -le 1048576 ] || exit 1; exec sha256sum < "$1"',
      );
      expect(script).toContain('opscrew "$HOME_DIR/linuxgsm.sh" </dev/null');
      // Root itself never opens the file in the game user's home.
      expect(script).not.toMatch(/sha256sum "\$(HOME_DIR\/linuxgsm\.sh|lgsm_dest)"/);
    }
    for (const script of [scripts.check, scripts.apply, scripts.verify])
      assertValidPosixShell(script);
  });

  it("binds auto-install and SteamCMD prerequisites to approval before starting the service", () => {
    const plan = planLinuxGsm({
      app: "armar",
      enabled: true,
      serverScript: "armarserver",
      aptPackages: ["libcurl4t64"],
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    });
    const [step] = plan.steps;
    if (!step) throw new Error("Expected an install step");
    expect(step.title).toContain("auto-install");
    expect(step.title).toContain("EULA");
    expect(step.params.installMode).toBe("auto-install-if-missing");
    expect(step.params.baseAptPackages).toContain("libsdl2-2.0-0:i386");
    expect(() =>
      linuxGsmStepScripts({ ...step, params: { ...step.params, baseAptPackages: "curl" } }),
    ).toThrow(/baseAptPackages/);
    const { installMode: _, ...legacy } = step.params;
    expect(() => linuxGsmStepScripts({ ...step, params: legacy })).toThrow(/installMode/);
    expect(hostPlanHash({ ...plan, steps: [{ ...step, params: legacy }] })).not.toBe(
      hostPlanHash(plan),
    );

    const scripts = stepScripts(plan, step);
    expect(scripts.timeoutMs).toBeGreaterThanOrEqual(60 * 60_000);
    expect(scripts.apply).toContain("NEEDS_I386='1'");
    for (const dep of [
      "distro-info",
      "hostname",
      "lib32gcc-s1",
      "lib32stdc++6",
      "pigz",
      "procps",
      "uuid-runtime",
      "libsdl2-2.0-0:i386",
      "libcurl4t64",
    ]) {
      expect(scripts.apply.match(/^APT_PACKAGES='([^']+)'/m)?.[1]?.split(" ")).toContain(dep);
    }
  });

  it("plans deterministic hash-bound install, in-place, and removal host plans", () => {
    const desired = {
      app: "cs2",
      enabled: true,
      serverScript: "cs2server",
      aptPackages: ["lib32gcc-s1", "lib32stdc++6"],
      memoryMb: 8192,
      cpuQuotaPercent: 400,
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    } as const;
    const planA = planLinuxGsm(desired);
    expect(planA.steps).toHaveLength(1);
    expect(planA.steps[0]?.id).toBe("linuxgsm");
    expect(planA.steps[0]?.state).toBe("change");
    expect(hostPlanHash(planA)).toBe(hostPlanHash(planLinuxGsm(desired)));
    expect(hostPlanHash(planLinuxGsm({ ...desired, memoryMb: 12_288 }))).not.toBe(
      hostPlanHash(planA),
    );
    // The agent's sudoers rules and helpers an older version installed are no install parameters.
    const step = planA.steps[0];
    if (!step) throw new Error("Expected an install step");
    const legacies: Record<string, string>[] = [
      { agentUser: "deploy", console: "linuxgsm" },
      { sudoersSha256: sha256Hex("rules") },
    ];
    for (const legacy of legacies) {
      expect(() => stepScripts(planA, { ...step, params: { ...step.params, ...legacy } })).toThrow(
        /invalid parameters/,
      );
    }

    const params = step.params;
    const inPlace = planLinuxGsm({ ...desired, current: installed(String(params.unitSha256)) });
    expect(inPlace.steps[0]?.state).toBe("in-place");

    const removeKeep = planLinuxGsm({ app: "cs2", enabled: false });
    expect(removeKeep.steps[0]?.state).toBe("change");
    expect(removeKeep.steps[0]?.params).toEqual({ app: "cs2", remove: true });
    expect(removeKeep.steps[0]?.title).toContain("files in /srv/gamesrv/cs2 stay");

    const removePurge = planLinuxGsm({ app: "cs2", enabled: false, purgeData: true });
    expect(removePurge.steps[0]?.params).toEqual({ app: "cs2", remove: true, purgeData: true });
    expect(removePurge.steps[0]?.title).toContain("user gamesrv-cs2");
  });

  it("repairs a game home or tmux folder whose owner or mode changed (#398)", () => {
    const desired = {
      app: "cs2",
      enabled: true,
      serverScript: "cs2server",
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    } as const;
    const unitSha256 = String(planLinuxGsm(desired).steps[0]?.params.unitSha256);
    const state = (current: LinuxGsmFacts) => planLinuxGsm({ ...desired, current }).steps[0]?.state;
    expect(state(installed(unitSha256))).toBe("in-place");
    for (const drifted of [
      { homeStat: "998:998:755" },
      { homeStat: "0:0:750" },
      { tmuxDirStat: "998:998:777" },
      { tmuxDirStat: "0:998:700" },
      { userIds: undefined },
      { envPresent: true },
      { sendHelperSha256: sha256Hex("old helper") },
      { journalHelperStat: "0:0:775" },
      { journalHelperStat: "1000:0:755" },
      { journalHelperStat: undefined },
      { journalSudoersStat: "0:0:640" },
    ]) {
      expect(state({ ...installed(unitSha256), ...drifted }), JSON.stringify(drifted)).toBe(
        "change",
      );
    }
  });

  it("generates symlink-hardened POSIX check/apply/verify scripts via stepScripts", () => {
    const installPlan = planLinuxGsm({
      app: "pz",
      enabled: true,
      serverScript: "pzserver",
      aptPackages: ["libc6:i386", "lib32gcc-s1"],
      memoryMb: 6144,
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    });
    const step = installPlan.steps[0];
    expect(step).toBeDefined();
    if (step === undefined) return;

    const scripts = stepScripts(installPlan, step);
    assertValidPosixShell(scripts.check);
    assertValidPosixShell(scripts.apply);
    assertValidPosixShell(scripts.verify);

    // C1: symlink checks, root-only temp dir, the game user writes inside $HOME_DIR
    expect(scripts.apply).toContain("ETC_DIR='/etc/opscrew/gamesrv'");
    expect(scripts.apply).toContain('[ ! -L "$TMUX_DIR" ] || fail');
    expect(scripts.apply).toContain('[ ! -L "$lgsm_dest" ] || fail');
    expect(scripts.apply).toContain("mktemp -d /tmp/opscrew-lgsm.XXXXXX");
    expect(scripts.apply).toContain('runuser -u "$GAME_USER" -- /bin/sh -c');
    expect(scripts.apply).toContain(' opscrew "$TMUX_DIR"');
    expect(scripts.apply).toContain(' opscrew "$lgsm_dest"');
    expect(scripts.apply).toContain(' opscrew "$HOME_DIR" "$SERVER_SCRIPT"');
    // The empty environment file of older versions goes; nothing creates it again.
    expect(scripts.apply).toContain('rm -f "$ENV_PATH"');
    expect(scripts.apply).not.toMatch(/install [^\n]*"\$ENV_PATH"/);
    expect(scripts.check).toContain('[ ! -e "$ENV_PATH" ] && [ ! -L "$ENV_PATH" ] || ok=0');
    // Without the agent's own step, the agent files an older version installed go.
    expect(scripts.apply).toContain(
      'rm -f "$SUDOERS_PATH" "$UPDATE_HELPER_PATH" "$SEND_HELPER_PATH"',
    );
    // visudo checks only the read-only journal helper's sudoers file, and fails closed without it.
    expect(scripts.apply).toContain(
      'fail "visudo is required to validate $JOURNAL_SUDOERS_PATH before installing."',
    );
    expect(scripts.apply.match(/visudo -cf/g)).toEqual(["visudo -cf"]);
    // L1: permission checks in check script
    expect(scripts.check).toContain("$g_uid:$g_gid:750");
    expect(scripts.check).toContain("$g_uid:$g_gid:700");
    // L2 & L3: nologin shell and enable --now
    expect(scripts.apply).toContain("nologin_shell=/usr/sbin/nologin");
    expect(scripts.apply).toContain('--shell "$nologin_shell" "$GAME_USER"');
    expect(scripts.apply).toContain('systemctl enable --now "$UNIT_NAME"');
    // i386 support
    expect(scripts.apply).toContain("NEEDS_I386='1'");
    expect(scripts.apply).toContain("dpkg --add-architecture i386");
    expect(scripts.apply).toContain(LINUXGSM_BASE_APT_PACKAGES[0]);

    const noI386Plan = planLinuxGsm({
      app: "mc",
      enabled: true,
      serverScript: "mcserver",
      aptPackages: ["openjdk-21-jre-headless"],
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    });
    const [noI386] = noI386Plan.steps;
    if (!noI386) throw new Error("Expected an install step");
    const noI386Scripts = linuxGsmStepScripts(noI386);
    assertValidPosixShell(noI386Scripts.check);
    assertValidPosixShell(noI386Scripts.apply);
    assertValidPosixShell(noI386Scripts.verify);
    expect(noI386Scripts.apply).toContain("NEEDS_I386='0'");
    expect(noI386Scripts.apply).toContain(
      "JOURNAL_HELPER_PATH='/usr/local/libexec/opscrew-linuxgsm-journal-mc'",
    );
    expect(noI386Scripts.apply).toContain(
      "JOURNAL_SUDOERS_PATH='/etc/sudoers.d/opscrew-linuxgsm-journal-mc'",
    );
    expect(noI386Scripts.verify).toContain("fail() {");
    expect(noI386Scripts.verify).not.toContain("apt_get() {");

    const removePlan = planLinuxGsm({ app: "pz", enabled: false, purgeData: true });
    const [remove] = removePlan.steps;
    if (!remove) throw new Error("Expected a removal step");
    const removeScripts = stepScripts(removePlan, remove);
    assertValidPosixShell(removeScripts.check);
    assertValidPosixShell(removeScripts.apply);
    assertValidPosixShell(removeScripts.verify);
    expect(removeScripts.apply).toContain("PURGE_DATA='1'");
    for (const script of [removeScripts.apply, removeScripts.verify]) {
      expect(script).toContain("fail() {");
      expect(script).not.toContain("apt_get() {");
    }
    expect(removeScripts.apply).toContain('"$JOURNAL_HELPER_PATH"');
    expect(removeScripts.apply).toContain('"$JOURNAL_SUDOERS_PATH"');
    expect(removeScripts.apply).toContain('"$UPDATE_HELPER_PATH"');
    expect(removeScripts.apply).toContain('"$ENV_PATH"');
    expect(removeScripts.apply).toContain('[ ! -L "$HOME_DIR" ] || fail');
    expect(removeScripts.apply).toContain('[ ! -L "$ROOT_DIR" ] || fail');
    // The game user's processes stop before userdel, which otherwise refuses with a clear message.
    const purge = removeScripts.apply;
    expect(purge.indexOf('pkill -KILL -u "$GAME_USER"')).toBeGreaterThan(-1);
    const removeHome = 'rm -rf --one-file-system "$HOME_DIR"';
    expect(purge.indexOf('pkill -KILL -u "$GAME_USER"')).toBeLessThan(purge.indexOf(removeHome));
    expect(purge.indexOf(removeHome)).toBeLessThan(purge.indexOf('userdel "$GAME_USER"'));
    // Its crontab and its files in the shared temporary folders go before the user does.
    expect(purge.indexOf('crontab -r -u "$GAME_USER"')).toBeGreaterThan(
      purge.indexOf('pkill -KILL -u "$GAME_USER"'),
    );
    expect(purge.indexOf('find "$dir" -xdev -user "$GAME_USER" -delete')).toBeLessThan(
      purge.indexOf('userdel "$GAME_USER"'),
    );
    expect(purge).not.toMatch(/find [^\n]*(-L|-follow)/);
    expect(purge).toContain('fail "Could not delete the user $GAME_USER.');
    expect(purge).not.toMatch(/userdel[^\n]*\|\| true/);
  });

  it("refuses tampered hashes, unpinned URLs, and duplicate aptPackages", () => {
    const plan = planLinuxGsm({
      app: "valheim",
      enabled: true,
      serverScript: "vhserver",
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
    });
    const [step] = plan.steps;
    if (!step) throw new Error("Expected an install step");
    const tampered = { ...step, params: { ...step.params, unitSha256: "0".repeat(64) } };
    expect(() => linuxGsmStepScripts(tampered)).toThrow(/unitSha256/);

    expect(() =>
      planLinuxGsm({
        app: "valheim",
        enabled: true,
        serverScript: "vhserver",
        linuxgsmUrl: "https://example.com/linuxgsm.sh",
        linuxgsmSha256: PIN_SHA,
      }),
    ).toThrow(/linuxgsmUrl/);

    expect(() =>
      planLinuxGsm({
        app: "valheim",
        enabled: true,
        serverScript: "vhserver",
        aptPackages: ["lib32gcc-s1", "lib32gcc-s1"],
        linuxgsmUrl: PIN_URL,
        linuxgsmSha256: PIN_SHA,
      }),
    ).toThrow(/duplicates/);
  });

  it("inspects host state via read-only inspectLinuxGsm and parses facts", async () => {
    const unitSha = sha256Hex("unit");
    const sudoSha = sha256Hex("sudo");
    const helperSha = sha256Hex("helper");
    const stdout = [
      "user=present",
      "user_ids=998:997",
      "home=present",
      "home_stat=998:997:750",
      "tmux_dir=present",
      "tmux_dir_stat=998:997:700",
      "env_file=present",
      `linuxgsm_sha256=${PIN_SHA}`,
      "server_script=present",
      "game_files=absent",
      `unit_sha256=${unitSha}`,
      "unit_active=active",
      "unit_enabled=yes",
      "unit_failed=no",
      `sudoers_sha256=${sudoSha}`,
      `send_helper_sha256=${helperSha}`,
      "journal_helper_stat=0:0:755",
      "journal_sudoers_stat=0:0:440",
    ].join("\n");

    expect(parseLinuxGsmFacts(stdout)).toEqual({
      userPresent: true,
      userIds: "998:997",
      homePresent: true,
      homeStat: "998:997:750",
      tmuxDirPresent: true,
      tmuxDirStat: "998:997:700",
      envPresent: true,
      linuxgsmSha256: PIN_SHA,
      serverScriptPresent: true,
      gameFilesPresent: false,
      unitSha256: unitSha,
      unitActive: true,
      unitEnabled: true,
      unitFailed: false,
      sudoersSha256: sudoSha,
      sendHelperSha256: helperSha,
      journalHelperStat: "0:0:755",
      journalSudoersStat: "0:0:440",
    });

    const remote: RemoteExec = {
      host: "198.51.100.10",
      run: async () => ({ exitCode: 0, stdout, stderr: "", timedOut: false }),
    };
    const facts = await inspectLinuxGsm(remote, "valheim", "vhserver", "root");
    expect(facts.userPresent).toBe(true);
    expect(facts.envPresent).toBe(true);
    expect(facts.unitActive).toBe(true);
    expect(facts.linuxgsmSha256).toBe(PIN_SHA);
  });

  it("lists each app's game service and game folder from the server's inspection (#398)", () => {
    const text = [
      "cs2 home",
      "arma unit",
      "cs2 unit",
      "Bad unit",
      "x unit extra",
      "kept home",
      "old env",
      "gone journal",
      "user gamesrv-old",
      "user root",
      "user gamesrv-",
      "",
    ].join("\n");
    expect(parseLinuxGsmInstalls(text)).toEqual([
      { app: "arma", unit: true, home: false },
      { app: "cs2", unit: true, home: true },
      { app: "gone", unit: false, home: false, journal: true },
      { app: "kept", unit: false, home: true },
      { app: "old", unit: false, home: false, env: true },
    ]);
    expect(parseLinuxGsmUsers(text)).toEqual(["gamesrv-old"]);
  });

  it("removes the app's service in a teardown, and its user and files only with its data (#398)", () => {
    const facts = (linuxGsm: HostFacts["linuxGsm"]) => ({ linuxGsm }) as HostFacts;
    const both = facts([{ app: "cs2", unit: true, home: true }]);
    expect(linuxGsmTeardownStep(both, "cs2", false)).toMatchObject({
      id: "linuxgsm",
      state: "change",
      params: { app: "cs2", remove: true },
    });
    expect(linuxGsmTeardownStep(both, "cs2", false)?.params.purgeData).toBeUndefined();
    expect(linuxGsmTeardownStep(both, "cs2", true)?.params).toEqual({
      app: "cs2",
      remove: true,
      purgeData: true,
    });
    const filesOnly = facts([{ app: "cs2", unit: false, home: true }]);
    expect(linuxGsmTeardownStep(filesOnly, "cs2", false)).toBeUndefined();
    expect(linuxGsmTeardownStep(filesOnly, "cs2", true)?.params.purgeData).toBe(true);
    expect(linuxGsmTeardownStep(both, "other", true)).toBeUndefined();
    expect(linuxGsmTeardownStep({} as HostFacts, "cs2", true)).toBeUndefined();
    // A game user whose unit and folder are gone goes with the data.
    const userOnly = { linuxGsmUsers: ["gamesrv-cs2"] } as HostFacts;
    expect(linuxGsmTeardownStep(userOnly, "cs2", false)).toBeUndefined();
    expect(linuxGsmTeardownStep(userOnly, "cs2", true)?.params).toEqual({
      app: "cs2",
      remove: true,
      purgeData: true,
    });
    // An environment file left without its unit goes in any teardown.
    const envOnly = facts([{ app: "cs2", unit: false, home: false, env: true }]);
    expect(linuxGsmTeardownStep(envOnly, "cs2", false)?.params).toEqual({
      app: "cs2",
      remove: true,
    });
    // So does a journal helper or its sudoers rule left without the unit.
    const journalOnly = facts([{ app: "cs2", unit: false, home: false, journal: true }]);
    expect(linuxGsmTeardownStep(journalOnly, "cs2", false)?.params).toEqual({
      app: "cs2",
      remove: true,
    });

    const undo = linuxGsmUndoSteps(
      facts([
        { app: "cs2", unit: true, home: true },
        { app: "kept", unit: false, home: true },
        { app: "old", unit: false, home: false, env: true },
        { app: "rules", unit: false, home: false, journal: true },
      ]),
    );
    expect(undo.map((step) => step.params.app)).toEqual(["cs2", "old", "rules"]);
    expect(undo[0]).toMatchObject({
      id: "linuxgsm",
      scope: "shared",
      params: { app: "cs2", remove: true },
    });
    expect(undo[0]?.params.purgeData).toBeUndefined();
  });

  it("tells an installed service or leftover agent file from a removed one", () => {
    const gone: LinuxGsmFacts = {
      userPresent: true,
      homePresent: true,
      tmuxDirPresent: true,
      serverScriptPresent: true,
      unitActive: false,
      unitEnabled: false,
      envPresent: false,
    };
    expect(linuxGsmInstalled(gone)).toBe(false);
    for (const left of [
      { unitActive: true },
      { unitEnabled: true },
      { unitSha256: sha256Hex("unit") },
      { nativeAgentPresent: true },
      { sudoersSha256: sha256Hex("rules") },
      { updateHelperSha256: sha256Hex("helper") },
      { sendHelperSha256: sha256Hex("helper") },
      { envPresent: true },
    ]) {
      expect(linuxGsmInstalled({ ...gone, ...left }), JSON.stringify(left)).toBe(true);
    }
  });
});

/** An intact install's facts with the unit `unitSha256`. */
function installed(unitSha256: string): LinuxGsmFacts {
  return {
    userPresent: true,
    userIds: "998:997",
    homePresent: true,
    homeStat: "998:997:750",
    tmuxDirPresent: true,
    tmuxDirStat: "998:997:700",
    envPresent: false,
    linuxgsmSha256: PIN_SHA,
    serverScriptPresent: true,
    gameFilesPresent: true,
    unitSha256,
    journalHelperSha256: sha256Hex(renderLinuxGsmJournalHelper("cs2")),
    journalSudoersSha256: sha256Hex(renderLinuxGsmJournalSudoers("cs2")),
    journalHelperStat: "0:0:755",
    journalSudoersStat: "0:0:440",
    unitActive: true,
    unitEnabled: true,
    unitFailed: false,
  };
}

describe("the game's unit after the private network (feature 093, D5)", () => {
  const base = {
    app: "armar",
    enabled: true,
    serverScript: "armarserver",
    linuxgsmUrl: PIN_URL,
    linuxgsmSha256: PIN_SHA,
  } as const;
  const fixtures = {
    plain: base,
    limited: {
      ...base,
      aptPackages: ["libcurl4t64"],
      memoryMb: 8192,
      cpuQuotaPercent: 400,
    },
  } as const;

  it("keeps the unit, the step and the host plan's hash of every existing fixture", () => {
    for (const [name, options] of Object.entries(fixtures)) {
      const plan = planLinuxGsm(options);
      const [step] = plan.steps;
      if (!step) throw new Error("Expected an install step");
      expect(renderLinuxGsmUnit(options)).toMatchSnapshot(`${name} unit`);
      expect(step).toMatchSnapshot(`${name} step`);
      expect(stepScripts(plan, step).apply).toMatchSnapshot(`${name} apply`);
      expect(hostPlanHash(plan)).toMatchSnapshot(`${name} hash`);
    }
  });

  it("orders the unit after wg-quick.target with Wants= and After= only", () => {
    const unit = renderLinuxGsmUnit({
      app: base.app,
      serverScript: base.serverScript,
      afterPrivateNetwork: true,
    });
    const section = unit.slice(unit.indexOf("[Unit]"), unit.indexOf("[Service]"));
    expect(section.split("\n").filter((line) => /^(After|Wants)=/.test(line))).toEqual([
      "After=network-online.target",
      "Wants=network-online.target",
      "Wants=wg-quick.target",
      "After=wg-quick.target",
    ]);
    expect(unit).not.toMatch(/^(Requires|BindsTo)=/m);
    // Only these two lines differ from the unit without the option.
    const plain = renderLinuxGsmUnit({ app: base.app, serverScript: base.serverScript });
    expect(unit.replace("Wants=wg-quick.target\nAfter=wg-quick.target\n", "")).toBe(plain);
  });

  it("binds the ordering into the step and its hash, says a running game isn't restarted, and renders valid shell", () => {
    const plain = planLinuxGsm(base);
    const plan = planLinuxGsm({ ...base, afterPrivateNetwork: true });
    const [step] = plan.steps;
    if (!step) throw new Error("Expected an install step");
    expect(step.params.afterPrivateNetwork).toBe(true);
    expect(step.params.unitSha256).toBe(
      sha256Hex(
        renderLinuxGsmUnit({
          app: base.app,
          serverScript: base.serverScript,
          afterPrivateNetwork: true,
        }),
      ),
    );
    expect(step.title).toContain("starts after the private network");
    expect(step.title).toContain("a running game isn't restarted");
    expect(hostPlanHash(plan)).not.toBe(hostPlanHash(plain));
    // false is no option: the plan stays as without it.
    expect(hostPlanHash(planLinuxGsm({ ...base, afterPrivateNetwork: false }))).toBe(
      hostPlanHash(plain),
    );
    // Dropping the ordering from an approved step no longer matches its unit's digest.
    const { afterPrivateNetwork: _, ...withoutOrdering } = step.params;
    expect(() => linuxGsmStepScripts({ ...step, params: withoutOrdering })).toThrow(/unitSha256/);

    const scripts = stepScripts(plan, step);
    for (const script of [scripts.check, scripts.apply, scripts.verify]) {
      assertValidPosixShell(script);
    }
    expect(scripts.apply).toContain("systemctl daemon-reload");
    expect(scripts.apply).toContain('systemctl enable --now "$UNIT_NAME"');
    expect(scripts.apply).not.toMatch(
      /systemctl (re)?start|systemctl (try-)?restart|reload-or-restart/,
    );

    // An install with today's unit needs the new one: the step changes.
    const cs2 = { ...base, app: "cs2" };
    const current = installed(String(planLinuxGsm(cs2).steps[0]?.params.unitSha256));
    expect(planLinuxGsm({ ...cs2, current }).steps[0]?.state).toBe("in-place");
    expect(planLinuxGsm({ ...cs2, afterPrivateNetwork: true, current }).steps[0]?.state).toBe(
      "change",
    );
  });

  it("removes the unit as today with the option set", () => {
    for (const purgeData of [false, true]) {
      const removal = { app: base.app, enabled: false, purgeData } as const;
      expect(planLinuxGsm({ ...removal, afterPrivateNetwork: true })).toEqual(
        planLinuxGsm(removal),
      );
    }
  });
});

describe("native migration seed in the linuxgsm step (feature 092, T9207)", () => {
  const MIGRATION_ID = "m-20261217-1a2b3c";
  const base = {
    app: "armar",
    enabled: true,
    serverScript: "armarserver",
    linuxgsmUrl: PIN_URL,
    linuxgsmSha256: PIN_SHA,
  } as const;

  const OLD_REFUSAL_LINE =
    '  [ -z "$containers" ] || fail "A Docker app container still exists for $APP. In-place migration is unsupported. Set game.runtime back to docker in opscrew/declared.yaml and run opscrew design again, or back up the game and provision LinuxGSM on a fresh dedicated server."';
  const NEW_REFUSAL_LINE =
    '  [ -z "$containers" ] || fail "A Docker app container still exists for $APP. Run opscrew game migrate to move the world to native LinuxGSM, or set game.runtime back to docker in opscrew/declared.yaml and run opscrew design again."';

  it("keeps params, plan, hash and scripts byte-identical without seedFrom, allowing only the Docker refusal line to differ", () => {
    const cases = [
      {
        name: "plain",
        options: base,
        expectedHash: "096fe089f6319e15fde53769996195d9b791e0373e981c1c2e7d44937883a70f",
      },
      {
        name: "limited",
        options: {
          ...base,
          aptPackages: ["libcurl4t64"],
          memoryMb: 8192,
          cpuQuotaPercent: 400,
        },
        expectedHash: "7e6571a81fa4277bfb2510cd84283c29c9aad94820b45221e3ad7eecbb55240a",
      },
    ] as const;

    for (const c of cases) {
      const plan = planLinuxGsm(c.options);
      const planWithUndef = planLinuxGsm({ ...c.options, seedFrom: undefined });
      expect(planWithUndef).toEqual(plan);
      expect(hostPlanHash(plan)).toBe(c.expectedHash);
      expect(hostPlanHash(planWithUndef)).toBe(c.expectedHash);

      const [step] = plan.steps;
      if (!step) throw new Error(`Expected step for ${c.name}`);
      expect("seedFrom" in step.params).toBe(false);

      const [stepWithUndef] = planWithUndef.steps;
      if (!stepWithUndef) throw new Error(`Expected stepWithUndef for ${c.name}`);
      const scripts = stepScripts(plan, step);
      const scriptsWithUndef = stepScripts(planWithUndef, stepWithUndef);
      expect(scriptsWithUndef).toEqual(scripts);

      // No seed variables or migration helpers leak into non-seed scripts
      for (const s of [scripts.check, scripts.apply, scripts.verify]) {
        expect(s).not.toContain("MIGRATION_ID=");
        expect(s).not.toContain("SEEDED_MARKER=");
        expect(s).not.toContain("verify_archive_against_state");
        expect(s).not.toContain("extract_migrated_archive");
        expect(s).not.toContain("acquire_move_lock");
      }

      // The single allowed difference in apply is the Docker refusal line
      expect(scripts.apply).toContain(NEW_REFUSAL_LINE);
      expect(scripts.apply).not.toContain(OLD_REFUSAL_LINE);
      const restored = scripts.apply.replace(NEW_REFUSAL_LINE, OLD_REFUSAL_LINE);
      const origLines = restored.split("\n");
      const currLines = scripts.apply.split("\n");
      expect(currLines.length).toBe(origLines.length);
      const diffs = currLines
        .map((line, i) => (line !== origLines[i] ? { i, before: origLines[i], after: line } : null))
        .filter((d) => d !== null);
      expect(diffs).toEqual([
        {
          i: expect.any(Number),
          before: OLD_REFUSAL_LINE,
          after: NEW_REFUSAL_LINE,
        },
      ]);
    }
  });

  it("rewords the non-seed Docker refusal line to name opscrew game migrate and setting game.runtime back to docker", () => {
    const [step] = planLinuxGsm(base).steps;
    if (!step) throw new Error("Expected an install step");
    const { apply } = linuxGsmStepScripts(step);
    expect(apply).toContain("opscrew game migrate");
    expect(apply).toContain("game.runtime back to docker");
  });

  it("accepts valid migration ids for seedFrom and refuses any id outside ^m-[0-9]{8}-[0-9a-f]{6}$", () => {
    for (const validId of ["m-20261217-1a2b3c", "m-20260101-000000", "m-20991231-abcdef"]) {
      const plan = planLinuxGsm({ ...base, seedFrom: validId });
      const [step] = plan.steps;
      if (!step) throw new Error("Expected an install step");
      expect(step.params.seedFrom).toBe(validId);
      expect(step.title).toContain(validId);
      expect(step.title).not.toContain("auto-install");
      const scripts = stepScripts(plan, step);
      for (const s of [scripts.check, scripts.apply, scripts.verify]) {
        assertValidPosixShell(s);
      }
    }

    const plainHash = hostPlanHash(planLinuxGsm(base));
    const seedA = hostPlanHash(planLinuxGsm({ ...base, seedFrom: "m-20261217-1a2b3c" }));
    const seedB = hostPlanHash(planLinuxGsm({ ...base, seedFrom: "m-20261217-654321" }));
    expect(seedA).not.toBe(plainHash);
    expect(seedA).not.toBe(seedB);

    const badIds = [
      "",
      "m-20261217-1A2B3C",
      "m-2026121-1a2b3c",
      "m-20261217-1a2b3",
      "m-20261217-1a2b3cd",
      "x-20261217-1a2b3c",
      "../m-20261217-1a2b3c",
      "m-20261217-1a2b3c; rm -rf /",
    ];
    const [validStep] = planLinuxGsm({ ...base, seedFrom: MIGRATION_ID }).steps;
    if (!validStep) throw new Error("Expected an install step");

    for (const bad of badIds) {
      expect(() => planLinuxGsm({ ...base, seedFrom: bad }), bad).toThrow(/seedFrom/);
      expect(
        () => linuxGsmStepScripts({ ...validStep, params: { ...validStep.params, seedFrom: bad } }),
        bad,
      ).toThrow(/seedFrom/);
    }
  });

  it("embeds lock, archive/manifest verification, owner extraction, link rewrite, and created-only Docker check with seedFrom", () => {
    const plan = planLinuxGsm({ ...base, seedFrom: MIGRATION_ID });
    const [step] = plan.steps;
    if (!step) throw new Error("Expected an install step");
    const scripts = stepScripts(plan, step);

    assertValidPosixShell(scripts.check);
    assertValidPosixShell(scripts.apply);
    assertValidPosixShell(scripts.verify);

    expect(scripts.apply).toContain(`MIGRATION_ID='${MIGRATION_ID}'`);
    expect(scripts.apply).toContain("SEEDED_MARKER='/etc/opscrew/gamesrv/armar.seeded'");
    expect(scripts.check).toContain("SEEDED_MARKER='/etc/opscrew/gamesrv/armar.seeded'");
    expect(scripts.verify).toContain("SEEDED_MARKER='/etc/opscrew/gamesrv/armar.seeded'");
    expect(scripts.apply).toContain("OLD_HOME='/data'");
    expect(scripts.apply).toContain("NEW_HOME='/srv/gamesrv/armar'");
    expect(scripts.apply).toContain("( acquire_move_lock )");
    expect(scripts.apply).toContain("verify_archive_against_state");
    expect(scripts.apply).toContain("check_archive_matches_manifest");
    expect(scripts.apply).toContain('tar --quoting-style=literal -tf "$_cm_archive" 2>/dev/null');
    expect(scripts.apply).toContain("extract_migrated_archive");
    expect(scripts.apply).toContain("rewrite_migrated_links");
    expect(scripts.apply).toContain("verify_migrated_manifest");
    expect(scripts.apply).toContain("--format '{{.ID}} {{.State}}'");
    expect(scripts.apply).toContain('$2 != "created"');
    // Mandatory shell safety: never use awk -v or su -s
    expect(scripts.apply).not.toMatch(/\bawk\s+-v\b/);
    expect(scripts.apply).not.toMatch(/\bsu -s\b/);
    // Seeded apply never runs auto-install
    const nonCommentLines = scripts.apply
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(nonCommentLines).not.toContain("auto-install");

    // Ordering: early Docker check -> apt -> launcher -> verify archive -> TOCTOU Docker check -> extract -> rewrite links -> manifest -> seeded marker -> final probe
    const earlyDockerIdx = scripts.apply.indexOf("\ncheck_docker_containers_for_seed\n");
    const aptIdx = scripts.apply.indexOf("apt_get update");
    const launcherIdx = scripts.apply.indexOf('./linuxgsm.sh "$2"');
    const verifyArchiveIdx = scripts.apply.indexOf('verify_archive_against_state "$MOVE_DIR"');
    const lateDockerIdx = scripts.apply.lastIndexOf("check_docker_containers_for_seed");
    const extractIdx = scripts.apply.indexOf('extract_migrated_archive "$HOME_DIR"');
    const rewriteIdx = scripts.apply.indexOf('rewrite_migrated_links "$HOME_DIR"');
    const manifestIdx = scripts.apply.indexOf('verify_migrated_manifest "$HOME_DIR"');
    const seededMarkerIdx = scripts.apply.indexOf('write_file "$SEEDED_MARKER" 0600');
    const finalProbeIdx = scripts.apply.lastIndexOf("probe_game_files || fail");
    expect(earlyDockerIdx).toBeGreaterThan(-1);
    expect(aptIdx).toBeGreaterThan(earlyDockerIdx);
    expect(launcherIdx).toBeGreaterThan(aptIdx);
    expect(verifyArchiveIdx).toBeGreaterThan(launcherIdx);
    expect(lateDockerIdx).toBeGreaterThan(verifyArchiveIdx);
    expect(extractIdx).toBeGreaterThan(lateDockerIdx);
    expect(rewriteIdx).toBeGreaterThan(extractIdx);
    expect(manifestIdx).toBeGreaterThan(rewriteIdx);
    expect(seededMarkerIdx).toBeGreaterThan(manifestIdx);
    expect(finalProbeIdx).toBeGreaterThan(seededMarkerIdx);
  });
});
