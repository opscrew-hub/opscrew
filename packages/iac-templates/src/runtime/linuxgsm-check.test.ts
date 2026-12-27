// The health check of a game in LinuxGSM's image (#650), run in a real shell with fake programs.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebCommandPlan, noWebPlan } from "../__fixtures__/plans";
import { fakeBin, runSh, shWorks } from "../workflow/__fixtures__/sh";
import {
  linuxgsmIdleSeconds,
  linuxgsmInstallSeconds,
  linuxgsmRollbackSeconds,
} from "./healthcheck";
import { renderCompose } from "./index";
import { LINUXGSM_CHECK, LINUXGSM_LOCK_FOLDER } from "./linuxgsm-check";

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opscrew-lgsm-check-")).replaceAll("\\", "/");
  mkdirSync(join(work, "lock"));
  fakeBin(work, {
    // Only the game's own session on its own socket answers, and only to the game's user.
    tmux: `#!/bin/sh\necho "\${AS:-root} \${LIMIT:-}" >> "$WORK/tmux-ran"; [ "\${AS:-}" = linuxgsm ] && [ "$*" = "-S $WORK/tmux-1000/armarserver-ab12 has-session -t =armarserver" ] && [ -e "$WORK/session" ]`,
    id: '#!/bin/sh\ncase "$*" in "-u linuxgsm") echo 1000 ;; "-u root") echo 0 ;; *) exit 1 ;; esac',
    // procps' pgrep and ps on the processes in $WORK/ps: "<pid> <seconds> <state> <command line>".
    pgrep: `#!/bin/sh\nif [ "$1" = -u ]; then [ "$2" = 1000 ] || exit 2; shift 2; fi\n[ "$1" = -f ] || exit 2\nout="$(while read -r pid age stat args; do if echo "$args" | grep -Eq -- "$2"; then echo "$pid"; fi; done < "$WORK/ps")"\n[ -n "$out" ] && echo "$out"`,
    ps: `#!/bin/sh\nif [ "$1" = -eo ]; then cut -d " " -f 3- "$WORK/ps"; else while read -r pid age rest; do if [ "$pid" = "$4" ]; then echo "    $age"; fi; done < "$WORK/ps"; fi`,
    gosu: '#!/bin/sh\nAS="$1"; export AS; shift; exec "$@"',
    timeout: '#!/bin/sh\nLIMIT="$1"; export LIMIT; shift; exec "$@"',
  });
  processes(UP, USER_SCRIPT, "tail -F /data/log/console/armarserver-console.log");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const file = (name: string, content = "") => {
  mkdirSync(join(work, name, ".."), { recursive: true });
  writeFileSync(join(work, name), content);
};
/** PID 1 and cron, as every container has them. */
const UP = "/bin/bash ./entrypoint.sh";
/** The container's processes, each `/command line` or `[seconds since it started, command line]`. */
const processes = (...lines: (string | [number, string])[]) =>
  file(
    "ps",
    `${lines.map((line, i) => (typeof line === "string" ? `${i + 1} 10 S ${line}` : `${i + 1} ${line[0]} S ${line[1]}`)).join("\n")}\n`,
  );
const USER_SCRIPT = "/bin/bash /app/entrypoint-user.sh";
const check = (user = "linuxgsm") => {
  const script = LINUXGSM_CHECK.replaceAll(LINUXGSM_LOCK_FOLDER, `${work}/lock`).replaceAll(
    "/tmp/tmux-",
    `${work}/tmux-`,
  );
  const { status, stdout } = runSh(["(", script, ")"], [], {
    WORK: work,
    GAMESERVER: "armarserver",
    USER: user,
  });
  return [stdout, status];
};

