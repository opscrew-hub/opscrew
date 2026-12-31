import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CloudProvider, DeployPlanSchema } from "@opscrew/plan-schema";
import { CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { testTarget } from "../__fixtures__/layouts";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { renderInfra } from "../infra";
import { renderRunbook } from "../runbook";
import { withBuild } from "../workflow/__fixtures__/plans";
import { renderRotateScript } from "../workflow/rotate";
import { companionEnvFile, filterCompanionEnv, writeCompanionEnvFilesScript } from "./companions";
import { renderCompose } from "./index";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const DIGEST_C = `sha256:${"c".repeat(64)}`;

interface ComposeDoc {
  services: Record<string, Record<string, unknown>>;
  networks?: Record<string, object>;
  volumes?: Record<string, object>;
}

function mailSuitePlan() {
  const base = withBuild(withServices([{ kind: "postgres" }]), "generated-dockerfile");
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [
        ...base.app.env,
        { name: "MAIL_RELAY_PASS", secret: true, source: "user", optional: false },
      ],
      publicPorts: [{ port: 4190, protocol: "tcp", purpose: "ManageSieve" }],
      publicPortsIpv6: true,
    },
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
        user: "1000:1000",
        readOnlyRoot: true,
        tmpfs: ["/tmp", "/run"],
        env: { LOG_LEVEL: "info", DOLLAR_LIT: "price$5" },
        healthCheck: {
          command: ["CMD", "rspamadm", "control", "stat"],
          intervalSeconds: 20,
          timeoutSeconds: 4,
          retries: 5,
          startPeriodSeconds: 10,
        },
      },
      {
        name: "postfix",
        image: { repository: "mailcow/postfix", tag: "1.76", digest: DIGEST_B },
        memoryMb: 256,
        entrypoint: ["/usr/local/bin/start.sh", "$MODE"],
        command: ["postfix", "start-fg"],
        env: { MYHOSTNAME: "mail.example.com" },
        envFrom: ["MAIL_RELAY_PASS"],
        volumes: [
          { volume: "vmail", target: "/var/vmail" },
          { volume: "dkim", target: "/etc/dkim", readOnly: true },
        ],
        dependsOn: ["db", "rspamd"],
        publicPorts: [
          { port: 25, protocol: "tcp", purpose: "SMTP" },
          { port: 587, containerPort: 1587, protocol: "tcp", purpose: "Submission" },
        ],
        capAdd: ["NET_BIND_SERVICE", "CHOWN"],
        healthCheck: {
          command: ["postfix", "status"],
          intervalSeconds: 30,
          timeoutSeconds: 5,
          retries: 3,
          startPeriodSeconds: 0,
        },
      },
      {
        name: "clamd",
        image: { repository: "mailcow/clamd", tag: "1.65", digest: DIGEST_C },
        memoryMb: 512,
        dependsOn: ["rspamd"],
      },
      {
        name: "disabled-sidecar",
        image: { repository: "mailcow/watchdog", tag: "2.0", digest: DIGEST_C },
        memoryMb: 128,
        enabled: false,
      },
    ],
  });
}

