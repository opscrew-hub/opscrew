// Feature 106 (T10606): the kernel settings of `plan.tuning` on a server, FR-10613 to FR-10616.
import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import type { TuningFacts } from "./facts";
import { buildScript } from "./shell";
import {
  parseTuning,
  planTuning,
  TUNING_SNIPPET,
  TUNING_SYSCTL_FILE,
  TUNING_UNIT_PATH,
  tuningDifferences,
  tuningNewer,
  tuningNotes,
  tuningOutcome,
  tuningStep,
  tuningStepScripts,
  tuningTeardownStep,
  tuningUndoStep,
} from "./tuning";
import type { DesiredTuning } from "./tuning-settings";
import type { HostStep } from "./types";

const MODULES = "/etc/modules-load.d/opscrew-tuning.conf";
const THP = "/sys/kernel/mm/transparent_hugepage/enabled";
const governor = (cpu: number) => `/sys/devices/system/cpu/cpu${cpu}/cpufreq/scaling_governor`;

/** What a Debian server's kernel starts with. */
const BOOT = {
  "vm.overcommit_memory": "0",
  "vm.swappiness": "60",
  "net.core.rmem_max": "212992",
  "net.core.wmem_max": "212992",
  "net.core.netdev_max_backlog": "1000",
  "net.core.somaxconn": "4096",
  "net.ipv4.tcp_max_syn_backlog": "1024",
  "net.netfilter.nf_conntrack_max": "65536",
  "net.core.default_qdisc": "fq_codel",
  "net.ipv4.tcp_congestion_control": "cubic",
};

function facts(over: Partial<TuningFacts> = {}, live: Record<string, string> = {}): TuningFacts {
  return {
    apps: [],
    state: [],
    files: { sysctl: null, modules: null, unit: null },
    enabled: false,
    ...over,
    live: { ...BOOT, "transparent-hugepages": "always", "cpu-governor": "powersave", ...live },
  };
}

describe("tuningStep", () => {
  it("is absent without tuning, so such a plan keeps its bytes", () => {
    expect(tuningStep(facts(), "shop", undefined)).toBeUndefined();
    expect(tuningStep(facts(), "shop", {})).toBeUndefined();
    expect(tuningStep(undefined, "shop", undefined)).toBeUndefined();
    expect(planTuning(facts(), "shop", undefined)).toBeUndefined();
    // Another app's settings are no part of this app's plan.
    const other = facts({
      apps: [{ app: "blog", settings: { "vm.swappiness": "10" } }],
      state: [{ key: "vm.swappiness", before: "60", set: ["10"] }],
    });
    expect(tuningStep(other, "shop", undefined)).toBeUndefined();
  });

  it("shows the value before and after, and asks for one shared change", () => {
    const planned = tuningStep(facts(), "shop", {
      "net.core.rmem_max": "425984",
      "vm.swappiness": "10",
    });
    expect(planned?.findings).toEqual([]);
    expect(planned?.step).toMatchObject({
      id: "sysctl",
      state: "change",
      scope: "shared",
      title:
        "Tune the server: vm.swappiness from 60 to 10 and net.core.rmem_max from 212992 to 425984",
      params: { app: "shop", tuning: "vm.swappiness=10 net.core.rmem_max=425984" },
    });
  });

  it("never lowers what the owner set higher, and leaves an unusual value alone", () => {
    const planned = tuningStep(
      facts({}, { "net.core.rmem_max": "8388608", "vm.swappiness": "20" }),
      "shop",
      { "net.core.rmem_max": "425984", "vm.swappiness": "10" },
    );
    expect(planned?.step.title).toBe("Tune the server's kernel settings");
    expect(planned?.step.reason).toContain("net.core.rmem_max is already 8388608");
    expect(planned?.step.reason).toContain("vm.swappiness is 20, which is neither the usual value");
  });

  it("stops when two apps want different values, and names the other", () => {
    const planned = tuningStep(
      facts({ apps: [{ app: "cache", settings: { "transparent-hugepages": "never" } }] }),
      "shop",
      { "transparent-hugepages": "madvise" },
    );
    expect(planned?.step.state).toBe("blocked");
    expect(planned?.findings).toEqual([
      expect.objectContaining({
        code: "tuning-clash",
        message: expect.stringContaining('"shop" madvise, "cache" never'),
      }),
    ]);
  });

  it("stops for a setting the server doesn't have, or could not get back", () => {
    const none = facts();
    delete none.live["cpu-governor"];
    const desired: DesiredTuning = { "cpu-governor": "performance" };
    expect(tuningStep(none, "shop", desired)?.findings[0]?.code).toBe("tuning-absent");
    const mixed = tuningStep(facts({}, { "cpu-governor": "mixed" }), "shop", desired);
    expect(mixed?.findings[0]?.code).toBe("tuning-mixed");
    expect(tuningStep(undefined, "shop", desired)?.findings[0]?.code).toBe("tuning-unread");
  });

  it("takes only its own app's wishes away and says what another still asks for", () => {
    const both = facts(
      {
        apps: [
          { app: "blog", settings: { "net.core.somaxconn": "8192" } },
          { app: "shop", settings: { "net.core.somaxconn": "16384", "vm.swappiness": "10" } },
        ],
        state: [
          { key: "vm.swappiness", before: "60", set: ["10"] },
          { key: "net.core.somaxconn", before: "4096", set: ["16384", "8192"] },
        ],
      },
      { "net.core.somaxconn": "16384", "vm.swappiness": "10" },
    );
    const step = tuningStep(both, "shop", undefined)?.step;
    expect(step).toMatchObject({ state: "change", scope: "app", params: { tuning: "" } });
    expect(step?.title).toBe(
      "Undo the server's tuning: vm.swappiness from 10 back to 60 and net.core.somaxconn from 16384 to 8192",
    );
  });

  it("names a value someone changed since, and leaves it", () => {
    const since = facts(
      {
        apps: [{ app: "shop", settings: { "vm.swappiness": "10" } }],
        state: [{ key: "vm.swappiness", before: "60", set: ["10"] }],
      },
      { "vm.swappiness": "35" },
    );
    const said = "vm.swappiness is 35, which OpsCrew did not set";
    expect(tuningStep(since, "shop", undefined)?.step.reason).toContain(said);
    expect(tuningUndoStep(since)?.step.reason).toContain(said);
  });

  it("has an undo only when something is there", () => {
    expect(tuningUndoStep(facts())).toBeUndefined();
    expect(tuningUndoStep(undefined)).toBeUndefined();
    // A removal that was cut off: no app asks, but the value isn't back.
    const cut = facts(
      { state: [{ key: "vm.swappiness", before: "60", set: ["10"] }] },
      { "vm.swappiness": "10" },
    );
    expect(tuningUndoStep(cut)?.step.title).toContain("vm.swappiness from 10 back to 60");
    expect(tuningStep(cut, "shop", undefined)?.step.state).toBe("change");
  });
});

