// Feature 058 Wave B (ADR 0042 Follow-up PR 6): start.sh upstreams mode, active-copies edge
// filtering (Caddy, nginx, OpenLiteSpeed), and deploy updating inactive copies without starting them.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_SERVER, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { renderEdgeSite } from "../runtime";
import {
  ACTIVE_COPIES_FILE,
  ACTIVE_COPIES_NOTICE_PREFIX,
  copyServerSwitchCommands,
  renderWorkflowFiles,
  switchCommands,
} from "./index";

const SH_OK = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const DIGEST = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function key(): string {
  return randomBytes(32).toString("base64");
}

function multiCopyPlan(edge: "caddy" | "nginx" | "openlitespeed"): DeployPlan {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-05T10:00:00.000Z",
    updatedAt: "2026-12-05T10:00:00.000Z",
    app: {
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      buildContext: ".",
      dockerfile: "Dockerfile",
      memoryMb: 512,
      maxBodyMb: 100,
      servers: ["web-2", "web-3"],
      env: [],
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      image: "ubuntu-24.04",
      backups: true,
      edge,
    },
    servers: [
      {
        name: "web-2",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cpx22",
          image: "ubuntu-24.04",
          backups: false,
        },
      },
      {
        name: "web-3",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cpx22",
          image: "ubuntu-24.04",
          backups: false,
        },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: key() },
        { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: key() },
        { name: "web-3", address: "10.200.4.3", port: 51820, publicKey: key() },
      ],
      devices: [],
      grants: [],
      publicSsh: true,
    },
    scaling: {
      loadBalancer: { kind: "edge", policy: "round_robin" },
    },
    deploy: { strategy: "rolling", drainSeconds: 15 },
    processes: { workers: [], cron: [] },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 24, currency: "EUR" },
      breakdown: [{ item: "servers", monthly: { amount: 24, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-05T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra/prod", stateEncryption: true },
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    cicd: {
      provider: "github-actions",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      registry: "ghcr",
      branch: "main",
      deployTags: { enabled: false, release: false },
      imageRetention: { enabled: true, keep: 10 },
    },
    security: {
      sshAllowedCidrs: ["0.0.0.0/0", "::/0"],
      httpAllowedFrom: "edge",
      wafCustomRules: true,
      imageScan: true,
    },
    supplyChain: { sign: false },
    approvals: [],
    deployment: {},
  });
}

function makeSandbox() {
  const root = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-autoscale-wf-"));
  dirs.push(root);
  const bin = join(root, "bin");
  const apps = join(root, "apps");
  const edge = join(root, "edge");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(apps, "shop", "edge", "sites"), { recursive: true });
  mkdirSync(join(apps, "shop", ".controllers"), { recursive: true });
  mkdirSync(join(edge, "sites"), { recursive: true });
  mkdirSync(join(edge, "tls", "shop"), { recursive: true });
  const dockerLog = join(root, "docker.log");
  const flockLog = join(root, "flock.log");
  writeFileSync(dockerLog, "");
  writeFileSync(flockLog, "");

  const writeBin = (name: string, body: string) => {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };
  writeBin("docker", `printf '%s\\n' "$*" >> "${dockerLog.replaceAll("\\", "/")}"\nexit 0`);
  writeBin("flock", `printf '%s\\n' "$*" >> "${flockLog.replaceAll("\\", "/")}"\nexit 0`);
  return { root, bin, apps, edge, dockerLog, flockLog };
}

