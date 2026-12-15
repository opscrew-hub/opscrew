import { expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { factsFromOutput, INSPECT_SECTIONS, sectionsScript } from "./inspect";
import { linuxGsmUnitName, linuxGsmUnitPath, renderLinuxGsmUnit } from "./linuxgsm";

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
