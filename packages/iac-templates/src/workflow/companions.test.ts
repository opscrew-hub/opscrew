import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { withBuild } from "./__fixtures__/plans";
import { renderWorkflowFiles } from "./index";
import { renderRotateScript } from "./rotate";
import { companionServices } from "./shared";
import { snapshotParts } from "./snapshots";
import { startApp, stopApp, switchCommands } from "./switch";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const DIGEST_C = `sha256:${"c".repeat(64)}`;

function mailSuitePlan(opts: { workerOnly?: boolean } = {}) {
  const base = withBuild(withServices([{ kind: "postgres" }]), "generated-dockerfile");
  const { port: _port, healthPath: _hp, ...restApp } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...(opts.workerOnly
        ? {
            ...restApp,
            healthCheck: { kind: "command", command: "node -e 'process.exit(0)'" },
          }
        : base.app),
      env: [
        ...base.app.env,
        { name: "MAIL_RELAY_PASS", secret: true, source: "user", optional: false },
      ],
    },
    ...(opts.workerOnly ? { dns: { provider: "none", proxied: false } } : {}),
    deploy: { ...base.deploy, strategy: "recreate" },
    storage: {
      volumes: [
        { name: "vmail", dir: "vmail", purpose: "Mailboxes" },
        { name: "dkim", dir: "dkim", purpose: "DKIM keys" },
      ],
    },
    companions: [
      {
        name: "rspamd",
        image: { repository: "mailcow/rspamd", tag: "1.99", digest: DIGEST_A },
        memoryMb: 256,
        env: { LOG_LEVEL: "info" },
        healthCheck: { command: ["CMD", "rspamadm", "control", "stat"] },
      },
      {
        name: "postfix",
        image: { repository: "mailcow/postfix", tag: "1.76", digest: DIGEST_B },
        memoryMb: 256,
        envFrom: ["MAIL_RELAY_PASS"],
        volumes: [
          { volume: "vmail", target: "/var/vmail" },
          { volume: "dkim", target: "/etc/dkim", readOnly: true },
        ],
        dependsOn: ["db", "rspamd"],
        publicPorts: [
          { port: 25, protocol: "tcp", purpose: "SMTP" },
          { port: 587, protocol: "tcp", purpose: "Submission" },
        ],
        capAdd: ["NET_BIND_SERVICE"],
      },
      {
        name: "dovecot",
        image: { repository: "mailcow/dovecot", tag: "2.3", digest: DIGEST_C },
        memoryMb: 256,
        volumes: [{ volume: "vmail", target: "/var/vmail" }],
        dependsOn: ["db"],
        publicPorts: [{ port: 993, protocol: "tcp", purpose: "IMAPS" }],
      },
      {
        name: "disabled-watchdog",
        image: { repository: "mailcow/watchdog", tag: "2.0", digest: DIGEST_C },
        memoryMb: 128,
        enabled: false,
      },
    ],
  });
}

describe("multi-container companion workflow lifecycle (Feature 070 Wave 3)", () => {
  it("starts enabled companions on deploy, stops/starts them around restore & retarget, and excludes disabled companions", () => {
    const plan = mailSuitePlan();
    expect(companionServices(plan)).toEqual(["rspamd", "postfix", "dovecot"]);

    const workflow = renderWorkflowFiles(plan, testContext())
      .map((file) => file.content)
      .join("\n");
    expect(workflow).toContain("for _companion in rspamd postfix dovecot; do");
    expect(workflow).not.toContain("disabled-watchdog");

    // stopApp and startApp quiesce and restart enabled companions around restore/retarget/rollback.
    expect(stopApp(plan)).toBe("docker compose stop app rspamd postfix dovecot");
    expect(startApp(plan)).toBe(
      "if [ -f .maintenance ]; then docker compose start rspamd postfix dovecot; else docker compose start rspamd postfix dovecot app; fi",
    );
  });

  it("counts the app as stopped until its companions with data have started (#773)", () => {
    const removals = (plan: ReturnType<typeof mailSuitePlan>) => {
      const script = switchCommands(plan, []);
      return {
        at: script.flatMap((line, i) => (line === "rm -f .stopped" ? [i] : [])),
        companions: script.findIndex((line) => line.startsWith("for _companion in rspamd")),
        services: script.findIndex((line) =>
          line.startsWith("docker compose up -d --no-deps --wait"),
        ),
      };
    };
    const plan = mailSuitePlan();
    const late = removals(plan);
    expect(late.companions).toBeGreaterThan(late.services);
    expect(late.at).toHaveLength(1);
    expect(late.at[0]).toBeGreaterThan(late.companions);

    // Without data of their own, they aren't among what the deploy wakes first.
    const early = removals({
      ...plan,
      companions: plan.companions?.map((companion) => ({ ...companion, volumes: [] })),
    });
    expect(early.at).toHaveLength(1);
    expect(early.at[0]).toBeGreaterThan(early.services);
    expect(early.at[0]).toBeLessThan(early.companions);
  });

  it("recreates only companions with envFrom during app.env secret rotation (both apply and undo)", () => {
    const plan = mailSuitePlan();
    const rotate = renderRotateScript(plan, []).join("\n");
    const recreateMatches =
      rotate.match(/docker compose up -d --force-recreate --no-deps --wait postfix/g) ?? [];
    // Both the forward switch and the undo path recreate postfix (which reads app.env via envFrom).
    expect(recreateMatches.length).toBeGreaterThanOrEqual(2);
    expect(rotate).not.toContain("--force-recreate --no-deps --wait rspamd");
    expect(rotate).not.toMatch(/docker compose[^\n]*dovecot/);
  });

  it("includes all companion-mounted storage.volumes in snapshotParts and works with 068 worker-only apps", () => {
    const workerOnly = mailSuitePlan({ workerOnly: true });
    const workflow = renderWorkflowFiles(workerOnly, testContext())
      .map((file) => file.content)
      .join("\n");
    expect(workflow).toContain("for _companion in rspamd postfix dovecot; do");

    const parts = snapshotParts(workerOnly);
    expect(parts.filter((p) => p.kind === "volume").map((p) => p.file)).toEqual([
      "volumes/vmail.tar.gz",
      "volumes/dkim.tar.gz",
    ]);
  });
});
