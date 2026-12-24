// Feature 106 (T10606): the kernel settings of `plan.tuning` on a server, FR-10613 to FR-10616.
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
  tuningOutcome,
  tuningStep,
  tuningStepScripts,
  tuningUndoStep,
} from "./tuning";
import type { DesiredTuning } from "./tuning-settings";
import type { HostStep } from "./types";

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
    expect(tuningUndoStep(since)?.reason).toContain(said);
  });

  it("has an undo only when something is there", () => {
    expect(tuningUndoStep(facts())).toBeUndefined();
    expect(tuningUndoStep(undefined)).toBeUndefined();
    // A removal that was cut off: no app asks, but the value isn't back.
    const cut = facts(
      { state: [{ key: "vm.swappiness", before: "60", set: ["10"] }] },
      { "vm.swappiness": "10" },
    );
    expect(tuningUndoStep(cut)?.title).toContain("vm.swappiness from 10 back to 60");
    expect(tuningStep(cut, "shop", undefined)?.step.state).toBe("change");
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
    for (const line of (h.read(TUNING_SYSCTL_FILE) ?? "").split("\n")) {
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
      h.run(buildScript("look", {}, TUNING_SNIPPET, { tolerant: true })).stdout,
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
    const step = tuningUndoStep(read());
    if (step === undefined) throw new Error("no step");
    return run(step);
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
      ["net.core.somaxconn", ["128", "8192", "16384"], ["4096", "8192"]],
      ["vm.swappiness", ["60", "10", "20"], ["10", "20"]],
    ];
    for (const [key, lives, wants] of cases) {
      const states = [
        "",
        ...lives.flatMap((before) => wants.map((set) => `${key} ${before} ${set}`)),
      ];
      for (const value of lives) {
        for (const state of states) {
          for (const other of [undefined, wants[0]]) {
            for (const want of [undefined, wants[1]]) {
              // `run` moves these under the root itself.
              h.run(`rm -rf /etc/opscrew ${TUNING_SYSCTL_FILE}`);
              expect(h.exists("/etc/opscrew") || h.exists(TUNING_SYSCTL_FILE)).toBe(false);
              setLive(key, value);
              if (state !== "") h.write("/etc/opscrew/tuning/state", `${state}\n`);
              if (other !== undefined)
                h.write("/etc/opscrew/tuning/apps/blog", `${key} ${other}\n`);
              const found = read();
              const desired = want === undefined ? undefined : { [key]: want };
              const { changes, texts } = tuningOutcome(found, "shop", desired);
              const about = JSON.stringify({ key, value, state, other, want });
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
              expect(done.stdout.includes("opscrew.note="), about).toBe(change?.outcome === "left");
            }
          }
        }
      }
    }
  }, 180_000);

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
