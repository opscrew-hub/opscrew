// Feature 100 (T10005): a deploy, a canary and a rollback keep a worker the controller stopped
// stopped, and on the right release. The scripts run in a real shell against a fake `docker`.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COPY_CONTROL_BUSY_EXIT } from "@opscrew/connector-ssh-host";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { scalingPlan as plan } from "./__fixtures__/scaling";
import { exited, Host, NEW, OLD, running } from "./__fixtures__/server";
import {
  ACTIVE_WORKERS_DIR,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  renderWorkflowFiles,
  rollbackCommands,
  switchCommands,
} from "./index";
import { IDLE_WORKERS_DIR } from "./switch";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;

describe.skipIf(!SH_OK)("deploys and the workers the controller stopped", () => {
  const appList = `${ACTIVE_WORKERS_DIR}/mailer`;
  /** The app's deploy without its web switch, which another test covers. */
  const deployApp = (p: DeployPlan) => switchCommands(p, []);

  describe("on the app's server", () => {
    it("creates the stopped worker on the new release without starting it", () => {
      const host = new Host({ app: running(), mailer: exited(), reports: running() });
      host.write(appList, "w-2\n");
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("created new");
      expect(host.container("reports")).toBe("running new");
      expect(res.notice).toBe(`${ACTIVE_WORKERS_NOTICE_PREFIX}mailer:w-2`);
    });

    it("updates a running one, and leaves a reading's container out of its check", () => {
      const host = new Host({ app: running(), mailer: running(), reports: running() });
      host.write(appList, "app\nw-2\nweb-2\n");
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
      expect(res.notice).toBe(`${ACTIVE_WORKERS_NOTICE_PREFIX}mailer:app,w-2,web-2`);
    });

    it("never waits for one that is finishing its job, and says so", () => {
      const host = new Host({ app: running(), mailer: running(), reports: running() });
      host.write(appList, "");
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("running old");
      expect(res.stdout).toContain("The mailer worker is finishing its job here");
      expect(res.notice).toBe(`${ACTIVE_WORKERS_NOTICE_PREFIX}mailer:`);
    });

    it("starts every worker while the controller has no list, and prints no notice", () => {
      const host = new Host({ app: running() });
      const res = host.run(deployApp(plan()), [NEW, "deploy"]);
      expect(res.status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
      expect(res.notice).toBeUndefined();
    });

    it("a rollback puts the stopped worker back on the version before, still stopped", () => {
      const host = new Host({ app: running(), mailer: exited(), reports: running() });
      host.write(appList, "w-2\n");
      host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
      expect(host.run(deployApp(plan()), [NEW, "deploy"]).status).toBe(0);
      host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
      const back = host.run(rollbackCommands(plan()), [NEW]);
      expect(back.stdout.trim().split("\n").at(-1)).toBe("restored");
      expect(host.container("mailer")).toBe("created old");
      expect(host.container("reports")).toBe("running old");
    });

    it("a rollback keeps a worker running that the controller started after the deploy", () => {
      const host = new Host({ app: running(), mailer: exited(), reports: running() });
      host.write(appList, "w-2\n");
      expect(host.run(deployApp(plan()), [NEW, "deploy"]).status).toBe(0);
      host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
      host.write(appList, "app\nw-2\n");
      host.setContainer("mailer", running(NEW));
      expect(host.run(rollbackCommands(plan()), [NEW]).stdout).toContain("restored");
      expect(host.container("mailer")).toBe("running old");
    });

    it("a canary leaves the workers and their lists as they are", () => {
      const host = new Host({
        app: running(),
        mailer: exited(),
        reports: running(),
        "app-proxy": running(),
      });
      host.write(appList, "w-2\n");
      const res = host.run(deployApp(plan({ canary: true })), [NEW, "canary", "10"]);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(host.container("canary")).toBe("running new");
      expect(host.container("mailer")).toBe("exited old");
      expect(host.container("reports")).toBe("running old");
    });
  });

  describe("on a copy server", () => {
    const deploy = (host: Host, list: string, server = "w-2", p = plan()) =>
      host.run(
        copyServerSwitchCommands(p, server),
        server === "w-2" ? [NEW, list] : [NEW, "deploy", list],
      );

    it("creates a stopped worker on the new release without starting it", () => {
      for (const [list, mark] of [
        ["mailer:app", true],
        // The copy's own mark is newer than the app server's list.
        ["mailer:app,w-2", true],
        // A server made anew has no mark; the list says its worker doesn't run.
        ["mailer:app", false],
      ] as const) {
        const host = new Host({ mailer: exited() });
        if (mark) host.write(`${IDLE_WORKERS_DIR}/mailer`, "");
        const res = deploy(host, list);
        expect(res.stderr).toBe("");
        expect(res.status).toBe(0);
        expect(host.container("mailer")).toBe("created new");
        expect(host.read(".env")).toContain(NEW);
      }
    });

    it.each([["mailer:app,w-2"], ["reports:app/mailer:app,w-2"], ["reports:app"], ["none"], [""]])(
      "starts a worker the list %j doesn't stop",
      (list) => {
        const host = new Host({});
        expect(deploy(host, list).status).toBe(0);
        expect(host.container("mailer")).toBe("running new");
      },
    );

    it("updates one the controller started after it wrote the list", () => {
      const host = new Host({ mailer: running() });
      expect(deploy(host, "mailer:app").status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
    });

    it("leaves one that is finishing its job, and a rollback doesn't start it again", () => {
      const host = new Host({ mailer: running() });
      host.write(`${IDLE_WORKERS_DIR}/mailer`, "");
      expect(deploy(host, "mailer:app").status).toBe(0);
      expect(host.container("mailer")).toBe("running old");
      host.setContainer("mailer", exited());
      expect(host.run(copyServerRollbackCommands(plan(), "w-2"), [NEW]).stdout).toContain(
        "restored",
      );
      expect(host.container("mailer")).toBe("created old");
    });

    it("rolls a stopped one back stopped, and a running one back running", () => {
      for (const [stopped, after] of [
        [true, "created old"],
        [false, "running old"],
      ] as const) {
        const host = new Host({ mailer: stopped ? exited() : running() });
        if (stopped) host.write(`${IDLE_WORKERS_DIR}/mailer`, "");
        expect(deploy(host, stopped ? "mailer:app" : "mailer:app,w-2").status).toBe(0);
        const back = host.run(copyServerRollbackCommands(plan(), "w-2"), [NEW]);
        expect(back.stdout.trim()).toBe("restored");
        expect(host.container("mailer")).toBe(after);
      }
    });

    it("isn't disturbed by the controller while it watches the workers it started", () => {
      const host = new Host({ mailer: running() });
      host.controlDuringWatch(["worker-stop mailer", "worker-start mailer"]);
      const res = deploy(host, "mailer:app,w-2");
      expect({ status: res.status, stderr: res.stderr }).toEqual({ status: 0, stderr: "" });
      const busy = [
        '{"app":"shop","worker":"mailer","action":"busy"}',
        `exit ${COPY_CONTROL_BUSY_EXIT}`,
      ];
      expect(host.asked()).toEqual([...busy, ...busy]);
      expect(host.container("mailer")).toBe("running new");
      expect(existsSync(join(host.app, IDLE_WORKERS_DIR, "mailer"))).toBe(false);
    });

    it("keeps a worker running beside a stopped web copy, through a rollback too", () => {
      const p = plan({ scaled: false });
      const host = new Host({ app: exited(), mailer: running(), "app-proxy": running() });
      host.withoutReading();
      expect(host.run(copyServerSwitchCommands(p, "web-2"), [NEW, "inactive"]).status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
      const back = host.run(copyServerRollbackCommands(p, "web-2"), [NEW]);
      expect(back.stdout).toContain("restored");
      expect(host.container("mailer")).toBe("running old");
      expect(host.container("app")).toBe("created old");
    });

    it("reads the list beside the web copy's mode, also with a canary's percent", () => {
      for (const canary of [false, true]) {
        const host = new Host({ app: running(), mailer: exited(), "app-proxy": running() });
        const res = deploy(host, "mailer:app", "web-2", plan({ canary }));
        expect(res.stderr).toBe("");
        expect(res.status).toBe(0);
        expect(host.container("mailer")).toBe("created new");
      }
      const host = new Host({ app: running(), mailer: exited(), "app-proxy": running() });
      const res = host.run(copyServerSwitchCommands(plan({ canary: true }), "web-2"), [
        NEW,
        "canary",
        "mailer:app",
        "open",
        "10",
      ]);
      expect(res.status).toBe(0);
      expect(host.container("canary")).toBe("running new");
      expect(host.container("mailer")).toBe("exited old");
    });
  });
});

describe("the workflow", () => {
  const files = (p: DeployPlan) =>
    renderWorkflowFiles(p, {
      opscrewVersion: "0.2.15",
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew-deploy",
    });
  const text = (p: DeployPlan) =>
    files(p)
      .map((file) => file.content)
      .join("\n");

  it("passes the app server's lists to each copy server with a scaled worker", () => {
    const all = text(plan());
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text, not a template
    expect(all).toContain('echo "active_workers=${_aw_line#opscrew-active-workers:}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
    expect(all).toContain("COPY_WORKERS: ${{ steps.start.outputs.active_workers }}");
    expect(all).toContain(
      `sh -s -- "$IMAGE" "$COPY_WORKERS" "$COPY_MARKER" < "$RUNNER_TEMP/opscrew-copy-start.sh"`,
    );
    expect(all).toContain(
      `sh -s -- "$IMAGE" "$COPY_MODE" "$COPY_WORKERS" "$COPY_MARKER" < "$RUNNER_TEMP/opscrew-copy-start.sh"`,
    );
    expect(text(plan({ canary: true }))).toContain(
      `sh -s -- "$IMAGE" "$COPY_MODE" "$COPY_WORKERS" "$COPY_MARKER" "$CANARY_PERCENT" "$GITHUB_RUN_ID.\${GITHUB_RUN_ATTEMPT:-1}" < "$RUNNER_TEMP/opscrew-copy-start.sh"`,
    );
  });

  it("keeps a canary's long rollback script free of GitHub expressions", () => {
    const all = text(plan({ canary: true, web: ["web-2", "web-3"] }));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
    expect(all).toContain("COPY_OUTCOME_WEB_2: ${{ steps.copy_web_2.outcome }}");
    expect(all).toContain('if [[ "$COPY_OUTCOME_WEB_2" != skipped ]]; then');
  });

  it("renders a canary with more copies than its rollback script has room for inline", () => {
    for (const web of [
      ["web-2", "web-3"],
      ["web-2", "web-3", "web-4"],
    ]) {
      const all = text(plan({ scaled: false, canary: true, web }));
      for (const server of web) {
        const id = server.replace("-", "_");
        const name = `COPY_OUTCOME_${id.toUpperCase()}`;
        expect(all).toContain(`${name}: \${{ steps.copy_${id}.outcome }}`);
        expect(all).toContain(`if [[ "$${name}" != skipped ]]; then`);
      }
    }
  });

  it("keeps the outcome in a canary's rollback script while that has room", () => {
    const all = text({
      ...plan({ scaled: false, canary: true }),
      processes: { workers: [], cron: [] },
    });
    expect(all).not.toContain("COPY_OUTCOME_");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template
    expect(all).toContain('if [[ "${{ steps.copy_web_2.outcome }}" != skipped ]]; then');
  });

  it("has none of it without scaled workers", () => {
    for (const canary of [false, true]) {
      expect(text(plan({ scaled: false, canary }))).not.toMatch(
        /active.workers|idle.workers|COPY_WORKERS|idle_worker|worker_ids|processes\.idle/,
      );
    }
  });
});
