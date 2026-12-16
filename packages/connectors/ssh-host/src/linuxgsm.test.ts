import { execFileSync } from "node:child_process";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { hostPlanHash } from "./hash";
import {
  inspectLinuxGsm,
  LINUXGSM_BASE_APT_PACKAGES,
  LINUXGSM_ETC_DIR,
  linuxGsmEnvPath,
  linuxGsmHomeDir,
  linuxGsmJournalHelperPath,
  linuxGsmJournalSudoersPath,
  linuxGsmSendHelperPath,
  linuxGsmStepScripts,
  linuxGsmSudoersPath,
  linuxGsmTmuxDir,
  linuxGsmUnitName,
  linuxGsmUnitPath,
  linuxGsmUpdateHelperPath,
  linuxGsmUser,
  parseLinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmJournalHelper,
  renderLinuxGsmJournalSudoers,
  renderLinuxGsmSendHelper,
  renderLinuxGsmSudoers,
  renderLinuxGsmUnit,
  renderLinuxGsmUpdateHelper,
} from "./linuxgsm";
import { stepScripts } from "./steps";

const PIN_URL =
  "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh";
const PIN_SHA = "f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e";

function assertValidPosixShell(script: string): void {
  execFileSync("sh", ["-n"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
}

describe("bare-metal LinuxGSM host step (feature 082, ADR 0043)", () => {
  it("computes deterministic paths (with root-only .env dir) and clamps Linux usernames to <= 32 characters", () => {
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

  it("renders a hardened Type=oneshot systemd unit with PrivateTmp, TMUX_TMPDIR, root-owned EnvironmentFile, and cgroup limits", () => {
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
    expect(unit).toContain("EnvironmentFile=-/etc/opscrew/gamesrv/valheim.env");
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

  it("renders fixed-argument sudoers rules with zero wildcards and explicit no-args marker for send helper", () => {
    const lgsmSudoers = renderLinuxGsmSudoers({
      app: "valheim",
      serverScript: "vhserver",
      agentUser: "deploy",
      console: "linuxgsm",
    });
    expect(lgsmSudoers).not.toMatch(/\*|^Defaults|requiretty/m);
    expect(lgsmSudoers).toContain(
      "deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start opscrew-gamesrv-valheim.service, /usr/bin/systemctl stop opscrew-gamesrv-valheim.service, /usr/bin/systemctl restart opscrew-gamesrv-valheim.service, /usr/bin/systemctl is-active opscrew-gamesrv-valheim.service",
    );
    expect(lgsmSudoers).toContain(
      'deploy ALL=(root) NOPASSWD: /usr/local/libexec/opscrew-linuxgsm-update-valheim ""',
    );
    expect(lgsmSudoers).toContain(
      'deploy ALL=(gamesrv-valheim) NOPASSWD: /usr/local/libexec/opscrew-linuxgsm-send-valheim ""',
    );

    const rconSudoers = renderLinuxGsmSudoers({
      app: "valheim",
      serverScript: "vhserver",
      agentUser: "deploy",
      console: "rcon",
    });
    expect(rconSudoers).not.toMatch(/\*|^Defaults|requiretty/m);
    expect(rconSudoers).not.toContain("opscrew-linuxgsm-send-valheim");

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

  it("renders a valid POSIX stdin-only tmux send helper with hardcoded /usr/bin/tmux and root-owned update wrapper", () => {
    const helper = renderLinuxGsmSendHelper("valheim", "vhserver");
    assertValidPosixShell(helper);
    expect(helper).not.toContain("OPSCREW_TMUX_BIN");
    expect(helper).toContain("TMUX_TMPDIR=/srv/gamesrv/valheim/.tmux");
    expect(helper).toContain('sock_dir="$TMUX_TMPDIR/tmux-$(id -u)"');
    expect(helper).toContain('for candidate in "$sock_dir"/vhserver-*; do');
    expect(helper).toContain('/usr/bin/tmux -S "$candidate" has-session -t "=vhserver"');
    expect(helper).toContain('/usr/bin/tmux -S "$sock" send-keys -t "=vhserver:" -l -- "$line"');
    expect(helper).toContain('/usr/bin/tmux -S "$sock" send-keys -t "=vhserver:" Enter');

    const updateHelper = renderLinuxGsmUpdateHelper("valheim", "vhserver");
    assertValidPosixShell(updateHelper);
    expect(linuxGsmUpdateHelperPath("valheim")).toBe(
      "/usr/local/libexec/opscrew-linuxgsm-update-valheim",
    );
    expect(updateHelper).toContain("/usr/bin/systemctl stop opscrew-gamesrv-valheim.service");
    expect(updateHelper).toContain(
      `/usr/sbin/runuser -u gamesrv-valheim -- /bin/bash -c 'cd "$1" && TMUX_TMPDIR="$2" ./"$3" update' opscrew /srv/gamesrv/valheim /srv/gamesrv/valheim/.tmux vhserver || rc=$?`,
    );
    expect(updateHelper).toContain("/usr/bin/systemctl start opscrew-gamesrv-valheim.service");
    expect(updateHelper).toContain('exit "$rc"');
  });

  it("captures the active pane in the exact LinuxGSM session on the approved socket", () => {
    const tail = renderLinuxGsmSendHelper("arma", "armarserver", true);
    assertValidPosixShell(tail);
    expect(tail).toContain('for candidate in "$sock_dir"/armarserver-*; do');
    expect(tail).toContain('/usr/bin/tmux -S "$candidate" has-session -t "=armarserver"');
    expect(tail).toContain('/usr/bin/tmux -S "$sock" capture-pane -p -S -200 -t "=armarserver:"');
    expect(tail).not.toContain("send-keys");
  });

  it("passes $0 placeholder before positional args in all su -c calls (util-linux semantics, N1)", () => {
    const harness = [
      "set -eu",
      "su() {",
      '  while [ "$#" -gt 0 ]; do',
      '    case "$1" in',
      "      -s) shift 2 ;;",
      '      -c) cmd="$2"; shift 2 ;;',
      "      --) shift; break ;;",
      "      *) shift ;;",
      "    esac",
      "  done",
      '  sh -c "$cmd" "$@"',
      "}",
      `out1=$(su -s /bin/sh gamesrv-valheim -c 'printf "%s" "$1"' -- opscrew /srv/gamesrv/valheim/.tmux)`,
      '[ "$out1" = "/srv/gamesrv/valheim/.tmux" ]',
      `out2=$(su -s /bin/bash gamesrv-valheim -c 'printf "%s|%s" "$1" "$2"' -- opscrew /srv/gamesrv/valheim vhserver)`,
      '[ "$out2" = "/srv/gamesrv/valheim|vhserver" ]',
    ].join("\n");
    execFileSync("sh", ["-e"], { input: harness, stdio: ["pipe", "pipe", "pipe"] });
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
    const planA = planLinuxGsm({
      app: "cs2",
      enabled: true,
      serverScript: "cs2server",
      aptPackages: ["lib32gcc-s1", "lib32stdc++6"],
      memoryMb: 8192,
      cpuQuotaPercent: 400,
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
      agentUser: "deploy",
      console: "linuxgsm",
    });
    expect(planA.steps).toHaveLength(1);
    expect(planA.steps[0]?.id).toBe("linuxgsm");
    expect(planA.steps[0]?.state).toBe("change");

    const planB = planLinuxGsm({
      app: "cs2",
      enabled: true,
      serverScript: "cs2server",
      aptPackages: ["lib32gcc-s1", "lib32stdc++6"],
      memoryMb: 8192,
      cpuQuotaPercent: 400,
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
      agentUser: "deploy",
      console: "linuxgsm",
    });
    expect(hostPlanHash(planA)).toBe(hostPlanHash(planB));

    const planBigger = planLinuxGsm({
      app: "cs2",
      enabled: true,
      serverScript: "cs2server",
      aptPackages: ["lib32gcc-s1", "lib32stdc++6"],
      memoryMb: 12_288,
      cpuQuotaPercent: 400,
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
      agentUser: "deploy",
      console: "linuxgsm",
    });
    expect(hostPlanHash(planBigger)).not.toBe(hostPlanHash(planA));

    const params = planA.steps[0]?.params ?? {};
    const rules = renderLinuxGsmSudoers({
      app: "cs2",
      serverScript: "cs2server",
      agentUser: "deploy",
      console: "linuxgsm",
    });
    expect(params.sudoersSha256).toBe(sha256Hex(rules));
    const previous = sha256Hex(rules.replace("\n", "\nDefaults:deploy !requiretty\n"));
    const stale = {
      ...planA,
      steps: planA.steps.map((step) => ({
        ...step,
        params: { ...step.params, sudoersSha256: previous },
      })),
    };
    expect(hostPlanHash(stale)).not.toBe(hostPlanHash(planA));
    const staleStep = stale.steps[0];
    if (!staleStep) throw new Error("Missing legacy host step");
    expect(() => stepScripts(stale, staleStep)).toThrow(/sudoersSha256/);
    const inPlace = planLinuxGsm({
      app: "cs2",
      enabled: true,
      serverScript: "cs2server",
      aptPackages: ["lib32gcc-s1", "lib32stdc++6"],
      memoryMb: 8192,
      cpuQuotaPercent: 400,
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
      agentUser: "deploy",
      console: "linuxgsm",
      current: {
        userPresent: true,
        homePresent: true,
        tmuxDirPresent: true,
        envPresent: true,
        linuxgsmSha256: PIN_SHA,
        serverScriptPresent: true,
        gameFilesPresent: true,
        unitSha256: String(params.unitSha256),
        journalHelperSha256: String(params.journalHelperSha256),
        journalSudoersSha256: String(params.journalSudoersSha256),
        unitActive: true,
        unitEnabled: true,
        unitFailed: false,
        sudoersSha256: String(params.sudoersSha256),
        updateHelperSha256: String(params.updateHelperSha256),
        sendHelperSha256: String(params.sendHelperSha256),
      },
    });
    expect(inPlace.steps[0]?.state).toBe("in-place");

    const removeKeep = planLinuxGsm({ app: "cs2", enabled: false });
    expect(removeKeep.steps[0]?.state).toBe("change");
    expect(removeKeep.steps[0]?.params).toEqual({ app: "cs2", remove: true });

    const removePurge = planLinuxGsm({ app: "cs2", enabled: false, purgeData: true });
    expect(removePurge.steps[0]?.params).toEqual({ app: "cs2", remove: true, purgeData: true });
  });

  it("generates symlink-hardened, visudo-required POSIX check/apply/verify scripts via stepScripts", () => {
    const installPlan = planLinuxGsm({
      app: "pz",
      enabled: true,
      serverScript: "pzserver",
      aptPackages: ["libc6:i386", "lib32gcc-s1"],
      memoryMb: 6144,
      linuxgsmUrl: PIN_URL,
      linuxgsmSha256: PIN_SHA,
      agentUser: "deploy",
      console: "linuxgsm",
    });
    const step = installPlan.steps[0];
    expect(step).toBeDefined();
    if (step === undefined) return;

    const scripts = stepScripts(installPlan, step);
    assertValidPosixShell(scripts.check);
    assertValidPosixShell(scripts.apply);
    assertValidPosixShell(scripts.verify);

    // C1: symlink checks, root-only temp dir, .env under /etc/opscrew/gamesrv, su writes inside $HOME_DIR
    expect(scripts.apply).toContain("ETC_DIR='/etc/opscrew/gamesrv'");
    expect(scripts.apply).toContain("ENV_PATH='/etc/opscrew/gamesrv/pz.env'");
    expect(scripts.apply).toContain('[ ! -L "$TMUX_DIR" ] || fail');
    expect(scripts.apply).toContain('[ ! -L "$ENV_PATH" ] || fail');
    expect(scripts.apply).toContain('[ ! -L "$lgsm_dest" ] || fail');
    expect(scripts.apply).toContain("mktemp -d /tmp/opscrew-lgsm.XXXXXX");
    expect(scripts.apply).toContain('su -s /bin/sh "$GAME_USER" -c');
    expect(scripts.apply).toContain('-- opscrew "$TMUX_DIR"');
    expect(scripts.apply).toContain('-- opscrew "$lgsm_dest"');
    expect(scripts.apply).toContain('-- opscrew "$HOME_DIR" "$SERVER_SCRIPT"');
    expect(scripts.apply).toContain('chown -h "root:$GAME_USER" "$ENV_PATH"');
    // M2: fail closed if visudo is missing
    expect(scripts.apply).toContain("visudo is required to validate");
    // L1: permission checks in check script
    expect(scripts.check).toContain("$g_uid:$g_gid:750");
    expect(scripts.check).toContain("$g_uid:$g_gid:700");
    expect(scripts.check).toContain("0:$g_gid:640");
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
      "home=present",
      "tmux_dir=present",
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
    ].join("\n");

    expect(parseLinuxGsmFacts(stdout)).toEqual({
      userPresent: true,
      homePresent: true,
      tmuxDirPresent: true,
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
});