describe.skipIf(!SH_OK)("ADR 0042 PR 6: start.sh upstreams & inactive copy deploy", () => {
  for (const proxy of ["caddy", "nginx", "openlitespeed"] as const) {
    it(`filters ${proxy} edge upstreams from .controllers/active-copies and restores all copies when absent`, () => {
      const plan = multiCopyPlan(proxy);
      const sb = makeSandbox();
      const siteFiles = renderEdgeSite(plan, {
        originTls: { hostnames: ["shop.example.com"] },
      });
      const ext = proxy === "caddy" ? "caddy" : proxy === "nginx" ? "conf" : "vhconf";
      const mainSite = siteFiles.find((f) => f.path.endsWith(`/shop.${ext}`));
      expect(mainSite).toBeDefined();
      for (const f of siteFiles) {
        const name = f.path.split("/").at(-1) as string;
        writeFileSync(join(sb.apps, "shop", "edge", "sites", name), f.content);
      }
      writeFileSync(
        join(sb.apps, "shop", "edge", "compose.yaml"),
        `x-opscrew-edge-version: 10\nx-opscrew-edge-proxy: ${proxy}\nservices:\n  ${proxy}: {}\n`,
      );
      writeFileSync(
        join(sb.edge, "compose.yaml"),
        `x-opscrew-edge-version: 10\nx-opscrew-edge-proxy: ${proxy}\nservices:\n  ${proxy}: {}\n`,
      );

      const script = [
        "#!/bin/sh",
        ...switchCommands(plan, [], { originTls: false, additions: false }),
      ].join("\n");
      const env = {
        ...process.env,
        PATH: `${sb.bin}:${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: sb.apps.replaceAll("\\", "/"),
        OPSCREW_EDGE_DIR: sb.edge.replaceAll("\\", "/"),
      };

      // Only web-2 is active -> web-3 is excluded from the live edge site.
      writeFileSync(join(sb.apps, "shop", ACTIVE_COPIES_FILE), "web-2\n");
      const r1 = spawnSync("sh", ["-s", "--", "upstreams"], {
        input: script,
        env: { ...env, OPSCREW_CONTROLLER_LOCKED: "1" },
        encoding: "utf8",
      });
      expect(r1.stderr).toBe("");
      expect(r1.status).toBe(0);
      // OPSCREW_CONTROLLER_LOCKED=1 skipped fd 7 flock on .start.lock (only edge lock 9 was taken).
      const flocks1 = readFileSync(sb.flockLog, "utf8");
      expect(flocks1).not.toContain("7");
      expect(flocks1).toContain("9");

      const live1 = readFileSync(join(sb.edge, "sites", `shop.${ext}`), "utf8");
      if (proxy === "openlitespeed") {
        expect(live1).toContain("proxy::shop-kamal-proxy-0, proxy::shop-kamal-proxy-1");
        expect(live1).not.toContain(
          "workers                 proxy::shop-kamal-proxy-0, proxy::shop-kamal-proxy-1, proxy::shop-kamal-proxy-2",
        );
      } else {
        expect(live1).toContain("10.200.4.2:18090");
        expect(live1).not.toContain("10.200.4.3:18090");
      }

      // Empty active-copies -> only primary `app` serves.
      writeFileSync(join(sb.apps, "shop", ACTIVE_COPIES_FILE), "");
      const r2 = spawnSync("sh", ["-s", "--", "upstreams"], {
        input: script,
        env,
        encoding: "utf8",
      });
      expect(r2.status).toBe(0);
      // Without OPSCREW_CONTROLLER_LOCKED=1, flock 7 IS acquired.
      expect(readFileSync(sb.flockLog, "utf8")).toContain("7");
      const live2 = readFileSync(join(sb.edge, "sites", `shop.${ext}`), "utf8");
      if (proxy === "openlitespeed") {
        expect(live2).toMatch(/workers\s+proxy::shop-kamal-proxy-0\r?\n/);
      } else {
        expect(live2).not.toContain("10.200.4.2:18090");
        expect(live2).not.toContain("10.200.4.3:18090");
      }

      // Removing active-copies restores all planned copies (ADR 0042 D10 removal).
      rmSync(join(sb.apps, "shop", ACTIVE_COPIES_FILE));
      const r3 = spawnSync("sh", ["-s", "--", "upstreams"], {
        input: script,
        env: { ...env, OPSCREW_CONTROLLER_LOCKED: "1" },
        encoding: "utf8",
      });
      expect(r3.status).toBe(0);
      const live3 = readFileSync(join(sb.edge, "sites", `shop.${ext}`), "utf8");
      if (proxy === "openlitespeed") {
        expect(live3).toContain(
          "proxy::shop-kamal-proxy-0, proxy::shop-kamal-proxy-1, proxy::shop-kamal-proxy-2",
        );
      } else {
        expect(live3).toContain("10.200.4.2:18090");
        expect(live3).toContain("10.200.4.3:18090");
      }
    });
  }

  it("copyServerSwitchCommands in inactive mode updates .env and creates app without starting it", () => {
    const plan = multiCopyPlan("caddy");
    const sb = makeSandbox();
    writeFileSync(
      join(sb.apps, "shop", ".env"),
      `APP_IMAGE=ghcr.io/acme/shop@sha256:${"0".repeat(64)}\n`,
    );
    const script = ["#!/bin/sh", ...copyServerSwitchCommands(plan, "web-2")].join("\n");
    const res = spawnSync("sh", ["-s", "--", DIGEST, "inactive"], {
      input: script,
      env: {
        ...process.env,
        PATH: `${sb.bin}:${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: sb.apps.replaceAll("\\", "/"),
        OPSCREW_EDGE_DIR: sb.edge.replaceAll("\\", "/"),
      },
      encoding: "utf8",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(readFileSync(join(sb.apps, "shop", ".env"), "utf8")).toBe(`APP_IMAGE=${DIGEST}\n`);
    expect(readFileSync(join(sb.apps, "shop", ".env.previous"), "utf8")).toContain("0".repeat(64));
    expect(readFileSync(join(sb.apps, "shop", ".start.outcome"), "utf8").trim()).toBe("finished");
    // The container it created holds this run's values: the rollback puts the copy back as after a
    // switch (077).
    expect(existsSync(join(sb.apps, "shop", ".start.switched"))).toBe(true);
    const calls = readFileSync(sb.dockerLog, "utf8");
    expect(calls).toContain("compose up --no-start --no-deps app");
    expect(calls).not.toContain("compose up -d");
  });

  it("wires active_copies outputs and inactive copy mode into the rendered GitHub deploy workflow", () => {
    const plan = multiCopyPlan("caddy");
    const [rendered, ...scripts] = renderWorkflowFiles(plan, {
      opscrewVersion: "0.2.15",
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew-deploy",
    });
    const start = scripts.find((file) => file.path === "opscrew/deploy-steps/deploy-start.sh");
    expect(rendered.content).toContain(
      'exec bash -e "$GITHUB_WORKSPACE/opscrew/deploy-steps/deploy-start.sh"',
    );
    expect(start?.content).toContain(ACTIVE_COPIES_NOTICE_PREFIX);
    expect(start?.content).toContain("active_copies_set=true");
    expect(rendered.content).toContain(
      "COPY_ACTIVE_SET: ${{ steps.start.outputs.active_copies_set }}",
    );
    expect(rendered.content).toContain("COPY_MODE=inactive");
  });
});
