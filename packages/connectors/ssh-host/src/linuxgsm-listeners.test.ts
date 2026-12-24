import { expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { desiredFor } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import { hostPlanHash } from "./hash";
import { factsFromOutput, INSPECT_SECTIONS, inspectHost, sectionsScript } from "./inspect";
import { linuxGsmUnitName, linuxGsmUnitPath, renderLinuxGsmUnit } from "./linuxgsm";
import { nativeGameUnitScripts } from "./native-game-unit";
import { planHost } from "./plan";

it.skipIf(!BASH_AVAILABLE)(
  "trusts only an active managed unit's exact cgroup in a root inspection (#377)",
  () => {
    const h = new ShellHarness();
    try {
      const path = linuxGsmUnitPath("mc");
      const unit = linuxGsmUnitName("mc");
      const group = `/system.slice/${unit}`;
      h.write(path, renderLinuxGsmUnit({ app: "mc", serverScript: "armarserver" }));
      h.write(`/sys/fs/cgroup${group}/cgroup.procs`, "45333\n45599\n");
      h.stub("stat", "echo 0:0:644");
      h.stub("systemctl", 'cat "$S/unit"');
      h.stub(
        "ss",
        `echo 'udp UNCONN 0 0 0.0.0.0:2001 0.0.0.0:* users:(("enfMain",pid=45599,fd=14))'`,
      );
      const props = [
        `Id=${unit}`,
        "ActiveState=active",
        `ControlGroup=${group}`,
        `FragmentPath=${h.posix(path)}`,
        "User=gamesrv-mc",
        "NeedDaemonReload=no",
        "DropInPaths=",
      ].join("\n");
      const script = sectionsScript(
        "inspect",
        INSPECT_SECTIONS.filter(([name]) => ["listeners", "linuxgsm-pids"].includes(name)),
      ).replaceAll("/sys/fs/cgroup", h.posix("/sys/fs/cgroup"));
      function inspect(properties: string) {
        h.write("/state/unit", `${properties}\n`);
        const output = h.run(script);
        expect(output.status, output.stderr).toBe(0);
        return output.stdout;
      }
      const good = inspect(props);
      expect(factsFromOutput(good, "root").listeners[0]?.linuxGsmApp).toBe("mc");
      expect(factsFromOutput(good, "docker").listeners[0]?.linuxGsmApp).toBeUndefined();
      for (const stale of [
        props.replace(group, `${group}-other`),
        props.replace("ActiveState=active", "ActiveState=inactive"),
        props.replace("NeedDaemonReload=no", "NeedDaemonReload=yes"),
        props.replace("DropInPaths=", "DropInPaths=/etc/override.conf"),
        props.replace(h.posix(path), "/etc/systemd/system/other.service"),
      ]) {
        expect(factsFromOutput(inspect(stale), "root").listeners[0]?.linuxGsmApp).toBeUndefined();
      }
      h.stub("stat", "echo 1001:1001:644");
      expect(factsFromOutput(inspect(props), "root").listeners[0]?.linuxGsmApp).toBeUndefined();
    } finally {
      h.dispose();
    }
  },
  30_000,
);

it.skipIf(!BASH_AVAILABLE)(
  "trusts a unit beside which only a restore's own drop-in is left, and no other (093)",
  async () => {
    const h = new ShellHarness();
    try {
      const path = linuxGsmUnitPath("mc");
      const unit = linuxGsmUnitName("mc");
      const group = `/system.slice/${unit}`;
      const guard = `${path}.d/opscrew-restore.conf`;
      h.write(path, renderLinuxGsmUnit({ app: "mc", serverScript: "armarserver" }));
      h.write(`/sys/fs/cgroup${group}/cgroup.procs`, "45599\n");
      h.stub("systemctl", 'if [ "$1" = show ]; then cat "$S/unit"; fi');
      h.stub(
        "ss",
        `echo 'udp UNCONN 0 0 0.0.0.0:2001 0.0.0.0:* users:(("enfMain",pid=45599,fd=14))'`,
      );
      const owners = (file: string, folder = "0:0:755") =>
        h.stub(
          "stat",
          `case "$3" in *.service.d) echo ${folder} ;; *.conf) echo ${file} ;; *) echo 0:0:644 ;; esac`,
        );
      const script = sectionsScript(
        "inspect",
        INSPECT_SECTIONS.filter(([name]) => ["listeners", "linuxgsm-pids"].includes(name)),
      ).replaceAll("/sys/fs/cgroup", h.posix("/sys/fs/cgroup"));
      const listeners = (dropIns: string) => {
        h.write(
          "/state/unit",
          `${[
            `Id=${unit}`,
            "ActiveState=active",
            `ControlGroup=${group}`,
            `FragmentPath=${h.posix(path)}`,
            "User=gamesrv-mc",
            "NeedDaemonReload=no",
            `DropInPaths=${dropIns}`,
          ].join("\n")}\n`,
        );
        const output = h.run(script);
        expect(output.status, output.stderr).toBe(0);
        return factsFromOutput(output.stdout, "root").listeners;
      };

      // What a restore leaves when its hold is ended by hand and the game started again.
      const written = h.run(nativeGameUnitScripts("mc").guard);
      expect(written.status, written.stderr).toBe(0);
      const text = h.read(guard) ?? "";
      owners("0:0:644");
      const found = listeners(h.posix(guard));
      expect(found[0]?.linuxGsmApp).toBe("mc");

      // So the next plan with the game's public ports sees no conflict.
      const fake = new FakeHost();
      const desired = desiredFor(fake, {
        app: "mc",
        publicPorts: ["2001/udp"],
        linuxGsm: true,
        linuxGsmPorts: ["2001/udp"],
      });
      const first = planHost(await inspectHost(fake), desired, "provision");
      await applyHostPlan(fake, first, {
        approvedHash: hostPlanHash(first),
        command: "provision",
        verifyLogin: async () => true,
      });
      const facts = await inspectHost(fake);
      const conflicts = (listening: typeof found) =>
        planHost({ ...facts, listeners: listening }, desired, "provision").findings.filter(
          (finding) => finding.code === "public-port-conflict",
        );
      expect(conflicts(found)).toEqual([]);

      const refused = (dropIns = h.posix(guard)) => {
        const left = listeners(dropIns);
        expect(left[0]?.linuxGsmApp).toBeUndefined();
        expect(conflicts(left)).toHaveLength(1);
      };
      refused(`${h.posix(guard)} /etc/systemd/system/${unit}.d/mine.conf`);
      refused(`/etc/systemd/system/${unit}.d/mine.conf`);
      refused(h.posix(guard).replace("/etc/", "/run/"));
      owners("1001:0:644");
      refused();
      owners("0:0:664");
      refused();
      owners("0:0:644", "0:0:777");
      refused();
      owners("0:0:644");
      h.write(guard, `${text}ExecStartPre=/bin/true\n`);
      refused();
      h.write(guard, text.replaceAll("/mc/", "/other/"));
      refused();
      h.write(guard, text);
      expect(listeners(h.posix(guard))[0]?.linuxGsmApp).toBe("mc");
    } finally {
      h.dispose();
    }
  },
  60_000,
);