describe("renderCompose companions (Feature 070 Wave 2)", () => {
  it("renders hardened companion containers with env/envFrom, volumes, ports, depends_on, healthcheck, user, read_only, tmpfs, and cap_add", () => {
    const plan = mailSuitePlan();
    const doc = parseYaml(renderCompose(plan).content) as ComposeDoc;

    // Disabled companions are omitted.
    expect(doc.services["disabled-sidecar"]).toBeUndefined();

    // rspamd: no envFrom -> no env_file; literal $ escaped; explicit CMD preserved; user + read_only + tmpfs.
    expect(doc.services.rspamd).toEqual({
      image: `mailcow/rspamd:1.99@${DIGEST_A}`,
      restart: "unless-stopped",
      user: "1000:1000",
      environment: { LOG_LEVEL: "info", DOLLAR_LIT: "price$$5" },
      read_only: true,
      tmpfs: ["/tmp", "/run"],
      healthcheck: {
        test: ["CMD", "rspamadm", "control", "stat"],
        interval: "20s",
        timeout: "4s",
        retries: 5,
        start_period: "10s",
      },
      mem_limit: "256m",
      memswap_limit: "256m",
      security_opt: ["no-new-privileges:true"],
      logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
      cap_drop: ["ALL"],
      networks: ["internal"],
    });

    // postfix: env_file present because envFrom is set; volumes rw/ro; ports with containerPort;
    // depends_on backing db + healthy companion rspamd; bare healthCheck prefixed with CMD and
    // startPeriodSeconds 0 omits start_period; allowlisted cap_add after cap_drop ALL.
    expect(doc.services.postfix).toEqual({
      image: `mailcow/postfix:1.76@${DIGEST_B}`,
      restart: "unless-stopped",
      entrypoint: ["/usr/local/bin/start.sh", "$$MODE"],
      command: ["postfix", "start-fg"],
      env_file: ["companion-postfix.env"],
      environment: { MYHOSTNAME: "mail.example.com" },
      volumes: ["vol_vmail:/var/vmail", "vol_dkim:/etc/dkim:ro"],
      ports: ["25:25/tcp", "587:1587/tcp"],
      healthcheck: {
        test: ["CMD", "postfix", "status"],
        interval: "30s",
        timeout: "5s",
        retries: 3,
      },
      depends_on: {
        db: { condition: "service_healthy" },
        rspamd: { condition: "service_healthy" },
      },
      mem_limit: "256m",
      memswap_limit: "256m",
      security_opt: ["no-new-privileges:true"],
      logging: { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } },
      cap_drop: ["ALL"],
      networks: ["internal", "shop-public"],
      cap_add: ["NET_BIND_SERVICE", "CHOWN"],
    });

    // app keeps only app.publicPorts; companions carry their own ports.
    expect(doc.services.app?.ports).toEqual(["4190:4190/tcp"]);
    // Only the containers that publish ports join the network the deploy makes for them.
    expect(doc.services.app?.networks).toEqual(["internal", "shop-public"]);
    expect(doc.services.db?.networks).toEqual(["internal"]);
    expect(doc.networks).toMatchObject({ "shop-public": { external: true } });

    // Top-level volumes include companion-mounted storage.volumes.
    expect(doc.volumes).toMatchObject({
      vol_vmail: {},
      vol_dkim: {},
    });

    // Companion depending on a companion without healthCheck uses service_started.
    const planWithNoHcDep = DeployPlanSchema.parse({
      ...plan,
      companions: [
        {
          name: "unbound",
          image: { repository: "mailcow/unbound", tag: "1.22", digest: DIGEST_A },
          memoryMb: 128,
        },
        {
          name: "rspamd",
          image: { repository: "mailcow/rspamd", tag: "1.99", digest: DIGEST_B },
          memoryMb: 256,
          dependsOn: ["unbound"],
        },
      ],
    });
    const noHcDoc = parseYaml(renderCompose(planWithNoHcDep).content) as ComposeDoc;
    expect(noHcDoc.services.rspamd?.depends_on).toEqual({
      unbound: { condition: "service_started" },
    });
  });

  it("works alongside 068 worker-only apps (no web process or kamal-proxy) and lists companions in the runbook", () => {
    const base = withBuild(testPlan(), "generated-dockerfile");
    const { port: _port, healthPath: _hp, ...restApp } = base.app;
    const workerOnly = DeployPlanSchema.parse({
      ...base,
      app: {
        ...restApp,
        healthCheck: { kind: "command", command: "node -e 'process.exit(0)'" },
      },
      dns: { provider: "none", proxied: false },
      deploy: { ...base.deploy, strategy: "recreate" },
      storage: { volumes: [{ name: "vmail", dir: "vmail" }] },
      companions: [
        {
          name: "postfix",
          image: { repository: "mailcow/postfix", tag: "1.76", digest: DIGEST_B },
          memoryMb: 256,
          volumes: [{ volume: "vmail", target: "/var/vmail" }],
          publicPorts: [{ port: 25, protocol: "tcp", purpose: "SMTP" }],
        },
      ],
    });

    const doc = parseYaml(renderCompose(workerOnly).content) as ComposeDoc;
    expect(doc.services["kamal-proxy"]).toBeUndefined();
    expect(doc.services.postfix?.ports).toEqual(["25:25/tcp"]);
    expect(doc.services.postfix?.volumes).toEqual(["vol_vmail:/var/vmail"]);

    const runbook = renderRunbook(workerOnly, testContext()).content;
    expect(runbook).toContain("| `postfix` | `mailcow/postfix:1.76` (25/tcp) | 256 MB |");
    expect(runbook).toContain("vol_vmail");
  });

  it("wires allPublicPortsOf(plan) (app + companion ports) into cloud Terraform firewall variables across all 11 cloud providers", () => {
    const plan = mailSuitePlan();
    for (const provider of CLOUD_TARGET_PROVIDERS) {
      const targetPlan = DeployPlanSchema.parse({
        ...plan,
        target: testTarget(provider.id as CloudProvider),
      });
      const files = renderInfra(targetPlan, testContext());
      const mainTf = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
      const varsTf = files.find((f) => f.path.endsWith("/variables.tf"))?.content ?? "";
      const tfvars = JSON.parse(
        files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
      ) as { public_ports?: { port: number; protocol: string }[] };

      expect(mainTf, provider.id).toContain("public_ports");
      expect(varsTf, provider.id).toContain('variable "public_ports"');
      expect(tfvars.public_ports, provider.id).toEqual([
        { port: 4190, protocol: "tcp" },
        { port: 25, protocol: "tcp" },
        { port: 587, protocol: "tcp" },
      ]);
    }
  });

  it("scopes per-companion 0600 env files strictly to envFrom keys (real sh) and recreates only envFrom companions on rotate", () => {
    const plan = mailSuitePlan();
    const appEnv = [
      "DATABASE_URL=postgres://app:supersecret@db:5432/app",
      "STRIPE_SECRET_KEY=other-app-value-not-for-postfix",
      "MAIL_RELAY_PASS=s3cr$t=val",
      "MAIL_RELAY_PASS_EXTRA=must_not_match_prefix",
      "",
    ].join("\n");

    expect(companionEnvFile("postfix")).toBe("companion-postfix.env");
    expect(filterCompanionEnv(appEnv, ["MAIL_RELAY_PASS"])).toBe("MAIL_RELAY_PASS=s3cr$t=val\n");

    const dir = mkdtempSync(join(tmpdir(), "opscrew-companion-env-"));
    try {
      writeFileSync(join(dir, "app.env"), appEnv, { mode: 0o600 });
      const script = ["set -eu", ...writeCompanionEnvFilesScript(plan)].join("\n");
      const run = spawnSync("sh", ["-c", script], { cwd: dir, encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(readFileSync(join(dir, "companion-postfix.env"), "utf8")).toBe(
        "MAIL_RELAY_PASS=s3cr$t=val\n",
      );
      expect(existsSync(join(dir, "companion-rspamd.env"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Rotation rewrites companion-postfix.env from app.env and recreates postfix (both forward and undo),
    // while leaving rspamd and clamd untouched.
    const rotate = renderRotateScript(plan, []).join("\n");
    const writeMatches = rotate.match(/companion-postfix\.env\.tmp/g) ?? [];
    const recreateMatches =
      rotate.match(/docker compose up -d --force-recreate --no-deps --wait postfix/g) ?? [];
    expect(writeMatches.length).toBeGreaterThanOrEqual(2);
    expect(recreateMatches.length).toBeGreaterThanOrEqual(2);
    expect(rotate).not.toContain("companion-rspamd.env");
    expect(rotate).not.toContain("--force-recreate --no-deps --wait rspamd");
  });
});
