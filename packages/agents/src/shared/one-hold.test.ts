// T10014 (ADR 0042, "one hold"): every script that takes the app's start lock asks right after it
// whether something holds the app, in the same words.
import {
  type CryptMoveInput,
  canaryRolloutStepScripts,
  planCanaryRollout,
  planCryptMoveIn,
  planCryptMoveOut,
  renderApplyAppControlScript,
  renderAutoscaleScript,
  renderCopyControlScript,
  renderCrashLoopScript,
  renderCryptMoveInScript,
  renderCryptMoveOutScript,
  renderWordPressScript,
} from "@opscrew/connector-ssh-host";
import { closedTest, holdTest } from "@opscrew/core";
import { renderDeployment } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { RebuildInput } from "../provision/postgres-rebuild";
import { prepareScript } from "../provision/postgres-rebuild-remote";
import { testPlan } from "../testing";

const DIGEST = `sha256:${"a".repeat(64)}`;

/** Where a script takes the app's start lock for the rest of its run. */
const LOCK = /exec \d ?> ?"?(?:(?:\$APP_DIR\/)?\.start\.lock|\$LOCK_FILE)/;
/** The one check: the hold's own test, or the controllers' functions made of it. */
const CHECKS = [
  holdTest(),
  holdTest("$APP_DIR"),
  'app_held "$APP_DIR"',
  'app_waits "$APP_DIR"',
  "if see_waits",
];
/** What `see_waits`, which also says why, does first of all: a promotion's hold also marks a stop. */
const SEE_WAITS = `see_waits() {
  if app_held "$APP_DIR"; then RUN=held
  elif app_stopped "$APP_DIR"; then RUN=stopped
`;
/** How soon it comes: past the lines that wait for the lock, and before anything else happens. */
const SOON = 12;

/** Each place `text` takes the lock, what comes next, and whether the check is in it. */
function locks(text: string): { checked: boolean; next: string }[] {
  const lines = text.split("\n");
  return lines.flatMap((line, at) => {
    if (!LOCK.test(line)) return [];
    const next = lines.slice(at, at + SOON).join("\n");
    return [{ checked: CHECKS.some((check) => next.includes(check)), next }];
  });
}

/** Web copy `web-2` and worker `mailer`'s copy on `w-2` scale, and the web process has canaries. */
function scaledPlan(): DeployPlan {
  const base = testPlan();
  const names = ["web-2", "w-2"];
  const share = { amount: 10, currency: "EUR" };
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, servers: ["web-2"] },
    processes: {
      ...base.processes,
      workers: [{ source: "user", name: "mailer", command: "node worker.js", servers: ["w-2"] }],
    },
    servers: names.map((name) => ({
      name,
      target: {
        provider: "hetzner",
        mode: "vps-compose",
        location: "fsn1",
        serverType: "cx22",
        backups: false,
      },
    })),
    network: {
      range: "10.200.4.0/24",
      members: ["app", ...names].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: `${String.fromCharCode(65 + i).repeat(42)}A=`,
      })),
    },
    scaling: {
      loadBalancer: { kind: "edge" },
      autoscale: {
        app: base.app.name,
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25 }],
        monthlyBudgetCap: share,
      },
      workerAutoscale: {
        monthlyBudgetCap: share,
        workers: [
          {
            worker: "mailer",
            copies: ["w-2"],
            minCopies: 0,
            maxCopies: 2,
            backlog: { command: "true", unit: "jobs", scaleOutAbove: 100, scaleInBelow: 10 },
            monthlyShare: share,
          },
        ],
      },
    },
  });
}

