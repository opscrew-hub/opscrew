// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and workflow text, not templates
// Feature 107: while `opscrew maintenance on` keeps an app closed, no deploy and no rollback leaves
// anything of it running on any of its servers, also when a script fails or is ended on its way. The
// scripts run in a real shell against a fake `docker`.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse } from "yaml";
import { scalingPlan } from "./__fixtures__/scaling";
import { exited, Host, NEW, OLD, running } from "./__fixtures__/server";
import {
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  renderWorkflowFiles,
  rollbackCommands,
  switchCommands,
} from "./index";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const SIGNALS = process.platform !== "win32";

const plan = () => scalingPlan({ scaled: false });
const recreate = (): DeployPlan => ({
  ...plan(),
  deploy: { ...plan().deploy, strategy: "recreate" },
});
const balanced = (): DeployPlan => ({
  ...plan(),
  scaling: { loadBalancer: { kind: "provider", policy: "round_robin" } },
});

const CLOSED = { closedAt: "2026-12-24T10:00:00Z", runId: "local-0123456789ab" };
/** The address of the copy's proxy for the balancer, which Compose names instead of the copy's own. */
const BALANCER = { FAKE_BALANCER_ADDRESS: "10.10.1.11:18090" };
/** How a copy server's step names the app server's marker to its script. */
const WORD = `${CLOSED.closedAt}/${CLOSED.runId}`;
const close = (host: Host, services: string[]) =>
  host.write(".maintenance", `${JSON.stringify({ ...CLOSED, services })}\n`);
const marker = (host: Host) => JSON.parse(host.read(".maintenance"));

/** A step of the deploy workflow. */
interface Step {
  name: string;
  env: Record<string, string>;
  run: string;
}

/** Which of the app's own containers run on `host`. */
const runs = (host: Host) =>
  ["app", "mailer", "reports"].filter((name) => host.container(name).startsWith("running"));