describe.skipIf(!shWorks())("the check inside LinuxGSM's image", () => {
  it("passes only while the game's own session exists", () => {
    expect(check()).toEqual(["down", 1]);
    file("tmux-1000/armarserver-ab12");
    expect(check()).toEqual(["down", 1]);
    file("session");
    expect(check()).toEqual(["running", 0]);
  });

  it("asks tmux only as the game's user, and only once the image's own user script runs", () => {
    file("tmux-1000/armarserver-ab12");
    file("session");
    expect(check()).toEqual(["running", 0]);
    expect(readFileSync(join(work, "tmux-ran"), "utf8")).toBe("linuxgsm 5\n");
    rmSync(join(work, "tmux-ran"));
    // The image may still move that user's home, and no session of this start can exist.
    processes(UP, "/usr/sbin/cron");
    expect(check()).toEqual(["down", 1]);
    expect(existsSync(join(work, "tmux-ran"))).toBe(false);
  });

  it("fails, and never asks tmux as root, without gosu or with another user's name", () => {
    file("tmux-1000/armarserver-ab12");
    file("tmux-0/armarserver-ab12");
    file("tmux-/armarserver-ab12");
    file("session");
    expect(check("root")).toEqual(["down", 1]);
    expect(check("gameuser")).toEqual(["down", 1]);
    fakeBin(work, { gosu: "#!/bin/sh\nexit 127" });
    expect(check()).toEqual(["down", 1]);
    expect(existsSync(join(work, "tmux-ran"))).toBe(false);
  });

  it("says that LinuxGSM works on the game while one of its commands runs", () => {
    for (const command of ["auto-install", "update", "update-restart", "wu", "validate", "start"]) {
      processes(UP, USER_SCRIPT, `/bin/bash ./armarserver ${command}`);
      expect(check()).toEqual(["working", 1]);
    }
    for (const other of ["/bin/bash ./armarserver details", "/bin/bash ./vhserver update"]) {
      processes(UP, USER_SCRIPT, other);
      expect(check()).toEqual(["down", 1]);
    }
  });

  it("takes no lock file for work: one is old, or its process id is another program's", () => {
    file("lock/armarserver-starting.lock", "1766700000\n");
    file("lock/updating.lock", "4242\n");
    file("lock/update.lock", "1766700000\n");
    expect(check()).toEqual(["down", 1]);
    processes(UP, USER_SCRIPT, "/usr/sbin/cron -f -l 2");
    expect(check()).toEqual(["down", 1]);
  });

  it("counts what runs before the image's own user script as work, but no wait", () => {
    for (const step of [
      "chown -R linuxgsm:linuxgsm /data",
      "usermod -u 1000",
      "curl -L -o mod.zip",
    ]) {
      processes(UP, "/usr/sbin/cron", step);
      expect(check()).toEqual(["working", 1]);
    }
    processes("/bin/bash /start.sh", "/usr/sbin/cron", "sleep 60");
    expect(check()).toEqual(["down", 1]);
    // Once LinuxGSM's part runs, only its own commands count.
    processes(UP, USER_SCRIPT, "chown -R linuxgsm:linuxgsm /data");
    expect(check()).toEqual(["down", 1]);
  });

  it("gives a start without a session five minutes, and an update inside it its own time", () => {
    const START = "/bin/bash ./armarserver start";
    const at = (seconds: number) => processes(UP, USER_SCRIPT, [seconds, START]);
    const lock = (name: string, age: number) => {
      file(`lock/${name}`);
      const when = Date.now() / 1000 - age;
      utimesSync(join(work, "lock", name), when, when);
    };
    at(280);
    expect(check()).toEqual(["working", 1]);
    at(320);
    expect(check()).toEqual(["down", 1]);
    // Locks from before this start change nothing.
    lock("update.lock", 900);
    lock("last-updated.lock", 900);
    expect(check()).toEqual(["down", 1]);
    lock("update.lock", 310);
    expect(check()).toEqual(["working", 1]);
    rmSync(join(work, "lock/update.lock"));
    lock("last-updated.lock", 100);
    expect(check()).toEqual(["working", 1]);
    at(2000);
    lock("last-updated.lock", 400);
    expect(check()).toEqual(["down", 1]);
  });

  it("tells LinuxGSM's stop from a start that failed", () => {
    file("lock/armarserver-last-started.lock");
    expect(check()).toEqual(["stopped", 1]);
    file("lock/armarserver-monitoring.lock");
    expect(check()).toEqual(["down", 1]);
  });

  it("is POSIX sh", () => {
    expect(spawnSync("sh", ["-n"], { input: LINUXGSM_CHECK }).status).toBe(0);
  });
});

describe("app.healthCheck.kind: linuxgsm", () => {
  const plan = (installSeconds?: number) =>
    noWebPlan({
      builder: "own-dockerfile",
      healthCheck: {
        kind: "linuxgsm",
        ...(installSeconds === undefined ? {} : { installSeconds }),
      },
    });
  const slow = (from: DeployPlan) =>
    DeployPlanSchema.parse({ ...from, deploy: { ...from.deploy, healthTimeoutSeconds: 300 } });

  it("renders the check as root, in Docker's start period while it may install", () => {
    const { healthcheck } = parse(renderCompose(plan(900)).content).services.app;
    expect(healthcheck).toEqual({
      test: ["CMD", "sh", "-c", LINUXGSM_CHECK.replaceAll("$", () => "$$")],
      interval: "10s",
      timeout: "10s",
      retries: 3,
      start_period: "900s",
      start_interval: "5s",
    });
  });

  it("waits 30 minutes for an install, 2 minutes for a game that is down, and less in a rollback", () => {
    expect(linuxgsmInstallSeconds(plan())).toBe(1800);
    expect(linuxgsmInstallSeconds(plan(5400))).toBe(5400);
    expect(linuxgsmInstallSeconds(plan(7200))).toBe(7200);
    expect(linuxgsmInstallSeconds(noWebCommandPlan())).toBe(0);
    expect([linuxgsmIdleSeconds(plan()), linuxgsmIdleSeconds(slow(plan()))]).toEqual([120, 300]);
    expect([linuxgsmRollbackSeconds(plan()), linuxgsmRollbackSeconds(slow(plan()))]).toEqual([
      420, 600,
    ]);
  });
});