describe("the one hold", () => {
  const move: CryptMoveInput = {
    app: "shop",
    backing: "file",
    deployUser: "deploy",
    items: [
      {
        kind: "data",
        name: "db",
        sourcePath: "/srv/data/shop/db",
        destPath: "/srv/crypt/shop/data/db",
        bytes: 1,
      },
    ],
    snapshotsBytes: 0,
    composeYaml: "services: {}\n",
    snapshotScript: "",
  };
  const canary = (action: "set" | "promote") => {
    const [step] = planCanaryRollout({
      app: "shop",
      server: "app",
      action,
      image: `ghcr.io/acme/shop@${DIGEST}`,
      ...(action === "set" ? { percent: 5 } : {}),
    }).steps;
    if (step === undefined) throw new Error("no canary step");
    return canaryRolloutStepScripts(step).apply;
  };

  it.each([
    ["the web controller", () => renderAutoscaleScript()],
    ["the workers' controller", () => renderAutoscaleScript({ workers: true })],
    ["the crash-loop controller", () => renderCrashLoopScript()],
    [
      "start, stop and restart",
      () => renderApplyAppControlScript({ app: "shop", steps: [], expected: "a".repeat(64) }),
    ],
    ["a move into the encrypted volume", () => renderCryptMoveInScript(planCryptMoveIn(move).plan)],
    ["a move out of it", () => renderCryptMoveOutScript(planCryptMoveOut(move).plan)],
    [
      "WordPress's installer",
      () =>
        renderWordPressScript("install", {
          app: "shop",
          container: "b".repeat(64),
          load: "/app/wp-load.php",
          path: "",
          title: "Shop",
          user: "ana",
          email: "ana@example.com",
          password: "a".repeat(16),
        }),
    ],
    [
      "a PostgreSQL rebuild's rehearsal",
      () => {
        const plan = testPlan();
        const service = plan.services.find((s) => s.kind === "postgres");
        const facts = { container: "c".repeat(64), image: DIGEST, layout: "public" };
        const input = { plan, change: { service }, facts } as unknown as RebuildInput;
        return prepareScript(input, "d".repeat(64));
      },
    ],
  ])("is asked after for by %s", (_name, render) => {
    const script = render();
    const found = locks(script);
    expect(found.length).toBeGreaterThan(0);
    if (script.includes("if see_waits")) expect(script).toContain(SEE_WAITS);
    expect(found.filter((lock) => !lock.checked)).toEqual([]);
  });

  it("is asked after for by the copy command, which answers busy", () => {
    for (const workers of [false, true]) {
      const script = renderCopyControlScript({ workers });
      expect(locks(script).map((lock) => lock.checked)).toEqual([true]);
      expect(script).toContain(
        `if ! flock -n 9 || ${holdTest("$APP_DIR")} || ${closedTest("$APP_DIR")}; then`,
      );
    }
  });

  it("stops a canary's changes, never its abort", () => {
    for (const action of ["set", "promote"] as const) {
      const checked = locks(canary(action)).map((lock) => lock.checked);
      expect(checked).toEqual([true, false]);
      expect(canary(action)).toMatch(/^\s*take_deploy_lock$/m);
      expect(canary(action)).not.toMatch(/^\s*take_abort_lock$/m);
    }
  });

  it("is asked after for by every deploy script of an app, on every server", () => {
    // `snapshot.sh` writes and ends a restore's hold itself, and its drill uses a copy of its own:
    // each of its commands asks for what it may do.
    const own = /^ *(?:if snapshot_rotation_held|_command="\$1")/m;
    // The controller has the lock and asked already when it runs `start.sh upstreams`, which only
    // writes the edge's list of copies: that mode, and the functions it uses, come first.
    const upstreams =
      /( flock 7\n *fi\n)(?:(?!start\.lock)[\s\S])*?= upstreams \]; then\n(?:.*\n){3} *fi\n/;
    for (const plan of [testPlan(), scaledPlan()]) {
      const files = renderDeployment(plan, {
        opscrewVersion: "0.0.0-test",
        github: { owner: "acme", repo: "shop" },
        deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnly opscrew-test",
      });
      const found = files.flatMap((file) =>
        locks(file.content.replace(upstreams, "$1")).map((lock) => ({ ...lock, path: file.path })),
      );
      expect(found.filter((lock) => !lock.checked && !own.test(lock.next))).toEqual([]);
      expect(found.filter((lock) => lock.checked).length).toBeGreaterThan(1);
    }
  });
});