describe.skipIf(!SH_OK)("deploys of an app closed for maintenance (107)", () => {
  /** The app's server after a deploy that switched before the app closed. */
  const switched = () => {
    const host = new Host({ app: exited(NEW), mailer: exited(NEW), reports: exited(NEW) });
    close(host, ["app", "mailer", "reports"]);
    host.write(".env", `APP_IMAGE=${NEW}\n`);
    host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
    host.write(".start.switched", "");
    host.write(".processes.previous", "mailer\nreports\n");
    return host;
  };

  it.each([
    ["rolling", plan],
    ["recreate", recreate],
  ] as const)("a %s rollback creates the workers and starts none", (_strategy, of) => {
    const host = switched();
    const back = host.run(rollbackCommands(of()), [NEW]);
    expect(back.stdout.trim().split("\n").at(-1)).toBe("restored");
    expect(runs(host)).toEqual([]);
    expect(host.container("mailer")).toBe("created old");
    expect(host.container("reports")).toBe("created old");
  });

  it("a rollback on a copy server starts no worker either", () => {
    const host = new Host({ mailer: exited(NEW) });
    close(host, ["mailer"]);
    host.write(".env", `APP_IMAGE=${NEW}\n`);
    host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
    host.write(".start.switched", "");
    host.write(".processes.previous", "mailer\n");
    expect(host.run(copyServerRollbackCommands(plan(), "w-2"), [NEW]).stdout).toContain("restored");
    expect(host.container("mailer")).toBe("created old");
  });

  it.each([
    ["rolling", plan],
    ["recreate", recreate],
  ] as const)("a %s rollback whose version fails too leaves nothing running", (_strategy, of) => {
    const host = switched();
    host.setContainer("app", running(NEW));
    expect(host.run(rollbackCommands(of()), [NEW], { FAKE_UNHEALTHY: "1" }).status).toBe(1);
    expect(runs(host)).toEqual([]);
  });

  it.runIf(SIGNALS).each([
    ["rolling", plan, "kamal-proxy deploy shop"],
    ["recreate", recreate, "kamal-proxy deploy shop"],
    ["rolling", plan, "up --no-start"],
  ] as const)("a %s deploy ended during its switch stops the web again (%s %s)", (_s, of, at) => {
    const host = new Host({ app: exited(), mailer: exited(), reports: exited() });
    close(host, ["app", "mailer", "reports"]);
    const cut = host.run(switchCommands(of(), []), [NEW, "deploy"], { FAKE_KILL: at });
    expect(cut.status).not.toBe(0);
    expect(host.calls().some((call) => call.includes(at))).toBe(true);
    expect(runs(host)).toEqual([]);
  });

  it.runIf(SIGNALS)("a deploy on a copy server ended during its switch stops the web again", () => {
    const host = new Host({ app: exited(), mailer: exited() });
    close(host, ["app", "mailer"]);
    const script = copyServerSwitchCommands(plan(), "web-2");
    const args = [NEW, "deploy", WORD];
    expect(host.run(script, args, { FAKE_KILL: "kamal-proxy deploy shop" }).status).not.toBe(0);
    expect(runs(host)).toEqual([]);
  });

  it("a deploy that can't stop the web again fails, and doesn't say that the app stays closed", () => {
    const host = new Host({ app: exited() });
    close(host, ["app"]);
    const res = host.run(switchCommands(plan(), []), [NEW, "deploy"], { FAKE_STUCK: "1" });
    expect(host.calls().some((call) => call.includes("kamal-proxy deploy shop "))).toBe(true);
    expect(res.status).not.toBe(0);
    expect(res.stdout).not.toContain("opscrew-closed:");
  });

  it("the marker names what the new version runs, for the databases an unlock starts", () => {
    const host = new Host({ app: exited() });
    close(host, ["app"]);
    expect(host.run(switchCommands(plan(), []), [NEW, "deploy"]).status).toBe(0);
    expect(marker(host)).toEqual({ ...CLOSED, services: ["app", "mailer", "reports"] });
    // The check of the new version let requests in, so kamal-proxy refuses them again.
    const last = (text: string) => host.calls().findLastIndex((call) => call.includes(text));
    expect(last("kamal-proxy stop shop ")).toBeGreaterThan(last("kamal-proxy deploy shop "));
    expect(runs(host)).toEqual([]);
  });

  describe("a load balancer that goes or comes while the app is closed", () => {
    const PAGE = "<h1>Back soon</h1>";

    it("the edge gets the page, and the load balancer's page server goes", () => {
      const host = new Host({ app: exited() });
      close(host, ["app"]);
      host.write(".closed-page/page.html", PAGE);
      const res = host.run(switchCommands(plan(), []), [NEW, "deploy"]);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(host.read("../../edge/sites/shop.closed")).toBe(PAGE);
      expect(host.calls()).toContain("rm -f shop-closed-page");
      expect(() => host.read(".closed-page/page.html")).toThrow();
      expect(runs(host)).toEqual([]);
    });

    it("the page server comes with the load balancer", () => {
      const host = new Host({ app: exited() });
      close(host, ["app"]);
      host.write("../../edge/sites/shop.closed", PAGE);
      const res = host.run(switchCommands(balanced(), []), [NEW, "deploy"]);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(host.read(".closed-page/page.html")).toBe(PAGE);
      expect(host.calls().some((call) => call.includes("run -d --name shop-closed-page"))).toBe(
        true,
      );
    });

    it("an open app's deploy leaves no page server either", () => {
      const host = new Host({ app: exited() });
      host.withoutReading();
      expect(host.run(switchCommands(balanced(), []), [NEW, "deploy"]).status).toBe(0);
      expect(host.calls().some((call) => call.includes("closed-page"))).toBe(false);
    });
  });

  describe("a server the app gets while it is closed", () => {
    it("is closed before anything starts there: its worker is only created", () => {
      const host = new Host({});
      const res = host.run(copyServerSwitchCommands(plan(), "w-2"), [NEW, WORD]);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(marker(host)).toEqual({ ...CLOSED, services: ["mailer"] });
      expect(host.container("mailer")).toBe("created new");
    });

    it("checks its web copy and leaves it stopped", () => {
      const host = new Host({});
      const res = host.run(copyServerSwitchCommands(plan(), "web-2"), [NEW, "deploy", WORD]);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(marker(host)).toEqual({ ...CLOSED, services: ["app", "mailer"] });
      expect(host.calls().some((call) => call.includes("kamal-proxy deploy shop "))).toBe(true);
      expect(runs(host)).toEqual([]);
    });

    it("shows the page behind a load balancer before its web copy starts", () => {
      const host = new Host({});
      host.write(".closed-page/page.html", "<h1>Back soon</h1>");
      const res = host.run(copyServerSwitchCommands(balanced(), "web-2"), [NEW, WORD], BALANCER);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      // Its proxy is published as it should be: nothing makes it again.
      expect(host.calls().filter((call) => call.includes("--force-recreate"))).toEqual([]);
      const at = (text: string) => host.calls().findIndex((call) => call.includes(text));
      expect(at("run -d --name shop-closed-page")).toBeGreaterThan(-1);
      expect(at("kamal-proxy deploy shop-closed ")).toBeGreaterThan(at("run -d --name"));
      expect(at("--scale app=")).toBeGreaterThan(at("kamal-proxy deploy shop-closed "));
      expect(host.read(".closed-page/page.html")).toBe("<h1>Back soon</h1>");
      expect(runs(host)).toEqual([]);
    });

    it.each(["unread", "2026-12-24T10:00:00Z/a b", '"/x', "/"])(
      "changes nothing when the app's server didn't say how it is closed (%s)",
      (word) => {
        const host = new Host({});
        const res = host.run(copyServerSwitchCommands(plan(), "w-2"), [NEW, word]);
        expect(res.status).toBe(1);
        expect(res.stdout).toContain("opscrew maintenance on");
        expect(host.container("mailer")).toBe("none");
      },
    );

    it("runs the app as before while it is open", () => {
      const host = new Host({});
      host.withoutReading();
      expect(host.run(copyServerSwitchCommands(plan(), "w-2"), [NEW, "open"]).status).toBe(0);
      expect(host.container("mailer")).toBe("running new");
    });
  });

  describe.runIf(SIGNALS)("a copy server's step", () => {
    /** The step that deploys to `server`: its `env` and its script. */
    const stepOf = (of: DeployPlan, server: string) => {
      const files = renderWorkflowFiles(of, {
        opscrewVersion: "0.2.18",
        github: { owner: "acme", repo: "shop" },
        deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew-deploy",
      });
      const name = `Deploy to copy server ${server}`;
      const file = files.find(({ content }) => content.includes(`name: ${name}`));
      const jobs = Object.values(parse(file?.content ?? "").jobs) as { steps?: Step[] }[];
      const step = jobs.flatMap(({ steps }) => steps ?? []).find((each) => each.name === name);
      if (step === undefined) throw new Error(`no step for ${server}`);
      // A long script is a file of its own.
      const own = files.find(({ path }) => step.run.includes(path));
      return { env: step.env, run: own?.content ?? step.run };
    };

    /** Runs that step in bash, with an `ssh` that runs what it is given on `app` or on `copy`. */
    const deploy = (of: DeployPlan, server: string, app: Host | undefined, copy: Host) => {
      const { env, run } = stepOf(of, server);
      const temp = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-closed-"));
      onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
      writeFileSync(
        join(temp, "ssh"),
        `#!/bin/bash
for at in "$@"; do shift; case "$at" in deploy@*) break ;; esac; done
root="\${at#deploy@}"
if [ ! -d "$root" ]; then echo "ssh: connect to host: timed out" >&2; exit 255; fi
export PATH="$root/bin:$PATH" OPSCREW_APPS_DIR="$root/apps" OPSCREW_EDGE_DIR="$root/edge"
export FAKE_CONTAINERS="$root/containers" FAKE_COPY_ADDRESS=10.200.4.2:18090
exec sh -c "$(printf '%s ' "$@" | sed "s|/srv/apps|$root/apps|g")"
`,
      );
      chmodSync(join(temp, "ssh"), 0o755);
      const values = Object.entries(env).map(([name, value]) => {
        if (value === "${{ secrets.OPSCREW_HOST }}") return [name, app?.root ?? "/nowhere"];
        if (/_HOST \}\}$/.test(value)) return [name, copy.root];
        return [name, name === "IMAGE" ? NEW : ""];
      });
      return spawnSync("bash", ["-c", run], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${temp}:${process.env.PATH}`,
          RUNNER_TEMP: temp,
          ...(of.scaling?.loadBalancer?.kind === "provider" ? BALANCER : {}),
          ...Object.fromEntries(values),
        },
      });
    };

    it("closes the copy as the app's server is closed when it runs, not when the deploy started", () => {
      const app = new Host({ app: exited(NEW) });
      close(app, ["app"]);
      const copy = new Host({});
      const res = deploy(plan(), "web-2", app, copy);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(marker(copy)).toEqual({ ...CLOSED, services: ["app", "mailer"] });
      expect(runs(copy)).toEqual([]);

      // `off` opened every server between the start step and this one.
      const opened = new Host({});
      opened.withoutReading();
      const open = deploy(plan(), "web-2", new Host({ app: running(NEW) }), opened);
      expect(open.status, open.stdout + open.stderr).toBe(0);
      expect(() => opened.read(".maintenance")).toThrow();
      expect(runs(opened)).toEqual(["app", "mailer"]);
      expect(JSON.stringify(stepOf(plan(), "web-2").env)).not.toContain("closed");
    });

    it("changes nothing on the copy when it can't ask the app's server, and says so", () => {
      const copy = new Host({});
      const res = deploy(plan(), "w-2", undefined, copy);
      expect(res.status).toBe(1);
      expect(res.stdout).toMatch(
        /::error::OpsCrew could not ask the app's server whether the app is closed for maintenance.*server w-2/,
      );
      expect(res.stdout).not.toContain("did not say how");
      expect(copy.container("mailer")).toBe("none");
      expect(copy.calls()).toEqual([]);
    });

    it("changes nothing when the marker there can't be read", () => {
      const app = new Host({ app: exited(NEW) });
      app.write(".maintenance", "{}\n");
      const copy = new Host({});
      const res = deploy(plan(), "w-2", app, copy);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain("did not say how");
      expect(copy.container("mailer")).toBe("none");
    });

    it("brings a web copy behind a load balancer the page the app's server has", () => {
      const app = new Host({ app: exited(NEW) });
      close(app, ["app"]);
      app.write(".closed-page/page.html", "<h1>Back at 10</h1>");
      const copy = new Host({});
      const res = deploy(balanced(), "web-2", app, copy);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(copy.read(".closed-page/page.html")).toBe("<h1>Back at 10</h1>");
      expect(copy.calls().filter((call) => call.includes("--force-recreate"))).toEqual([]);
      expect(runs(copy)).toEqual([]);
    });
  });
});

describe.skipIf(!SH_OK)("deploys in a move from a cloud before its switch (104)", () => {
  it.each([
    ["rolling", plan],
    ["recreate", recreate],
  ] as const)("a %s one starts the web and only makes the workers", (_strategy, of) => {
    const host = new Host({ app: exited(), mailer: exited(), reports: exited() });
    host.withoutReading();
    host.write(".move.waiting", "copied\n");
    host.write(".move.beside", "");
    expect(host.run(switchCommands(of(), []), [NEW, "deploy"]).status).toBe(0);
    expect(runs(host)).toEqual(["app"]);
    expect(host.container("mailer")).toMatch(/^created/);
    rmSync(join(host.app, ".move.beside"));
    const open = host.run(switchCommands(of(), []), [NEW, "deploy"]);
    expect(open.status, open.stdout + open.stderr).toBe(0);
    expect(runs(host)).toEqual(["app", "mailer", "reports"]);
  });
});
