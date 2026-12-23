import { DeployPlanSchema } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { mailPlan } from "../provision/__fixtures__/mail-server";
import {
  publicPortsStatusLines,
  publicPortsVerifyChecks,
  publicPortsWarnings,
} from "./public-ports";

function planWith(opts: {
  publicPorts?: {
    port: number;
    protocol: "tcp" | "udp";
    containerPort?: number;
    purpose?: string;
  }[];
  proxied?: boolean;
}) {
  const hasPorts = (opts.publicPorts?.length ?? 0) > 0;
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    app: {
      name: "mail",
      port: 8080,
      healthPath: "/healthz",
      dockerfile: "Dockerfile",
      memoryMb: 1024,
      env: [],
      ...(hasPorts ? { publicPorts: opts.publicPorts } : {}),
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cx23",
      backups: false,
      edge: "caddy",
    },
    deploy: { strategy: hasPorts ? "recreate" : "rolling" },
    services: [],
    externalServices: [],
    dns: {
      provider: "cloudflare",
      domain: "mail.example.com",
      proxied: opts.proxied ?? false,
      www: false,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { sshAllowedCidrs: ["203.0.113.7/32"] },
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-01-01T00:00:00Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra" },
    deployment: {},
  });
}

describe("publicPorts warnings, status lines, and verify checks (feature 067)", () => {
  it("returns empty arrays when app.publicPorts is absent", async () => {
    const plain = planWith({});
    expect(publicPortsWarnings(plain)).toEqual([]);
    expect(publicPortsStatusLines(plain)).toEqual([]);
    expect(await publicPortsVerifyChecks(plain, { ipv4: "198.51.100.10" })).toEqual([]);
  });

  it("warns on proxied DNS and surfaces mail PTR / port-25 guidance when mail ports are declared", () => {
    const mailProxied = planWith({
      proxied: true,
      publicPorts: [
        { port: 25, protocol: "tcp", purpose: "SMTP" },
        { port: 993, protocol: "tcp", purpose: "IMAPS" },
      ],
    });
    const warnings = publicPortsWarnings(mailProxied);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("dns.proxied: true");
    expect(warnings[0]).toContain("25/tcp, 993/tcp");
    expect(warnings[1]).toContain("PTR");
    expect(warnings[1]).toContain("port 25");

    const lines = publicPortsStatusLines(mailProxied);
    expect(lines[0]).toBe("Public ports:");
    expect(lines.some((l) => l.includes("25/tcp") && l.includes("SMTP"))).toBe(true);
    expect(lines.some((l) => l.includes("993/tcp") && l.includes("IMAPS"))).toBe(true);
    expect(lines.some((l) => l.includes("PTR"))).toBe(true);
  });

  it("omits mail PTR warning for non-mail game ports and probes TCP ports in verify", async () => {
    const game = planWith({
      proxied: false,
      publicPorts: [
        { port: 25565, protocol: "tcp", purpose: "Minecraft Java" },
        { port: 19132, protocol: "udp", containerPort: 19133, purpose: "Minecraft Bedrock" },
      ],
    });
    expect(publicPortsWarnings(game)).toEqual([]);

    const probed: number[] = [];
    const checks = await publicPortsVerifyChecks(
      game,
      { ipv4: "198.51.100.10" },
      {
        tcpConnect: async (_host, port) => {
          probed.push(port);
          return port === 25565;
        },
      },
    );
    // Only TCP ports are TCP-probed (not UDP 19132), and verify notes UDP isn't probed.
    expect(probed).toEqual([25565]);
    expect(checks.find((c) => c.id === "public-ports-declared")?.status).toBe("pass");
    expect(checks.find((c) => c.id === "public-ports-mail-ptr")).toBeUndefined();
    expect(checks.find((c) => c.id === "public-ports-proxied-dns")).toBeUndefined();
    expect(checks.find((c) => c.id === "public-port-25565-tcp")?.status).toBe("pass");
    expect(checks.find((c) => c.id === "public-ports-udp-unprobed")).toMatchObject({
      status: "skip",
      message: expect.stringContaining("19132/udp"),
    });
  });

  it("downgrades unreachable port 25 to warn (ISP outbound-25 blocking) while failing other unreachable TCP ports", async () => {
    const mail = planWith({
      proxied: false,
      publicPorts: [
        { port: 25, protocol: "tcp", purpose: "SMTP" },
        { port: 993, protocol: "tcp", purpose: "IMAPS" },
      ],
    });
    const checks = await publicPortsVerifyChecks(
      mail,
      { ipv4: "198.51.100.10" },
      { tcpConnect: async () => false },
    );
    expect(checks.find((c) => c.id === "public-port-25-tcp")?.status).toBe("warn");
    expect(checks.find((c) => c.id === "public-port-993-tcp")?.status).toBe("fail");
    expect(checks.find((c) => c.id === "public-ports-mail-ptr")?.status).toBe("warn");
  });

  it("includes companion publicPorts in warnings, status lines, and verify checks (feature 070)", async () => {
    const base = planWith({ proxied: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      companions: [
        {
          name: "postfix",
          image: {
            repository: "mailcow/postfix",
            tag: "1.76",
            digest: `sha256:${"a".repeat(64)}`,
          },
          memoryMb: 256,
          publicPorts: [
            { port: 25, protocol: "tcp", purpose: "SMTP" },
            { port: 587, protocol: "tcp", purpose: "Submission" },
          ],
        },
      ],
    });
    const warnings = publicPortsWarnings(plan);
    expect(warnings.some((w) => w.includes("companions[].publicPorts (25/tcp, 587/tcp)"))).toBe(
      true,
    );
    expect(
      warnings.some((w) => w.includes("Mail ports are declared in companions[].publicPorts")),
    ).toBe(true);
    const status = publicPortsStatusLines(plan);
    expect(status).toContain("  - 25/tcp (SMTP)");
    expect(status).toContain("  - 587/tcp (Submission)");
    const checks = await publicPortsVerifyChecks(
      plan,
      { ipv4: "203.0.113.10" },
      { tcpConnect: async (_host, port) => port === 587 },
    );
    expect(checks.find((c) => c.id === "public-port-587-tcp")?.status).toBe("pass");
    expect(checks.find((c) => c.id === "public-port-25-tcp")?.status).toBe("warn");
  });
});

describe("a mail server's ports (103)", () => {
  it("are listed without advice about companions, which it has none of", () => {
    const close = setMailServerEnabledForTests(true);
    try {
      const plan = mailPlan();
      expect(publicPortsWarnings(plan)).toEqual([]);
      const lines = publicPortsStatusLines(plan).join("\n");
      expect(lines).toContain("25/tcp");
      expect(lines).not.toContain("companions");
    } finally {
      close();
    }
  });
});
