// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and workflow text, not templates
// Feature 107: while `opscrew maintenance on` keeps an app closed, no deploy and no rollback leaves
// anything of it running on any of its servers, also when a script fails or is ended on its way. The
// scripts run in a real shell against a fake `docker`.
import { spawnSync } from "node:child_process";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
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
/** How the deploy names the app server's marker to the copy servers. */
const WORD = `${CLOSED.closedAt}/${CLOSED.runId}`;
const close = (host: Host, services: string[]) =>
  host.write(".maintenance", `${JSON.stringify({ ...CLOSED, services })}\n`);
const marker = (host: Host) => JSON.parse(host.read(".maintenance"));

/** Every workflow file and step script of `of`, as one text. */
const workflow = (of: DeployPlan) =>
  renderWorkflowFiles(of, {
    opscrewVersion: "0.2.18",
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew-deploy",
  })
    .map((file) => file.content)
    .join("\n");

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
      const res = host.run(copyServerSwitchCommands(balanced(), "web-2"), [NEW, WORD]);
      expect(res.status, res.stdout + res.stderr).toBe(0);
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

  it("the app server's start script says how the app is closed, and each copy's step passes it on", () => {
    const host = new Host({ app: exited() });
    close(host, ["app"]);
    const res = host.run(switchCommands(plan(), []), [NEW, "deploy"]);
    expect(res.stdout.split("\n")).toContain(`opscrew-closed-marker:${WORD}`);

    const text = workflow(plan());
    expect(text).toContain("COPY_MARKER: ${{ steps.start.outputs.closed_marker }}");
    expect(text).toContain('sh -s -- "$IMAGE" "$COPY_MODE" "$COPY_MARKER" <<');
    expect(text).toContain('sh -s -- "$IMAGE" "$COPY_MARKER" <<');
  });

  it.runIf(SIGNALS).each([
    ["", "", "open"],
    ["true", WORD, WORD],
    ["true", "", "unread"],
    ["true", "a'b/c", "unread"],
  ])("a copy's step with closed=%j and marker=%j passes %j on", (closed, said, word) => {
    const line = /^ *(if \[\[ "\$COPY_CLOSED" != true \]\].*)$/m.exec(workflow(plan()))?.[1];
    const res = spawnSync("bash", ["-c", `set -euo pipefail\n${line}\nprintf %s "$COPY_MARKER"`], {
      encoding: "utf8",
      env: { ...process.env, COPY_CLOSED: closed, COPY_MARKER: said },
    });
    expect(res).toMatchObject({ status: 0, stdout: word });
  });

  it.runIf(SIGNALS)("a web copy behind a load balancer gets the page the app's server has", () => {
    const text = workflow(balanced());
    const read =
      /^ *(\S.*) > "\$RUNNER_TEMP\/opscrew-closed\.html" <<'REMOTE'\n([\s\S]*?)\n *REMOTE$/m.exec(
        text,
      );
    const put =
      /^ *if \[\[ "\$COPY_CLOSED" == true && -s .*\n( *ssh .*) < "\$RUNNER_TEMP.*\n *fi$/m.exec(
        text,
      );
    const command = /'([^']+)'$/.exec(put?.[1] ?? "")?.[1] ?? "";
    // The app's server: its page is beside the site files or in the page server's folder.
    const app = new Host({ app: exited() });
    app.write(".closed-page/page.html", "<h1>Back at 10</h1>");
    const page = app.run(
      (read?.[2] ?? "").split("\n").map((line) => line.trim()),
      [],
    ).stdout;
    expect(page).toBe("<h1>Back at 10</h1>");
    expect(command).toContain("/srv/apps/shop/.closed-page/page.html");
    const copy = new Host({ app: exited() });
    const here = command.replaceAll("/srv/apps/shop/", "");
    copy.run(['cd "$OPSCREW_APPS_DIR/shop"', `printf '%s' '${page}' | { ${here}; }`], []);
    expect(copy.read(".closed-page/page.html")).toBe(page);
  });
});
