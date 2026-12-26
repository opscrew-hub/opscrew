// The health check of a game in LinuxGSM's image (#650), run in a real shell with fake programs.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    // Only the game's own session on its own socket answers.
    tmux: `#!/bin/sh\n[ "$*" = "-S $WORK/tmux-1000/armarserver-ab12 has-session -t =armarserver" ] && [ -e "$WORK/session" ]`,
    id: "#!/bin/sh\necho 1000",
    // procps' pgrep on the processes in $WORK/ps, one command line each.
    pgrep: `#!/bin/sh\n[ "$1 $2 $3" = "-u 1000 -f" ] && grep -Eq -- "$4" "$WORK/ps"`,
  });
  writeFileSync(join(work, "ps"), "tail -F /data/log/console/armarserver-console.log\n");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const file = (name: string, content = "") => {
  mkdirSync(join(work, name, ".."), { recursive: true });
  writeFileSync(join(work, name), content);
};
const check = () => {
  const script = LINUXGSM_CHECK.replaceAll(LINUXGSM_LOCK_FOLDER, `${work}/lock`).replaceAll(
    "/tmp/tmux-",
    `${work}/tmux-`,
  );
  const { status, stdout } = runSh(["(", script, ")"], [], {
    WORK: work,
    GAMESERVER: "armarserver",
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

  it("says that LinuxGSM works on the game while one of its commands runs", () => {
    for (const command of ["auto-install", "update", "update-restart", "wu", "validate", "start"]) {
      file("ps", `/bin/bash ./armarserver ${command}\n`);
      expect(check()).toEqual(["working", 1]);
    }
    for (const other of ["/bin/bash ./armarserver details", "/bin/bash ./vhserver update"]) {
      file("ps", `${other}\n`);
      expect(check()).toEqual(["down", 1]);
    }
  });

  it("takes no lock file for work: one is old, or its process id is another program's", () => {
    file("lock/armarserver-starting.lock", "1766700000\n");
    file("lock/updating.lock", "4242\n");
    file("lock/update.lock", "1766700000\n");
    expect(check()).toEqual(["down", 1]);
    file("ps", "/bin/bash /app/entrypoint-user.sh\n/usr/sbin/cron -f -l 2\n");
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

  it("renders the check as the game's user, in Docker's start period while it may install", () => {
    const { healthcheck } = parse(renderCompose(plan(900)).content).services.app;
    expect(healthcheck).toEqual({
      test: [
        "CMD",
        "sh",
        "-c",
        'exec gosu "$$USER" sh -c "$$0"',
        LINUXGSM_CHECK.replaceAll("$", () => "$$"),
      ],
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
    expect(linuxgsmInstallSeconds(noWebCommandPlan())).toBe(0);
    expect([linuxgsmIdleSeconds(plan()), linuxgsmIdleSeconds(slow(plan()))]).toEqual([120, 300]);
    expect([linuxgsmRollbackSeconds(plan()), linuxgsmRollbackSeconds(slow(plan()))]).toEqual([
      420, 600,
    ]);
  });
});