describe("what a newer version of OpsCrew left", () => {
  const newer = facts(
    {
      apps: [{ app: "shop", settings: { "vm.swappiness": "10" } }],
      state: [{ key: "vm.swappiness", before: "60", set: ["10"] }],
      unknown: ["net.core.busy_poll"],
    },
    { "vm.swappiness": "10" },
  );
  const refused = [expect.objectContaining({ code: "tuning-newer", hint: expect.any(String) })];

  it("stops a change, a removal by plan and an undo, and drift names it", () => {
    for (const planned of [
      tuningStep(newer, "shop", { "vm.swappiness": "20" }),
      tuningStep(newer, "shop", undefined),
      tuningUndoStep(newer),
    ]) {
      expect(planned?.step.state).toBe("blocked");
      expect(planned?.findings).toEqual(refused);
    }
    expect(tuningDifferences(newer, "shop", { "vm.swappiness": "10" })).toEqual([
      {
        detail: expect.stringContaining(
          "doesn't know, probably from a newer one: net.core.busy_poll",
        ),
        restored: false,
        fix: expect.stringContaining("Update OpsCrew"),
      },
    ]);
    // An app with nothing there isn't held up by it.
    expect(tuningStep(newer, "blog", undefined)).toBeUndefined();
  });

  it("stops an undo also when a cut removal left nothing else, and holds up no app without wishes", () => {
    const cut = facts({ unknown: ["net.core.busy_poll in /etc/opscrew/tuning/state"] });
    expect(tuningUndoStep(cut)).toMatchObject({ step: { state: "blocked" }, findings: refused });
    // A setting of ours that no app asks for: another's cut removal, for the newer version to end.
    const left = {
      ...cut,
      live: { ...cut.live, "vm.swappiness": "10" },
      state: [{ key: "vm.swappiness", before: "60", set: ["10"] }],
    };
    expect(tuningStep(left, "blog", undefined)).toBeUndefined();
    expect(tuningTeardownStep(left, "blog")).toBeUndefined();
    expect(tuningStep(left, "blog", { "vm.swappiness": "10" })?.step.state).toBe("blocked");
  });

  it("says what to do with a line the owner wrote in OpsCrew's file", () => {
    const words = `If you wrote that line in ${TUNING_SYSCTL_FILE} yourself, move it to a file of your own`;
    const own = facts({ unknown: [`kernel.panic in ${TUNING_SYSCTL_FILE}`] });
    expect(tuningNewer(own)?.message).toContain(`kernel.panic in ${TUNING_SYSCTL_FILE}`);
    expect(tuningNewer(own)?.hint).toContain(words);
    expect(tuningNewer(newer)?.hint).not.toContain("yourself");
  });

  it("doesn't stop the app's removal, which leaves the tuning and names no command", () => {
    const step = tuningTeardownStep(newer, "shop");
    expect(step).toMatchObject({
      state: "in-place",
      reason: expect.stringContaining("busy_poll"),
      params: { keep: true },
    });
    // The step doesn't know whether the plan still points at this server: its callers do.
    expect(step?.reason).not.toMatch(/`|destroy/);
    expect(tuningTeardownStep(newer, "blog")).toBeUndefined();
    const { unknown: _known, ...known } = newer;
    expect(tuningTeardownStep(known, "shop")?.state).toBe("change");
  });
});

describe("the server's other sysctl files", () => {
  const mine = "/etc/sysctl.d/10-mine.conf";
  const last = "/etc/sysctl.d/99-mine.conf";
  const other = (key: string, value: string, file: string) => ({
    ...{ key, value, file },
    when: file === last ? ("later" as const) : ("earlier" as const),
  });
  const desired: DesiredTuning = { "net.core.rmem_max": "425984", "vm.swappiness": "10" };
  const plan = (...others: NonNullable<TuningFacts["others"]>) =>
    tuningStep(facts({ others }), "shop", desired)?.step.reason;
  const file = (...others: NonNullable<TuningFacts["others"]>) =>
    tuningOutcome(facts({ others }), "shop", desired).texts.sysctl;

  it("one that sets a higher value keeps OpsCrew's line out, so a restart never lowers it", () => {
    const higher = other("net.core.rmem_max", "8388608", mine);
    expect(file(higher)).toContain("vm.swappiness = 10");
    expect(file(higher)).not.toContain("rmem_max");
    expect(plan(higher)).toContain(`${mine} sets net.core.rmem_max to 8388608 at every start`);
  });

  it("one that is read later and says otherwise is named: the plan's value ends with a restart", () => {
    const lower = other("net.core.rmem_max", "212992", last);
    expect(plan(lower)).toContain(`${last} sets net.core.rmem_max to 212992 at every start, after`);
    const tuned = facts(
      {
        apps: [{ app: "shop", settings: desired }],
        state: [
          { key: "vm.swappiness", before: "60", set: ["10"] },
          { key: "net.core.rmem_max", before: "212992", set: ["425984"] },
        ],
        files: { sysctl: sha256Hex(file(lower) ?? ""), modules: null, unit: null },
        others: [lower],
      },
      desired as Record<string, string>,
    );
    expect(tuningDifferences(tuned, "shop", desired)).toEqual([
      expect.objectContaining({ restored: false, detail: expect.stringContaining(last) }),
    ]);
  });

  it("one that OpsCrew's file overrules is named, unless it came with the system", () => {
    const swap = other("vm.swappiness", "30", mine);
    expect(plan(swap)).toContain(`${mine} sets vm.swappiness to 30, and OpsCrew's file is read`);
    expect(tuningNotes(facts({ others: [swap] }), "shop", desired)).toHaveLength(1);
    const packaged = other("vm.swappiness", "30", "/usr/lib/sysctl.d/50-default.conf");
    expect(plan(packaged)).not.toContain("50-default");
  });
});

describe("the undo of BBR", () => {
  it("says what keeps the old settings until a restart", () => {
    const bbr = facts(
      {
        apps: [{ app: "shop", settings: { "net.ipv4.tcp_congestion_control": "bbr" } }],
        state: [
          { key: "net.core.default_qdisc", before: "fq_codel", set: ["fq"] },
          { key: "net.ipv4.tcp_congestion_control", before: "cubic", set: ["bbr"] },
        ],
      },
      { "net.ipv4.tcp_congestion_control": "bbr", "net.core.default_qdisc": "fq" },
    );
    const reason = tuningUndoStep(bbr)?.step.reason;
    expect(reason).toContain("A container that runs keeps the old TCP setting until it restarts.");
    expect(reason).toContain("until the server restarts.");
  });
});

describe.skipIf(!BASH_AVAILABLE)("the tuning step on a server", () => {
  let h: ShellHarness;
  const stubs = () => {
    h.stub(
      "sysctl",
      `case "$1" in
  -n) cat "$S/$2" 2>/dev/null || exit 1 ;;
  -w) k=\${2%%=*}
    [ -f "$S/$k" ] || exit 1
    [ ! -f "$S/refuse-$k" ] || exit 1
    echo "\${2#*=}" > "$S/$k" ;;
esac`,
    );
    h.stub(
      "systemctl",
      `case "$1" in
  is-enabled) [ -f "$S/enabled" ] ;;
  enable) touch "$S/enabled" ;;
  disable) rm -f "$S/enabled" ;;
esac`,
    );
  };
  const setLive = (key: string, value: string) => h.write(`/state/${key}`, `${value}\n`);
  const live = (key: string) => h.read(`/state/${key}`)?.trim();
  /** The kernel after a start: its own values, then the files that are read then. */
  const boot = (own: Record<string, string> = BOOT) => {
    for (const [key, value] of Object.entries(own)) setLive(key, value);
    h.write(THP, "[always] madvise never\n");
    for (const cpu of [0, 1]) h.write(governor(cpu), "powersave\n");
    const folder = h.native("/etc/sysctl.d");
    for (const file of existsSync(folder) ? readdirSync(folder).sort() : [])
      for (const line of (h.read(`/etc/sysctl.d/${file}`) ?? "").split("\n")) {
        const [key = "", value] = line.split(" = ");
        if (value !== undefined) setLive(key, value);
      }
    if (!h.exists("/state/enabled")) return;
    for (const line of (h.read(TUNING_UNIT_PATH) ?? "").split("\n")) {
      const command = /^ExecStart=\/bin\/sh -c '(.*)'$/.exec(line)?.[1];
      if (command !== undefined) h.run(command.replaceAll(h.root, ""));
    }
  };
  beforeEach(() => {
    h = new ShellHarness();
    stubs();
    h.write("/run/ready", "");
    h.write("/etc/systemd/system/ready", "");
    boot();
  });
  afterEach(() => h.dispose());

  /** The kernel shows its list with the choice in brackets; the script writes only the word. */
  const thp = () => {
    const text = h.read(THP)?.trim() ?? "";
    if (/^\w+$/.test(text)) {
      h.write(THP, `${"always madvise never".replace(text, `[${text}]`)}\n`);
      return text;
    }
    return /\[(\w+)\]/.exec(text)?.[1];
  };
  const read = (): TuningFacts => {
    thp();
    const found = parseTuning(
      h
        .run(buildScript("look", {}, TUNING_SNIPPET, { tolerant: true }))
        .stdout.replaceAll(h.root, ""),
    );
    if (found === undefined) throw new Error("not read");
    return found;
  };
  const run = (step: HostStep) => {
    thp();
    const scripts = tuningStepScripts(step);
    const applied = h.run(scripts.apply);
    thp();
    return { ...applied, verified: h.run(scripts.verify) };
  };
  const provision = (app: string, desired: DesiredTuning | undefined) => {
    const planned = tuningStep(read(), app, desired);
    if (planned === undefined) throw new Error("no step");
    const done = run(planned.step);
    expect(done.stderr).toBe("");
    expect(done.status).toBe(0);
    expect(done.verified.status).toBe(0);
    return done;
  };
  const undo = () => {
    const planned = tuningUndoStep(read());
    if (planned === undefined) throw new Error("no step");
    return run(planned.step);
  };
  const nothingLeft = () => {
    for (const path of [
      "/etc/opscrew/tuning",
      TUNING_SYSCTL_FILE,
      "/etc/modules-load.d/opscrew-tuning.conf",
      TUNING_UNIT_PATH,
      "/state/enabled",
    ])
      expect(h.exists(path), path).toBe(false);
  };
  const values = () => ({
    ...Object.fromEntries(Object.keys(BOOT).map((key) => [key, live(key)])),
    thp: thp(),
    governors: [0, 1].map((cpu) => h.read(governor(cpu))?.trim()),
  });

  const ALL: DesiredTuning = {
    "vm.overcommit_memory": "1",
    "vm.swappiness": "10",
    "transparent-hugepages": "madvise",
    "net.core.rmem_max": "425984",
    "net.core.wmem_max": "425984",
    "net.core.netdev_max_backlog": "2000",
    "net.core.somaxconn": "8192",
    "net.ipv4.tcp_max_syn_backlog": "2048",
    "net.netfilter.nf_conntrack_max": "131072",
    "net.core.default_qdisc": "fq",
    "net.ipv4.tcp_congestion_control": "bbr",
    "cpu-governor": "performance",
  };

  it("sets everything, keeps it after a restart, and undoes it to the first value (SC-10603)", () => {
    const before = values();
    provision("shop", ALL);
    const tuned = values();
    expect(tuned).toMatchObject({
      "vm.swappiness": "10",
      "net.ipv4.tcp_congestion_control": "bbr",
      thp: "madvise",
      governors: ["performance", "performance"],
    });
    expect(h.read("/etc/modules-load.d/opscrew-tuning.conf")).toContain("\nnf_conntrack\n");
    // The files are the ones the plan counts on, so the next plan changes nothing.
    const planned = tuningOutcome(read(), "shop", ALL);
    expect(h.read(TUNING_SYSCTL_FILE)).toBe(planned.texts.sysctl);
    expect(h.read(TUNING_UNIT_PATH)?.replaceAll(h.root, "")).toBe(planned.texts.unit);

    boot();
    expect(values()).toEqual(tuned);

    expect(undo().verified.status).toBe(0);
    expect(values()).toEqual(before);
    nothingLeft();
    boot();
    expect(values()).toEqual(before);
  });

  it("is in place the second time, in the plan and on the server", () => {
    const desired: DesiredTuning = { "vm.swappiness": "10", "net.core.somaxconn": "8192" };
    provision("shop", desired);
    const again = tuningStep(read(), "shop", desired);
    expect(again?.step.state).toBe("in-place");
    if (again) expect(h.run(tuningStepScripts(again.step).check).stdout).toContain("in-place");
    expect(tuningDifferences(read(), "shop", desired)).toEqual([]);
  });

  it("puts back only what a smaller plan no longer asks for", () => {
    provision("shop", { "vm.swappiness": "10", "net.core.somaxconn": "8192" });
    provision("shop", { "net.core.somaxconn": "8192" });
    expect(live("vm.swappiness")).toBe("60");
    expect(live("net.core.somaxconn")).toBe("8192");
    provision("shop", undefined);
    expect(live("net.core.somaxconn")).toBe("4096");
    nothingLeft();
  });

  it("raises again and still knows the first value", () => {
    provision("shop", { "net.core.rmem_max": "425984" });
    provision("shop", { "net.core.rmem_max": "851968" });
    expect(live("net.core.rmem_max")).toBe("851968");
    undo();
    expect(live("net.core.rmem_max")).toBe("212992");
  });

  it("leaves and names a value someone changed since", () => {
    provision("shop", { "vm.swappiness": "10", "net.core.somaxconn": "8192" });
    setLive("vm.swappiness", "35");
    const done = undo();
    expect(done.stdout).toContain("opscrew.note=vm.swappiness is 35 now");
    expect(done.stdout).toContain("Before OpsCrew it was 60.");
    expect(live("vm.swappiness")).toBe("35");
    expect(live("net.core.somaxconn")).toBe("4096");
    nothingLeft();
  });

  it("does not take a value back from someone who changed it, also when provisioning again", () => {
    provision("shop", { "vm.swappiness": "10" });
    setLive("vm.swappiness", "35");
    const [found] = tuningDifferences(read(), "shop", { "vm.swappiness": "10" });
    expect(found).toMatchObject({ restored: false, detail: expect.stringContaining("35") });
    provision("shop", { "vm.swappiness": "10" });
    expect(live("vm.swappiness")).toBe("35");
    expect(h.exists(TUNING_SYSCTL_FILE)).toBe(false);
  });

  it("keeps what another app still asks for, whichever goes first", () => {
    provision("shop", { "net.core.somaxconn": "16384", "vm.swappiness": "10" });
    provision("blog", { "net.core.somaxconn": "8192", "vm.swappiness": "10" });
    expect(live("net.core.somaxconn")).toBe("16384");
    provision("shop", undefined);
    expect(live("net.core.somaxconn")).toBe("8192");
    expect(live("vm.swappiness")).toBe("10");
    provision("blog", undefined);
    expect(live("net.core.somaxconn")).toBe("4096");
    expect(live("vm.swappiness")).toBe("60");
    nothingLeft();
  });

  it("changes nothing when another app's plan came first with another value", () => {
    const planned = tuningStep(read(), "shop", { "vm.swappiness": "10" });
    provision("blog", { "vm.swappiness": "20" });
    if (planned === undefined) throw new Error("no step");
    const done = run(planned.step);
    expect(done.status).toBe(3);
    expect(done.stderr).toContain("The apps blog and shop want different values for vm.swappiness");
    expect(live("vm.swappiness")).toBe("20");
    expect(h.exists("/etc/opscrew/tuning/apps/shop")).toBe(false);
  });

  it("goes back to the first value after a change that was cut halfway", () => {
    const planned = tuningStep(read(), "shop", {
      "vm.swappiness": "10",
      "net.core.somaxconn": "8192",
    });
    if (planned === undefined) throw new Error("no step");
    // The kernel refuses the second one: the first is changed, the rest of the script never runs.
    h.write("/state/refuse-net.core.somaxconn", "");
    expect(run(planned.step).status).toBe(3);
    expect(live("vm.swappiness")).toBe("10");
    expect(
      tuningDifferences(read(), "shop", { "vm.swappiness": "10", "net.core.somaxconn": "8192" })[0]
        ?.detail,
    ).toContain("net.core.somaxconn is 4096");
    // Also when the server restarted meanwhile.
    h.run(`rm -f '${h.posix("/state/refuse-net.core.somaxconn")}'`);
    boot();
    undo();
    expect(live("vm.swappiness")).toBe("60");
    expect(live("net.core.somaxconn")).toBe("4096");
    nothingLeft();
  });

  it("finishes an undo that was cut halfway", () => {
    provision("shop", { "vm.swappiness": "10", "net.core.somaxconn": "8192" });
    h.write("/state/refuse-net.core.somaxconn", "");
    expect(undo().status).toBe(3);
    h.run(`rm -f '${h.posix("/state/refuse-net.core.somaxconn")}'`);
    expect(live("net.core.somaxconn")).toBe("8192");
    expect(undo().status).toBe(0);
    expect(live("net.core.somaxconn")).toBe("4096");
    nothingLeft();
  });

  it("sees a changed value and changed files as drift that provision restores", () => {
    const desired: DesiredTuning = { "net.core.somaxconn": "8192" };
    provision("shop", desired);
    setLive("net.core.somaxconn", "4096");
    expect(tuningDifferences(read(), "shop", desired)).toEqual([
      { detail: "net.core.somaxconn is 4096, and the plan asks for 8192.", restored: true },
    ]);
    setLive("net.core.somaxconn", "8192");
    h.write(TUNING_SYSCTL_FILE, "net.core.somaxconn = 128\n");
    expect(tuningDifferences(read(), "shop", desired)[0]?.restored).toBe(true);
    provision("shop", desired);
    expect(tuningDifferences(read(), "shop", desired)).toEqual([]);
  });

  it("works out on the server what the plan says, for every mix of values", () => {
    const cases: [string, string[], string[]][] = [
      ["net.netfilter.nf_conntrack_max", ["128", "8192", "16384"], ["4096", "8192"]],
      ["vm.swappiness", ["60", "10", "20"], ["10", "20"]],
    ];
    const mine = "/etc/sysctl.d/10-mine.conf";
    for (const [key, lives, wants, file] of cases.flatMap(([key, lives, wants]) =>
      [undefined, lives[1]].map((file) => [key, lives, wants, file] as const),
    )) {
      h.write(mine, file === undefined ? "" : `${key} = ${file}\n`);
      const states = [
        "",
        ...lives.flatMap((before) => wants.map((set) => `${key} ${before} ${set}`)),
      ];
      for (const value of lives) {
        for (const state of states) {
          for (const other of [undefined, wants[0]]) {
            for (const want of [undefined, wants[1]]) {
              // `run` moves these under the root itself.
              h.run(`rm -rf /etc/opscrew ${TUNING_SYSCTL_FILE} ${MODULES}`);
              expect(h.exists("/etc/opscrew") || h.exists(TUNING_SYSCTL_FILE)).toBe(false);
              setLive(key, value);
              if (state !== "") h.write("/etc/opscrew/tuning/state", `${state}\n`);
              if (other !== undefined)
                h.write("/etc/opscrew/tuning/apps/blog", `${key} ${other}\n`);
              const found = read();
              const desired = want === undefined ? undefined : { [key]: want };
              const { changes, texts } = tuningOutcome(found, "shop", desired);
              const about = JSON.stringify({ key, value, state, other, want, file });
              const step = tuningStep(found, "shop", desired)?.step ?? {
                id: "sysctl",
                title: "",
                state: "change",
                scope: "app",
                params: { app: "shop", tuning: "" },
              };
              const done = h.run(tuningStepScripts(step as HostStep).apply);
              const [change] = changes;
              if (change?.outcome === "clash") {
                expect(done.status, about).toBe(3);
                expect(live(key), about).toBe(value);
                continue;
              }
              expect(done.status, about + done.stderr).toBe(0);
              expect(live(key), about).toBe(
                change?.outcome === "set"
                  ? change.want
                  : change?.outcome === "back"
                    ? change.before
                    : value,
              );
              expect(h.read("/etc/opscrew/tuning/state") ?? "", about).toBe(texts.state);
              expect(h.read(TUNING_SYSCTL_FILE) ?? null, about).toBe(texts.sysctl);
              expect(h.read(MODULES) ?? null, about).toBe(texts.modules);
              expect(done.stdout.includes("opscrew.note="), about).toBe(change?.outcome === "left");
            }
          }
        }
      }
    }
  }, 180_000);

  it.each([
    ["a setting in the state", "state", "net.core.busy_poll 0 50\n", "net.core.busy_poll"],
    [
      "a setting another app asks for",
      "apps/blog",
      "net.core.busy_poll 50\n",
      "net.core.busy_poll",
    ],
    [
      "a line in OpsCrew's sysctl file",
      "",
      "; a comment\nkernel.panic = 10\n",
      `kernel.panic in ${TUNING_SYSCTL_FILE}`,
    ],
    [
      "a value that could run something in the unit",
      "apps/blog",
      "transparent-hugepages never';id;'\n",
      "transparent-hugepages",
    ],
    ["a number that isn't one", "state", "net.core.somaxconn 4096 8k\n", "net.core.somaxconn"],
    [
      "a file that is no app's",
      "apps/Blog.new",
      "vm.swappiness 10\n",
      "Blog.new in /etc/opscrew/tuning/apps",
    ],
  ])("changes nothing where it finds %s", (_what, file, line, what) => {
    const named = what.includes(" in ") ? what : `${what} in /etc/opscrew/tuning/${file}`;
    provision("shop", { "vm.swappiness": "10" });
    const before = read();
    // The plans were made before the newer version came.
    const plans = [
      tuningStep(before, "shop", { "vm.swappiness": "20" }),
      tuningStep(before, "shop", undefined),
      tuningUndoStep(before),
    ];
    const path = file === "" ? TUNING_SYSCTL_FILE : `/etc/opscrew/tuning/${file}`;
    h.write(path, `${h.read(path) ?? ""}${line}`);
    const seen = [path, TUNING_SYSCTL_FILE, "/etc/opscrew/tuning/state"];
    const kept = seen.map((one) => h.read(one));
    expect(read().unknown).toEqual([named]);
    for (const planned of plans) {
      if (planned === undefined) throw new Error("no step");
      const scripts = tuningStepScripts(planned.step);
      expect(h.run(scripts.check).stdout).toContain("state=change");
      const done = h.run(scripts.apply);
      expect(done.status).toBe(3);
      expect(done.stderr.replaceAll(h.root, "")).toContain(
        `${named}. OpsCrew changed nothing of it. Update OpsCrew`,
      );
      expect(done.stderr.includes("If you wrote that line")).toBe(file === "");
      expect(seen.map((one) => h.read(one))).toEqual(kept);
      expect(live("vm.swappiness")).toBe("10");
    }
  });

  it("reads a link among the apps' files as nothing it knows", () => {
    provision("shop", { "vm.swappiness": "10" });
    h.write("/elsewhere", "vm.swappiness 20\n");
    symlinkSync(h.native("/elsewhere"), h.native("/etc/opscrew/tuning/apps/blog"));
    expect(read()).toMatchObject({
      unknown: ["blog in /etc/opscrew/tuning/apps"],
      apps: [{ app: "shop" }],
    });
  });

  it("refuses a setting that went since the plan, and a server another command is tuning", () => {
    const planned = tuningStep(read(), "shop", {
      "vm.swappiness": "10",
      "net.core.somaxconn": "8192",
    });
    if (planned === undefined) throw new Error("no step");
    h.stub("flock", "exit 1");
    expect(run(planned.step).stderr).toContain("Another OpsCrew command is tuning this server.");
    h.stub("flock", "exit 0");
    h.write("/state/net.core.somaxconn", "");
    const done = run(planned.step);
    expect(done.status).toBe(3);
    expect(done.stderr).toContain("This server has no net.core.somaxconn");
    expect(live("vm.swappiness")).toBe("60");
    expect(h.exists("/etc/opscrew/tuning")).toBe(false);
  });

  it("isn't in place once the unit no longer starts with the server", () => {
    const desired: DesiredTuning = { "cpu-governor": "performance" };
    provision("shop", desired);
    const step = tuningStep(read(), "shop", desired)?.step;
    if (step === undefined) throw new Error("no step");
    const { check } = tuningStepScripts(step);
    expect(h.run(check).stdout).toContain("state=in-place");
    h.stub("systemctl", "exit 1");
    expect(h.run(check).stdout).toContain("state=change");
  });

  it("reads the other sysctl files in systemd's order", () => {
    const files = {
      "/etc/sysctl.d/10-mine.conf":
        "# net.core.somaxconn = 1\n-net/core/somaxconn=5000 \nvm.swappiness = 40\n",
      "/run/sysctl.d/20-run.conf": "net.core.somaxconn = 6000\n",
      // The one in /etc of that name counts, and it is empty.
      "/usr/lib/sysctl.d/30-same.conf": "net.core.somaxconn = 7000\n",
      "/etc/sysctl.d/30-same.conf": "",
      "/usr/lib/sysctl.d/95-late.conf": "net.core.rmem_max = 1 2\nnet.core.wmem_max = 300000\n",
      "/etc/sysctl.conf": "net.core.wmem_max=400000\nkernel.panic=1\n",
      "/etc/sysctl.d/README": "net.core.wmem_max=1\n",
    };
    for (const [path, text] of Object.entries(files)) h.write(path, text);
    symlinkSync("../sysctl.conf", h.native("/etc/sysctl.d/99-sysctl.conf"));
    // Masked, as sysctl.d(5) says.
    symlinkSync("/dev/null", h.native("/etc/sysctl.d/97-off.conf"));
    mkdirSync(h.native("/usr/local/lib/sysctl.d"), { recursive: true });
    h.write("/usr/local/lib/sysctl.d/97-off.conf", "vm.swappiness = 1\n");
    provision("shop", { "vm.swappiness": "10" });
    expect(read().others).toEqual([
      {
        when: "earlier",
        key: "net.core.somaxconn",
        value: "6000",
        file: "/run/sysctl.d/20-run.conf",
      },
      { when: "earlier", key: "vm.swappiness", value: "40", file: "/etc/sysctl.d/10-mine.conf" },
      {
        when: "later",
        key: "net.core.rmem_max",
        value: "?",
        file: "/usr/lib/sysctl.d/95-late.conf",
      },
      {
        when: "later",
        key: "net.core.wmem_max",
        value: "400000",
        file: "/etc/sysctl.d/99-sysctl.conf",
      },
    ]);
  });

  it("a higher value the owner writes in a file holds after a restart, whichever came first", () => {
    const desired: DesiredTuning = { "net.core.somaxconn": "8192", "vm.swappiness": "10" };
    provision("shop", desired);
    h.write("/etc/sysctl.d/10-mine.conf", "net.core.somaxconn = 16384\n");
    expect(tuningDifferences(read(), "shop", desired)).toEqual([
      {
        detail: expect.stringMatching(
          /10-mine\.conf sets net\.core\.somaxconn to 16384, and OpsCrew's own file .* can lower it to 8192/,
        ),
        restored: true,
      },
    ]);
    provision("shop", desired);
    expect(h.read(TUNING_SYSCTL_FILE)).toBe(tuningOutcome(read(), "shop", desired).texts.sysctl);
    expect(tuningDifferences(read(), "shop", desired)).toEqual([]);
    boot();
    expect(live("net.core.somaxconn")).toBe("16384");
    expect(live("vm.swappiness")).toBe("10");
    expect(tuningDifferences(read(), "shop", desired)).toEqual([]);
    undo();
    expect(live("net.core.somaxconn")).toBe("16384");
    expect(live("vm.swappiness")).toBe("60");
    nothingLeft();
  });

  it("loads the connection table early also while the limit is in the owner's file", () => {
    const desired: DesiredTuning = { "net.netfilter.nf_conntrack_max": "131072" };
    h.write("/etc/sysctl.d/10-mine.conf", "net.netfilter.nf_conntrack_max = 262144\n");
    provision("shop", desired);
    expect(h.exists(TUNING_SYSCTL_FILE)).toBe(false);
    expect(h.read(MODULES)).toContain("\nnf_conntrack\n");
    boot();
    // The owner's value holds from then on, and still needs the module.
    expect(live("net.netfilter.nf_conntrack_max")).toBe("262144");
    provision("shop", desired);
    expect(h.exists(MODULES)).toBe(true);
    expect(tuningDifferences(read(), "shop", desired)).toEqual([]);
    h.run(`rm ${MODULES}`);
    expect(tuningDifferences(read(), "shop", desired)).toMatchObject([
      { detail: expect.stringContaining(MODULES), restored: true },
    ]);
  });

  it("an undo leaves a value that the owner's file sets, and says so", () => {
    provision("shop", { "net.core.somaxconn": "8192", "vm.swappiness": "10" });
    const mine = "/etc/sysctl.d/10-mine.conf";
    h.write(mine, "net.core.somaxconn = 8192\n");
    expect(tuningUndoStep(read())?.step).toMatchObject({
      title: "Undo the server's tuning: vm.swappiness from 10 back to 60",
      reason: expect.stringContaining(`${mine} sets net.core.somaxconn to 8192`),
    });
    const done = undo();
    expect(done.verified.status).toBe(0);
    expect(done.stdout).toContain("opscrew.note=net.core.somaxconn stays 8192");
    expect(done.stdout).not.toContain("someone changed it");
    expect(live("net.core.somaxconn")).toBe("8192");
    expect(live("vm.swappiness")).toBe("60");
    nothingLeft();
  });

  it("reads the files' hashes as they are", () => {
    provision("shop", { "vm.swappiness": "10" });
    expect(read().files.sysctl).toBe(sha256Hex(h.read(TUNING_SYSCTL_FILE) ?? ""));
  });

  it("passes sh -n, and refuses parameters that are no setting", () => {
    const step = tuningStep(read(), "shop", ALL)?.step;
    if (step === undefined) throw new Error("no step");
    for (const script of Object.values(tuningStepScripts(step)))
      if (typeof script === "string" && script.startsWith("#")) {
        h.write("/syntax.sh", script);
        expect(h.run(`sh -n '${h.posix("/syntax.sh")}'`)).toMatchObject({ status: 0, stderr: "" });
      }
    for (const tuning of ["kernel.panic=1", "vm.swappiness=1;id", "vm.swappiness"])
      expect(() => tuningStepScripts({ ...step, params: { app: "shop", tuning } })).toThrow(
        /invalid/,
      );
  });
});
